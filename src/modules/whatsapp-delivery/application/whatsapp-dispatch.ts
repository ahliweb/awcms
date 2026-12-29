/**
 * Internal WhatsApp dispatcher (Issue #963, ADR-0133 sections 3 and 5). NOT a
 * public HTTP endpoint: invoked by `scripts/whatsapp-dispatch.ts`, one tenant at
 * a time, the same "trusted internal worker only" boundary as the email and
 * push dispatchers it copies.
 *
 * Three phases (ADR-0006 — never call a provider inside a DB transaction):
 *
 * 1. CLAIM — one short transaction flips due `queued`/`retry_wait` rows to a
 *    transient `sending` (`FOR UPDATE SKIP LOCKED`), reusing `next_attempt_at`
 *    as the claim lease expiry. A `sending` row whose lease has passed is
 *    re-claimed, which is what keeps a worker that died mid-flight from
 *    stranding rows.
 * 2. SEND — re-checks expiry and eligibility, then calls the `WhatsappProvider`
 *    OUTSIDE any transaction.
 * 3. FINALISE — one short transaction per row: `sent`, `retry_wait` with
 *    backoff, or a terminal state. Every attempt is recorded.
 *
 * What happens when a send MAY have reached the provider is the template's
 * choice, copied to the row (`delivery_policy`, Issue #2324, ADR-0133 section
 * 5.5):
 *
 * - `at_least_once` (default): the send is repeated, after a time-out as well as
 *   after a crash between the provider's acceptance and FINALISE. The person may
 *   get the message twice.
 * - `at_most_once`: it is not. `send_started_at` is committed before the call,
 *   a repeat needs proof that nothing was sent, and everything else ends
 *   `failed` with `outcome_unknown`.
 *
 *   A Meta status webhook that names the row's id can still settle it as `sent`
 *   (`whatsapp-meta-directory.ts`).
 *
 * ## Two re-checks that happen at dispatch, not only at enqueue
 *
 * - EXPIRY: a message past `expires_at` is `expired`, not retried late. An OTP
 *   that arrives after its validity is worse than none.
 * - ELIGIBILITY: suppression and marketing consent are read again immediately
 *   before the send, so a withdrawal that landed after enqueue still stops the
 *   message even if it was claimed a moment earlier.
 *
 * ## One owner per row: the lease is renewed and checked per row (audit F2)
 *
 * The claim lease must outlive the WHOLE batch (`limit` x the provider timeout),
 * otherwise a slow pass lets another worker re-claim a row this one has not
 * reached yet, and an OTP is sent twice. So the claim lease is sized from the
 * batch, and immediately before each row this pass renews it to a short lease
 * and VERIFIES it still holds the lease it claimed, unexpired (`status =
 * 'sending' AND next_attempt_at = <claimed> AND next_attempt_at > now`);
 * zero rows updated means the lease was lost and the row is skipped, never sent.
 * Finalisation is guarded by the exact lease value this pass wrote, so a
 * reclaiming worker (which writes a different value) can never be overwritten.
 *
 * A re-claim of an expired `sending` row bumps `retry_count`, and a row whose
 * count has passed the retry cap is failed instead of sent, so a poison pill that
 * crashes the worker every time reaches `failed` rather than looping forever. A
 * throw while processing one row fails THAT row, not the pass.
 *
 * ## Sender lanes: fair claiming, per-sender breaker and quota (Issue #1141)
 *
 * The one queue holds rows of several senders (`sender_account_id`; NULL is the
 * deployment sender, today's behaviour). A pass discovers the senders that have
 * due rows and serves each as its own LANE, oldest-waiting lane first, claiming
 * at most `limit / lanes` rows per lane, so one stalled or throttled number can
 * never starve the others. Each lane has its own circuit breaker (the
 * deployment lane keeps `WHATSAPP_CIRCUIT_BREAKER_KEY`), its own hourly and
 * daily cap counted from what it really sent, and its own provider adapter and
 * credential, resolved from THAT sender's record in THIS tenant
 * (`ChannelAccountPort`, `ChannelSenderCredentialPort`), in memory, once per
 * lane per pass and again every `WHATSAPP_SENDER_REVALIDATE_EVERY_ROWS` rows
 * (default 10), never from a request. Revocation therefore takes effect on the
 * next claim, or within at most that many rows of a pass already in flight
 * (Issue #1231 L1); the row being sent at the instant of revocation is not
 * recalled.
 *
 * A sender that cannot send now never sends through anything else:
 *
 * - revoked, disabled, disconnected, unapproved, another tenant's, or a provider
 *   with no adapter: the row is `failed` with `sender_unavailable` (terminal);
 * - degraded, pending, a token awaiting refresh, no key ring, the control plane
 *   switched off: the lane is HELD (rows stay waiting, nothing is claimed);
 * - an open per-sender breaker or a reached cap: the lane waits. The cap is
 *   computed and claimed in ONE transaction under a per-sender advisory lock, so
 *   overlapping passes cannot each claim up to `share` against the same
 *   allowance (Issue #1231 M2); a lane at its cap is reported as
 *   `quota_reached` and takes neither a share nor a discovery slot from the
 *   healthy lanes (L5). The per-sender breaker is in-process, per worker.
 *
 * There is no rotation to another number to escape a limit, a quality rating or
 * a failure (ADR-0148 I4, I5).
 *
 * ## Secrets
 *
 * A row marked `contains_secret` has `body` and `variables` overwritten when it
 * reaches ANY terminal state. The provider receives the body in memory from the
 * claimed row; the attempt ledger, audit, logs and events never carry it.
 */
import { getProviderCircuitBreaker } from "../../../lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { readOutboundHold } from "../../../lib/database/outbound-hold";
import { log } from "../../../lib/logging/logger";
import type {
  ChannelAccountPort,
  ChannelSenderCredentialPort,
  ResolveWhatsappSenderResult,
  WhatsappSenderCapability
} from "../../_shared/ports/channel-account-port";
import {
  WHATSAPP_CIRCUIT_BREAKER_KEY,
  isWhatsappEnabled,
  resolveWhatsappSendMaxRetries,
  resolveWhatsappSendTimeoutMs,
  resolveWhatsappSenderRatePerDay,
  resolveWhatsappSenderRatePerHour,
  resolveWhatsappSenderRevalidateEveryRows,
  whatsappMediaBreakerKey,
  whatsappSenderBreakerKey
} from "../domain/whatsapp-config";
import { matchesWhatsappAttachment } from "../domain/whatsapp-attachment";
import { decideEligibility } from "../domain/whatsapp-eligibility";
import {
  WHATSAPP_MESSAGE_EXPIRED_EVENT_TYPE,
  WHATSAPP_MESSAGE_FAILED_EVENT_TYPE,
  WHATSAPP_MESSAGE_SENT_EVENT_TYPE
} from "../domain/whatsapp-events";
import {
  OUTCOME_UNKNOWN_FAILURE_CODE,
  type WhatsappProvider,
  type WhatsappSendRequest
} from "../domain/whatsapp-provider-contract";
import { evaluateWhatsappRetry } from "../domain/whatsapp-retry";
import {
  SENDER_UNAVAILABLE_FAILURE_CODE,
  capabilityForSend,
  classifySenderUnavailable,
  senderScopeAllows
} from "../domain/whatsapp-sender";
import {
  authenticationCodeVariable,
  getWhatsappTemplate,
  metaTemplateIdentity,
  type WhatsappDeliveryPolicy
} from "../domain/whatsapp-templates";
import { META_MEDIA_UPLOAD_TIMEOUT_MS } from "../infrastructure/meta-cloud-provider";
import { loadChannelAccountPort } from "../infrastructure/channel-account-port-loader";
import { resolveWhatsappProvider } from "../infrastructure/whatsapp-provider-resolver";
import {
  buildWhatsappSenderProvider,
  isWhatsappMetaApiVersionValid,
  type BuildSenderProviderInput
} from "../infrastructure/whatsapp-sender-providers";
import {
  fetchWhatsappAttachment,
  type DeclaredWhatsappAttachmentSource
} from "./whatsapp-attachment-sources";
import { senderAllowance } from "./whatsapp-sender-directory";
import {
  ERASED_RECIPIENT,
  parseRecipientHashKeys,
  recipientHashes,
  type RecipientKeyRing,
  type RecipientValue
} from "../domain/whatsapp-recipient";
import {
  readEligibilityFacts,
  recordHardFailureSuppression
} from "./whatsapp-consent-directory";
import {
  emitWhatsappDispatchFailedEvent,
  emitWhatsappMessageEvent
} from "./whatsapp-event-emit";
import {
  decideMetaSendForMessage,
  readMetaRestriction
} from "./whatsapp-meta-directory";

const MODULE_KEY = "whatsapp_delivery";

export const WHATSAPP_DISPATCH_DEFAULT_LIMIT = 50;
/** The SHORT per-row lease, written immediately before each row is processed. */
export const WHATSAPP_DISPATCH_LEASE_MINUTES = 2;
const MAX_RESPONSE_SNIPPET_LENGTH = 500;

/** How long a row is parked when its sender cannot send for a reason that is not the message's own (the lane is HELD). */
const SENDER_HOLD_MS = 5 * 60_000;
/** Holds that COUNT an attempt and end in a terminal failure, not an indefinite wait (Issue #1233 L1). */
const BOUNDED_HOLD_REASONS: ReadonlySet<string> = new Set([
  "CREDENTIAL_REJECTED",
  "PROVIDER_CONFIG_INVALID",
  // Issue #1143: Meta reports the sender's WABA restricted (banned,
  // restricted, deleted, offboarded, app uninstalled). Retried with backoff,
  // counted, then terminal; never sent through another number.
  "SENDER_RESTRICTED"
]);
/** Issue #1143: after the provider answered "rate limited", the rest of THAT sender's lane waits this long (not counted as an attempt). */
const RATE_LIMIT_HOLD_MS = 60_000;
const OUTCOME_UNKNOWN_ERROR =
  "The provider may have received this message; it was not sent again, to avoid a duplicate.";
/** Most lanes one pass serves; the oldest-waiting come first, so a lane past this limit is served by the next pass, not starved. */
const MAX_LANES_PER_PASS = 64;

type ClaimedRow = {
  id: string;
  sender_account_id: string | null;
  sender_selection: string;
  business_scope_type: string | null;
  business_scope_id: string | null;
  correlation_id: string | null;
  template_key: string;
  purpose: string;
  recipient: string;
  recipient_kind: RecipientValue["kind"];
  recipient_hash: string;
  recipient_masked: string;
  body: string;
  variables: Record<string, string> | null;
  contains_secret: boolean;
  /** Issue #2341. */
  clear_content_at_end: boolean;
  expires_at: Date | string | null;
  retry_count: string | number;
  created_at: Date | string;
  /** Issue #1143: the verified identity snapshotted at enqueue (NULL on rows queued before `sql/365`). */
  sender_external_id: string | null;
  sender_container_external_id: string | null;
  /** Issue #2324. */
  delivery_policy: WhatsappDeliveryPolicy;
  /** Issue #2342. The reference, hash and name are read later, just before the file is. */
  attachment_source: string | null;
  attachment_mime_type: string | null;
  attachment_size_bytes: number | null;
};

/** What one attachment run shares between its passes (Issue #2342, `whatsapp-attachment-run.ts`). */
export type WhatsappAttachmentPhase = {
  sources: readonly DeclaredWhatsappAttachmentSource[];
  fetchTimeoutMs: number;
  /** Sources that threw or took too long for this tenant: not asked again in this run, their messages wait. */
  failedSources: Set<string>;
  /** Sources that took too long for any tenant: not asked again in this run, since each more wait eats the time of the others. */
  hungSources: Set<string>;
  /** Senders Meta answered with a rate limit or a refused credential: they wait for the next run. */
  pausedSenders: Set<string>;
  isOver: () => boolean;
};

export type DispatchWhatsappQueueOptions = {
  /**
   * Issue #2342. Given: this pass serves ONLY messages with a file, at most one
   * per sender. Omitted: only messages without one.
   */
  attachments?: WhatsappAttachmentPhase;
  limit?: number;
  now?: Date;
  correlationId?: string;
  /** The DEPLOYMENT sender's provider (`senderAccountId = null`). Unchanged. */
  resolveProvider?: (env?: NodeJS.ProcessEnv) => WhatsappProvider;
  env?: NodeJS.ProcessEnv;
  /** Issue #1141. Resolves a tenant-owned sender (no secret). Omitted: the `channel_accounts` adapter, loaded lazily. */
  senders?: ChannelAccountPort;
  /** Issue #1141. Decrypts a sender's credential, in memory, per lane. Supplied ONLY by the dispatcher's composition root; omitted, every tenant-owned sender lane is held (fail closed). */
  credentials?: ChannelSenderCredentialPort;
  /**
   * Issue #1231 L1. Rows of one tenant-owned sender lane sent before the
   * sender's verdict and credential are resolved afresh. Omitted: the
   * environment (`WHATSAPP_SENDER_REVALIDATE_EVERY_ROWS`, default 10).
   */
  senderRevalidateEveryRows?: number;
  /** Issue #1141. A test seam for the sender adapter factory (no network). */
  buildSenderProvider?: (
    input: BuildSenderProviderInput
  ) => WhatsappProvider | null;
};

/** What one pass did for one sender. `senderAccountId` is `null` for the deployment sender. */
export type WhatsappSenderPassSummary = {
  senderAccountId: string | null;
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  /** Rows parked this pass (their lane's sender could not send for a reason that is not theirs). */
  held: number;
  /** Why the lane was not served: `breaker_open`, `quota_reached`, or the sender-unavailable reason code. */
  skipped: string | null;
};

export type DispatchWhatsappQueueResult = {
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  expired: number;
  /** Cancelled at dispatch because the recipient became suppressed or lost consent. */
  cancelled: number;
  /** Numbers the provider reported as unable to receive WhatsApp; now hard-failure suppressed. */
  recipientsSuppressed: number;
  /** Rows skipped because this pass no longer owned their lease (another worker re-claimed them). Never sent by this pass. */
  leaseLost: number;
  /** Issue #1141. Rows parked because their sender could not send now (never sent through another sender). */
  held: number;
  /** The DEPLOYMENT sender's breaker (unchanged meaning). A tenant-owned sender's breaker is in `senders`. */
  breakerOpen: boolean;
  /** Issue #1141. One entry per sender lane this pass saw. */
  senders: WhatsappSenderPassSummary[];
};

/** The rows of this pass's phase (Issue #2342): a text pass never sees a message with a file, which it would send without the file. */
function phaseFilter(
  tx: Bun.SQL,
  attachments: WhatsappAttachmentPhase | undefined
) {
  if (!attachments) return tx`attachment_source IS NULL`;

  // Neither value can hold a comma: a source key is checked at enqueue and by
  // the table, a sender id is a uuid.
  const sources = [
    ...attachments.failedSources,
    ...attachments.hungSources
  ].join(",");
  const paused = [...attachments.pausedSenders].join(",");

  return tx`(attachment_source IS NOT NULL
    AND attachment_source <> ALL(string_to_array(${sources}, ','))
    AND sender_account_id::text <> ALL(string_to_array(${paused}, ',')))`;
}

type Terminal = "failed" | "expired" | "cancelled";

/** What lane discovery found: the lanes this pass serves, and the lanes that wait on their own quota. */
type DiscoveredLanes = {
  /** Senders with rows due now AND room under their caps, oldest-waiting first (`null` is the deployment sender). */
  servable: (string | null)[];
  /** Tenant-owned senders with rows due now but no allowance: they wait, claim nothing, and do not shrink anybody's share. */
  quotaHeld: string[];
};

/**
 * The senders that have rows due now, oldest-waiting first (`null` is the
 * deployment sender). The due predicate is the claim's own, so a lane listed
 * here has something the claim below can take.
 *
 * A tenant-owned sender that is already AT its hourly or daily cap (counted the
 * way `senderAllowance` counts: sent in the trailing hour/day plus in flight) is
 * reported apart as `quotaHeld`. It stays "due" for as long as the window runs,
 * so listing it among the servable lanes would let a handful of capped senders
 * (a) fill the `MAX_LANES_PER_PASS` discovery slots ahead of healthy senders
 * whose rows are younger and (b) shrink every healthy lane's fair share for
 * nothing (Issue #1231 L5). The authoritative check still happens inside the
 * claim, under the sender's lock; this one is the cheap pre-filter.
 */
async function discoverLanes(
  sql: Bun.SQL,
  tenantId: string,
  now: Date,
  env: NodeJS.ProcessEnv,
  attachments: WhatsappAttachmentPhase | undefined
): Promise<DiscoveredLanes> {
  const ratePerHour = resolveWhatsappSenderRatePerHour(env);
  const ratePerDay = resolveWhatsappSenderRatePerDay(env);
  const rows = (await withTenantOrThrow(
    sql,
    tenantId,
    (tx) => tx`
      WITH due_lanes AS (
        SELECT sender_account_id, min(created_at) AS oldest
        FROM awcms_whatsapp_messages
        WHERE tenant_id = ${tenantId}
          AND ${phaseFilter(tx, attachments)}
          AND (
            (status IN ('queued', 'retry_wait')
              AND (next_attempt_at IS NULL OR next_attempt_at <= ${now}))
            OR (status = 'sending' AND next_attempt_at <= ${now})
          )
        GROUP BY sender_account_id
      ),
      usage AS (
        SELECT m.sender_account_id,
          count(*) FILTER (WHERE m.status = 'sent'
                             AND m.sent_at > now() - interval '1 hour') AS sent_hour,
          count(*) FILTER (WHERE m.status = 'sent'
                             AND m.sent_at > now() - interval '1 day') AS sent_day,
          count(*) FILTER (WHERE m.status = 'sending') AS in_flight
        FROM awcms_whatsapp_messages m
        WHERE m.tenant_id = ${tenantId}
          AND m.sender_account_id IN (
            SELECT sender_account_id FROM due_lanes
            WHERE sender_account_id IS NOT NULL)
          AND (m.status = 'sending'
               OR (m.status = 'sent' AND m.sent_at > now() - interval '1 day'))
        GROUP BY m.sender_account_id
      ),
      lanes AS (
        SELECT d.sender_account_id, d.oldest,
          (d.sender_account_id IS NOT NULL AND LEAST(
             ${ratePerHour}::bigint - coalesce(u.sent_hour, 0) - coalesce(u.in_flight, 0),
             ${ratePerDay}::bigint - coalesce(u.sent_day, 0) - coalesce(u.in_flight, 0)
           ) <= 0) AS held
        FROM due_lanes d
        LEFT JOIN usage u ON u.sender_account_id = d.sender_account_id
      )
      (SELECT sender_account_id, held FROM lanes WHERE NOT held
        ORDER BY oldest, sender_account_id NULLS FIRST
        LIMIT ${MAX_LANES_PER_PASS})
      UNION ALL
      (SELECT sender_account_id, held FROM lanes WHERE held
        ORDER BY oldest, sender_account_id
        LIMIT ${MAX_LANES_PER_PASS})
    `,
    { workClass: "background_sync" }
  )) as { sender_account_id: string | null; held: boolean }[];

  return {
    servable: rows.filter((r) => !r.held).map((r) => r.sender_account_id),
    quotaHeld: rows
      .filter((r) => r.held)
      .map((r) => r.sender_account_id as string)
  };
}

/**
 * The claim predicate MIRRORS the lease it writes: a worker that dies between
 * CLAIM and FINALISE leaves the row `sending`, and every finalise is guarded by
 * `status = 'sending'`, so without the `OR (status = 'sending' AND
 * next_attempt_at <= now)` arm such a row would be unsendable, uncancellable and
 * unretryable.
 *
 * `laneSenderId` narrows the claim to ONE sender's rows (`null`: the deployment
 * sender's). The lane predicate sits in the SAME locking select as the due
 * predicate, so a concurrent claimer's `SKIP LOCKED` and the re-check after a
 * lock wait both see it: two workers cannot claim one row, and neither can
 * claim a row of a lane it was not serving.
 */
async function claimEligibleMessages(
  sql: Bun.SQL,
  tenantId: string,
  now: Date,
  share: number,
  leaseMsFor: (take: number) => number,
  laneSenderId: string | null,
  quotaEnv: NodeJS.ProcessEnv | null,
  attachments: WhatsappAttachmentPhase | undefined
): Promise<{
  rows: ClaimedRow[];
  take: number;
  quotaReached: boolean;
  /** The lease value written on every claimed row; `null` when none was claimed. */
  lease: Date | null;
}> {
  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      if ((await readOutboundHold(tx)).held) {
        return { rows: [], take: 0, quotaReached: false, lease: null };
      }

      let limit = share;

      if (laneSenderId !== null && quotaEnv !== null) {
        // The allowance is computed and CLAIMED in this one transaction, under a
        // lock keyed on the sender (Issue #1231 M2). Computed in one transaction
        // and claimed in another, two overlapping passes both read the same
        // allowance and each claimed up to `share`, so the cap was exceeded by
        // about `workers x share`. Now the second claimer waits here until the
        // first has COMMITTED its `sending` rows, and then counts them as in
        // flight. One lock per transaction, taken first and before any row lock
        // (the claim below is `SKIP LOCKED` and never waits), so there is no
        // lock order to get wrong and no deadlock. The lock is released by
        // COMMIT/ROLLBACK; it is never held across a network send.
        await tx`
          SELECT pg_advisory_xact_lock(
            hashtextextended(${`awcms_whatsapp_sender_quota:${tenantId}:${laneSenderId}`}, 0)
          )
        `;

        const allowance = await senderAllowance(
          tx,
          tenantId,
          laneSenderId,
          quotaEnv
        );

        limit = Math.min(share, allowance);

        if (limit <= 0) {
          return { rows: [], take: 0, quotaReached: true, lease: null };
        }
      }

      const leaseExpiry = new Date(now.getTime() + leaseMsFor(limit));
      // `MATERIALIZED` is load-bearing. Without it the planner may inline the
      // locking sub-select into the UPDATE, and on stale statistics for a
      // near-empty table it then re-runs the `LIMIT` once per outer row, so
      // one statement can claim more than `limit` rows (Issue #1007). The
      // CTE forces the locked, limited id set to be computed exactly once.
      const rows = await tx`
        WITH due AS MATERIALIZED (
          SELECT id FROM awcms_whatsapp_messages
          WHERE tenant_id = ${tenantId}
            AND ${phaseFilter(tx, attachments)}
            AND (
              (status IN ('queued', 'retry_wait')
                AND (next_attempt_at IS NULL OR next_attempt_at <= ${now}))
              OR (status = 'sending' AND next_attempt_at <= ${now})
            )
            AND (
              sender_account_id = ${laneSenderId}::uuid
              OR (${laneSenderId}::uuid IS NULL AND sender_account_id IS NULL)
            )
          ORDER BY
            CASE purpose WHEN 'security' THEN 0 WHEN 'transactional' THEN 1
                         ELSE 2 END,
            created_at
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE awcms_whatsapp_messages AS t
        SET status = 'sending', next_attempt_at = ${leaseExpiry},
            -- Re-claiming an EXPIRED sending row is a failed attempt: count it,
            -- so a poison pill reaches the retry cap instead of looping.
            retry_count = t.retry_count
              + CASE WHEN t.status = 'sending' THEN 1 ELSE 0 END,
            -- A waiting row's earlier attempt is known to have failed; a
            -- re-claimed one keeps the mark that it may have been sent (#2324).
            send_started_at = CASE WHEN t.status = 'sending'
              THEN t.send_started_at END,
            updated_at = now()
        FROM due
        WHERE t.id = due.id
        RETURNING t.id, t.sender_account_id, t.sender_selection,
                  t.business_scope_type, t.business_scope_id,
                  t.correlation_id, t.template_key, t.purpose,
                  t.recipient, t.recipient_kind, t.recipient_hash,
                  t.recipient_masked, t.body,
                  t.variables, t.contains_secret, t.clear_content_at_end,
                  t.expires_at, t.retry_count,
                  t.created_at, t.sender_external_id,
                  t.sender_container_external_id, t.delivery_policy,
                  t.attachment_source, t.attachment_mime_type,
                  t.attachment_size_bytes
      `;

      // `UPDATE ... RETURNING` does not preserve the CTE's ORDER BY, so the
      // priority order (security first, then oldest first) is applied here.
      const rank = (purpose: string) =>
        purpose === "security" ? 0 : purpose === "transactional" ? 1 : 2;

      return {
        rows: (rows as unknown as ClaimedRow[]).sort(
          (a, b) =>
            rank(a.purpose) - rank(b.purpose) ||
            new Date(a.created_at).getTime() -
              new Date(b.created_at).getTime() ||
            a.id.localeCompare(b.id)
        ),
        take: limit,
        quotaReached: false,
        lease: leaseExpiry
      };
    },
    { workClass: "background_sync" }
  );
}

/**
 * Parks a row whose sender cannot send for a reason that is not the message's
 * own: back to `retry_wait` with the retry count UNCHANGED (this is not a failed
 * attempt), guarded by the exact lease this pass wrote. The row is never
 * re-pointed at another sender; it waits for this one.
 */
async function holdMessage(
  sql: Bun.SQL,
  tenantId: string,
  messageId: string,
  until: Date,
  leaseUntil: Date
): Promise<void> {
  await withTenantOrThrow(
    sql,
    tenantId,
    (tx) => tx`
      UPDATE awcms_whatsapp_messages
      SET status = 'retry_wait', next_attempt_at = ${until}, updated_at = now()
      WHERE tenant_id = ${tenantId} AND id = ${messageId}
        AND status = 'sending' AND next_attempt_at = ${leaseUntil}
    `,
    { workClass: "background_sync" }
  );
}

/**
 * Renews the per-row lease and verifies ownership in one statement. Returns the
 * lease value written (the ownership token finalisation must match), or `null`
 * when the row no longer carries the unexpired lease this pass claimed it with.
 */
async function renewLease(
  sql: Bun.SQL,
  tenantId: string,
  messageId: string,
  claimedLease: Date,
  at: Date,
  extraMs: number
): Promise<{ until: Date; sendStarted: boolean } | null> {
  const until = new Date(
    at.getTime() + WHATSAPP_DISPATCH_LEASE_MINUTES * 60_000 + extraMs
  );
  const rows = await withTenantOrThrow(
    sql,
    tenantId,
    (tx) => tx`
      UPDATE awcms_whatsapp_messages
      SET next_attempt_at = ${until}, updated_at = now()
      WHERE tenant_id = ${tenantId} AND id = ${messageId}
        AND status = 'sending' AND next_attempt_at = ${claimedLease}
        AND next_attempt_at > ${at}
      RETURNING send_started_at
    `,
    { workClass: "background_sync" }
  );

  const row = (rows as { send_started_at: Date | string | null }[])[0];

  return row ? { until, sendStarted: row.send_started_at !== null } : null;
}

/**
 * Commits "the provider is about to be called" on a row this pass owns (Issue
 * #2324), so a worker that dies during the call leaves proof that the message
 * may be out. `false`: the row is no longer this pass's, and must not be sent.
 */
async function markSendStarted(
  sql: Bun.SQL,
  tenantId: string,
  messageId: string,
  leaseUntil: Date
): Promise<boolean> {
  const rows = await withTenantOrThrow(
    sql,
    tenantId,
    (tx) => tx`
      UPDATE awcms_whatsapp_messages
      SET send_started_at = now(), updated_at = now()
      WHERE tenant_id = ${tenantId} AND id = ${messageId}
        AND status = 'sending' AND next_attempt_at = ${leaseUntil}
        AND send_started_at IS NULL
      RETURNING id
    `,
    { workClass: "background_sync" }
  );

  return (rows as unknown[]).length > 0;
}

/** Provider text of these rows may repeat what must not stay: the content, or the name of the file. */
function keepsNoProviderText(
  row: Pick<ClaimedRow, "contains_secret"> &
    Partial<Pick<ClaimedRow, "clear_content_at_end" | "attachment_source">>
): boolean {
  return Boolean(
    row.contains_secret || row.clear_content_at_end || row.attachment_source
  );
}

/** The file of a row this pass still owns: erased, cancelled or taken over in the meantime gives `null`. */
async function readAttachment(
  sql: Bun.SQL,
  tenantId: string,
  messageId: string,
  leaseUntil: Date
): Promise<{ reference: string; sha256: string; name: string } | null> {
  const rows = (await withTenantOrThrow(
    sql,
    tenantId,
    (tx) => tx`
      SELECT attachment_reference AS reference, attachment_sha256 AS sha256,
             attachment_name AS name
      FROM awcms_whatsapp_messages
      WHERE tenant_id = ${tenantId} AND id = ${messageId}
        AND status = 'sending' AND next_attempt_at = ${leaseUntil}
    `,
    { workClass: "background_sync" }
  )) as { reference: string; sha256: string; name: string }[];

  return rows[0] ?? null;
}

/**
 * Provider text is stored, logged and shown to operators, and a provider may
 * echo what it was sent (audit F6). A row whose content must not outlive the
 * message (a secret, or `clearContentAtEnd`) keeps NO provider detail at all;
 * any other row has the exact values of its own body and variables redacted
 * first.
 */
export function sanitizeProviderError(
  error: string,
  row: Pick<ClaimedRow, "body" | "variables" | "contains_secret"> &
    Partial<
      Pick<
        ClaimedRow,
        "clear_content_at_end" | "attachment_source" | "recipient"
      >
    >,
  failureCode: string
): string {
  if (keepsNoProviderText(row)) {
    return `Provider reported ${failureCode}.`;
  }

  let text = error;
  const values = [
    row.body,
    row.recipient ?? "",
    ...Object.values(row.variables ?? {})
  ]
    .filter((value) => typeof value === "string" && value.length >= 3)
    .sort((a, b) => b.length - a.length);

  for (const value of values) {
    text = text.split(value).join("[redacted]");
  }

  return text;
}

/**
 * With the message locked: a row that was erased during the call (Issue #2341)
 * gets no provider text back. Not bound to the lease: the attempt is over,
 * also when a status webhook ended the row first.
 */
async function recordDeliveryAttempt(
  sql: Bun.SQL,
  tenantId: string,
  messageId: string,
  attemptNo: number,
  outcome: "success" | "failure",
  providerName: string,
  snippet: string | null,
  errorMessage: string | null
): Promise<void> {
  await withTenantOrThrow(
    sql,
    tenantId,
    (tx) => tx`
      INSERT INTO awcms_whatsapp_delivery_attempts
        (tenant_id, message_id, attempt_no, outcome, provider_name,
         provider_response_snippet, error_message)
      SELECT ${tenantId}, id, ${attemptNo}, ${outcome}, ${providerName},
             ${snippet}, ${errorMessage}
      FROM awcms_whatsapp_messages
      WHERE tenant_id = ${tenantId} AND id = ${messageId}
        AND recipient <> ${ERASED_RECIPIENT}
      FOR UPDATE
      ON CONFLICT ON CONSTRAINT awcms_whatsapp_delivery_attempts_unique_attempt
      DO NOTHING
    `,
    { workClass: "background_sync" }
  );
}

async function finalizeSent(
  sql: Bun.SQL,
  tenantId: string,
  row: ClaimedRow,
  providerName: string,
  providerMessageId: string | undefined,
  leaseUntil: Date
): Promise<void> {
  await withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const updated = (await tx`
        UPDATE awcms_whatsapp_messages
        SET status = 'sent', sent_at = now(), next_attempt_at = NULL,
            updated_at = now(), provider_name = ${providerName},
            provider_message_id = ${providerMessageId ?? null},
            body = CASE WHEN contains_secret OR clear_content_at_end
                        THEN '' ELSE body END,
            variables = CASE WHEN contains_secret OR clear_content_at_end
                        THEN '{}'::jsonb
                             ELSE variables END
        WHERE tenant_id = ${tenantId} AND id = ${row.id} AND status = 'sending'
          AND next_attempt_at = ${leaseUntil}
        RETURNING id
      `) as { id: string }[];

      if (updated.length === 0) {
        // The provider already accepted it; the row moved on (cancelled, or
        // re-claimed after a lease loss). Never overwrite another owner.
        log("warning", "whatsapp.dispatch.finalize_lost", {
          tenantId,
          moduleKey: MODULE_KEY,
          templateKey: row.template_key
        });
      }

      if (updated.length > 0) {
        await emitWhatsappMessageEvent(
          tx,
          tenantId,
          WHATSAPP_MESSAGE_SENT_EVENT_TYPE,
          {
            messageId: row.id,
            templateKey: row.template_key,
            purpose: row.purpose,
            recipientMasked: row.recipient_masked,
            status: "sent",
            senderAccountId: row.sender_account_id,
            correlationId: row.correlation_id
          }
        );
      }
    },
    { workClass: "background_sync" }
  );
}

async function finalizeTerminal(
  sql: Bun.SQL,
  tenantId: string,
  row: ClaimedRow,
  status: Terminal,
  retryCount: number,
  failureCode: string,
  errorMessage: string,
  leaseUntil: Date
): Promise<boolean> {
  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const updated = (await tx`
        UPDATE awcms_whatsapp_messages
        SET status = ${status}, retry_count = ${retryCount},
            next_attempt_at = NULL, failure_code = ${failureCode},
            last_error = ${errorMessage}, updated_at = now(),
            body = CASE WHEN contains_secret OR clear_content_at_end
                        THEN '' ELSE body END,
            variables = CASE WHEN contains_secret OR clear_content_at_end
                        THEN '{}'::jsonb
                             ELSE variables END
        WHERE tenant_id = ${tenantId} AND id = ${row.id} AND status = 'sending'
          AND next_attempt_at = ${leaseUntil}
        RETURNING id
      `) as { id: string }[];

      // `cancelled` here is a dispatch-time policy outcome (suppressed or
      // consent withdrawn), already represented by the consent/suppression
      // event or audit row that caused it; it has no message event of its own.
      if (updated.length > 0 && status !== "cancelled") {
        await emitWhatsappMessageEvent(
          tx,
          tenantId,
          status === "expired"
            ? WHATSAPP_MESSAGE_EXPIRED_EVENT_TYPE
            : WHATSAPP_MESSAGE_FAILED_EVENT_TYPE,
          {
            messageId: row.id,
            templateKey: row.template_key,
            purpose: row.purpose,
            recipientMasked: row.recipient_masked,
            status,
            failureCode,
            senderAccountId: row.sender_account_id,
            correlationId: row.correlation_id
          }
        );
      }

      return updated.length > 0;
    },
    { workClass: "background_sync" }
  );
}

async function scheduleRetry(
  sql: Bun.SQL,
  tenantId: string,
  messageId: string,
  retryCount: number,
  nextAttemptAt: Date,
  failureCode: string,
  errorMessage: string,
  leaseUntil: Date
): Promise<void> {
  await withTenantOrThrow(
    sql,
    tenantId,
    (tx) => tx`
      UPDATE awcms_whatsapp_messages
      SET status = 'retry_wait', retry_count = ${retryCount},
          next_attempt_at = ${nextAttemptAt}, failure_code = ${failureCode},
          last_error = ${errorMessage}, updated_at = now()
      WHERE tenant_id = ${tenantId} AND id = ${messageId}
        AND status = 'sending' AND next_attempt_at = ${leaseUntil}
    `,
    { workClass: "background_sync" }
  );
}

/**
 * What a lane (one sender's rows) needs to send, resolved lazily and cached for
 * the lane's pass only. A fresh pass resolves again, so a revoked sender, a
 * rotated credential or a withdrawn capability is picked up on the next claim.
 */
type LaneProvider = {
  provider: WhatsappProvider;
  providerName: string;
};

type LaneState = {
  senderAccountId: string | null;
  breakerKey: string;
  verdicts: Map<WhatsappSenderCapability, ResolveWhatsappSenderResult>;
  /** The deployment lane's provider, resolved from the environment once something is claimed. */
  deployment: LaneProvider | null;
  /** A tenant-owned lane's provider, built from that sender's own record and credential. */
  provider: LaneProvider | null;
  providerFailure: { kind: "terminal" | "hold"; reason: string } | null;
  /** The provider rejected this sender's credential: the rest of the lane fails closed without another call. */
  credentialRejected: boolean;
  /** Rows gated since the verdict and provider were last resolved (Issue #1231 L1). */
  rowsSinceRevalidation: number;
  /**
   * Issue #1143. The provider answered "rate limited" for this sender: the rest
   * of its lane waits ({@link RATE_LIMIT_HOLD_MS}) instead of hammering it.
   */
  rateLimited: boolean;
  /** Issue #1143. The WABA's restriction, read once per revalidation window (`undefined` = not read yet). */
  restriction: string | null | undefined;
};

/** What the caller must know about a row if processing it throws midway. */
type OwnedRow = {
  lease: Date | null;
  /** Issue #2324: an `at_most_once` row whose provider call has begun. */
  mayHaveBeenSent: boolean;
  /** Issue #2342: takes the uploaded file back. Set while no message uses it. */
  discardMedia: (() => Promise<void>) | null;
};

type RowGate =
  | ({ ok: true; metaWabaId: string | null } & LaneProvider)
  | {
      ok: false;
      kind: "terminal" | "hold";
      reason: string;
      holdMs?: number;
    };

/**
 * Dispatches one batch of due `awcms_whatsapp_messages` rows for ONE tenant.
 * Safe to call repeatedly (claim-lease pattern); the CLI loops per tenant.
 */
export async function dispatchWhatsappQueue(
  sql: Bun.SQL,
  tenantId: string,
  options: DispatchWhatsappQueueOptions = {}
): Promise<DispatchWhatsappQueueResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const limit = options.limit ?? WHATSAPP_DISPATCH_DEFAULT_LIMIT;
  const correlationId = options.correlationId ?? crypto.randomUUID();
  const attachments = options.attachments;
  // One lease for the whole way of a file: read, upload, send.
  const attachmentMs = attachments
    ? attachments.fetchTimeoutMs +
      META_MEDIA_UPLOAD_TIMEOUT_MS +
      resolveWhatsappSendTimeoutMs(env)
    : 0;
  const maxRetries = resolveWhatsappSendMaxRetries(env);
  const breaker = getProviderCircuitBreaker(WHATSAPP_CIRCUIT_BREAKER_KEY);
  const breakerOpen = !breaker.wouldAllowAttempt(now);

  const result: DispatchWhatsappQueueResult = {
    claimed: 0,
    sent: 0,
    retried: 0,
    failed: 0,
    expired: 0,
    cancelled: 0,
    recipientsSuppressed: 0,
    leaseLost: 0,
    held: 0,
    breakerOpen,
    senders: []
  };

  // Feature-flag rule: off means the provider is never touched AND nothing is
  // claimed, so a disabled deployment cannot strand rows in `sending` limbo.
  if (!isWhatsappEnabled(env)) {
    return result;
  }

  if (breakerOpen) {
    // Only the DEPLOYMENT sender's lane waits: a tenant-owned sender has its own
    // breaker, and one stalled provider path must not stop the others.
    log("warning", "whatsapp.dispatch.breaker_open", {
      correlationId,
      tenantId,
      moduleKey: MODULE_KEY
    });
  }

  // Fail closed: eligibility is read by recipient hash, and without the key ring
  // no hash can be computed. Claiming rows we cannot check would either send to
  // a suppressed number or strand rows in `sending`.
  const ring = parseRecipientHashKeys(env);

  if (!ring.ok) {
    log("error", "whatsapp.dispatch.hash_keys_unavailable", {
      correlationId,
      tenantId,
      moduleKey: MODULE_KEY
    });

    return result;
  }

  const startedAt = Date.now();
  const clock = () => new Date(now.getTime() + (Date.now() - startedAt));
  const discovered = await discoverLanes(sql, tenantId, now, env, attachments);
  const lanes = discovered.servable;

  // A sender waiting on its own quota claims nothing and is not part of the fair
  // share, so it cannot shrink a healthy lane's share or crowd it out of the
  // discovery window (Issue #1231 L5). It is still reported.
  for (const quotaHeldId of discovered.quotaHeld) {
    result.senders.push({
      senderAccountId: quotaHeldId,
      claimed: 0,
      sent: 0,
      retried: 0,
      failed: 0,
      held: 0,
      skipped: "quota_reached"
    });
  }

  if (lanes.length === 0) {
    return result;
  }

  // Fair share: no lane can take the whole pass from the others. The deployment
  // lane counts only while its breaker is closed.
  const servable = lanes.filter((lane) => lane !== null || !breakerOpen);
  const share = attachments
    ? 1
    : Math.max(1, Math.floor(limit / Math.max(1, servable.length)));
  const revalidateEveryRows =
    options.senderRevalidateEveryRows !== undefined &&
    Number.isFinite(options.senderRevalidateEveryRows)
      ? Math.max(1, Math.floor(options.senderRevalidateEveryRows))
      : resolveWhatsappSenderRevalidateEveryRows(env);
  let channelPort: ChannelAccountPort | null | undefined;

  for (const laneSenderId of lanes) {
    if (attachments?.isOver()) break;

    const summary: WhatsappSenderPassSummary = {
      senderAccountId: laneSenderId,
      claimed: 0,
      sent: 0,
      retried: 0,
      failed: 0,
      held: 0,
      skipped: null
    };

    result.senders.push(summary);

    if (laneSenderId === null && breakerOpen) {
      summary.skipped = "breaker_open";
      continue;
    }

    const lane: LaneState = {
      senderAccountId: laneSenderId,
      breakerKey:
        laneSenderId === null
          ? WHATSAPP_CIRCUIT_BREAKER_KEY
          : whatsappSenderBreakerKey(laneSenderId),
      verdicts: new Map(),
      deployment: null,
      provider: null,
      providerFailure: null,
      credentialRejected: false,
      rowsSinceRevalidation: 0,
      rateLimited: false,
      restriction: undefined
    };
    let enforceQuota = false;

    if (laneSenderId !== null) {
      if (!getProviderCircuitBreaker(lane.breakerKey).wouldAllowAttempt(now)) {
        summary.skipped = "breaker_open";
        continue;
      }

      // Account-level availability, asked once, BEFORE anything is claimed: a
      // held lane leaves its rows exactly where they are. A missing capability
      // is not decided here (a marketing row needs `broadcast`, not `dm`): each
      // row asks for its own below.
      const availability = await resolveLaneSender(lane, "dm");
      const accountLevelDenial =
        !availability.usable && availability.reason !== "CAPABILITY_DENIED";

      if (
        !availability.usable &&
        accountLevelDenial &&
        classifySenderUnavailable(availability.reason) === "hold"
      ) {
        summary.skipped = availability.reason;
        log("warning", "whatsapp.dispatch.sender_held", {
          correlationId,
          tenantId,
          moduleKey: MODULE_KEY,
          senderAccountId: laneSenderId,
          reason: availability.reason
        });
        continue;
      }

      // The cap applies to EVERY lane that is not gone at account level, whatever
      // capability it holds: a sender approved only for `broadcast` or `reply` is
      // `CAPABILITY_DENIED` for `dm` and must not escape its quota because of it.
      // A sender that is gone (terminal at account level) fails its rows, which
      // sends nothing, so it spends no quota and is not throttled. The allowance
      // itself is computed INSIDE the claim, under the sender's lock (M2).
      enforceQuota = availability.usable || !accountLevelDenial;
    }

    // The claim lease must outlive the whole lane batch (see the header): `take`
    // rows at the worst-case provider timeout, plus a margin. `take` is only
    // known inside the claim (it depends on the allowance), so the lease is a
    // function of it.
    const claimed = await claimEligibleMessages(
      sql,
      tenantId,
      now,
      share,
      (take) =>
        take * resolveWhatsappSendTimeoutMs(env) +
        attachmentMs +
        WHATSAPP_DISPATCH_LEASE_MINUTES * 60_000,
      laneSenderId,
      enforceQuota ? env : null,
      attachments
    );

    if (claimed.quotaReached) {
      summary.skipped = "quota_reached";
      continue;
    }

    result.claimed += claimed.rows.length;
    summary.claimed = claimed.rows.length;

    if (claimed.rows.length === 0) {
      continue;
    }

    if (laneSenderId === null) {
      // The deployment sender: from the environment exactly as before, and only
      // once something is claimed.
      lane.deployment = {
        provider: (options.resolveProvider ?? resolveWhatsappProvider)(env),
        providerName: env.WHATSAPP_PROVIDER ?? "unknown"
      };
    }

    log("info", "whatsapp.dispatch.claimed", {
      correlationId,
      tenantId,
      moduleKey: MODULE_KEY,
      count: claimed.rows.length,
      ...(laneSenderId ? { senderAccountId: laneSenderId } : {})
    });

    for (const entry of claimed.rows) {
      const owned: OwnedRow = {
        lease: null,
        mayHaveBeenSent: false,
        discardMedia: null
      };

      try {
        await processRow(entry, claimed.lease!, owned, lane, summary);
      } catch (error) {
        // One bad row must not take the pass (and every other claimed row) with
        // it. Fail THIS row, only if this pass still owns it.
        log("error", "whatsapp.dispatch.row_error", {
          correlationId,
          tenantId,
          moduleKey: MODULE_KEY,
          templateKey: entry.template_key,
          error: error instanceof Error ? error.name : "unknown"
        });
        result.failed += 1;
        summary.failed += 1;

        if (owned.lease) {
          try {
            await finalizeTerminal(
              sql,
              tenantId,
              entry,
              "failed",
              Number(entry.retry_count) + 1,
              owned.mayHaveBeenSent
                ? OUTCOME_UNKNOWN_FAILURE_CODE
                : "dispatch_error",
              owned.mayHaveBeenSent
                ? OUTCOME_UNKNOWN_ERROR
                : "Dispatcher error while processing this message.",
              owned.lease
            );
          } catch {
            // tx-swallow-ok: The handle here is a pooled client, not a
            // transaction (each statement autocommits), so a caught failure
            // leaves nothing aborted.
            // The row stays `sending`; the re-claim bumps its retry count.
          }
        }
      }

      await owned.discardMedia?.();
    }
  }

  return result;

  async function senderPort(): Promise<ChannelAccountPort | null> {
    if (channelPort !== undefined) return channelPort;

    try {
      channelPort = options.senders ?? (await loadChannelAccountPort());
    } catch {
      // tx-swallow-ok: not a transaction; the lane is held and the cause logged.
      log("error", "whatsapp.dispatch.channel_account_port_unavailable", {
        correlationId,
        tenantId,
        moduleKey: MODULE_KEY
      });
      channelPort = null;
    }

    return channelPort;
  }

  /**
   * The lane's account-level verdict for one capability, cached for the pass. A
   * thrown error is a denial by the port's contract, and a HOLD (it says nothing
   * about the message), never a fallback to another sender.
   */
  async function resolveLaneSender(
    lane: LaneState,
    capability: WhatsappSenderCapability
  ): Promise<ResolveWhatsappSenderResult> {
    const cached = lane.verdicts.get(capability);

    if (cached) return cached;

    let verdict: ResolveWhatsappSenderResult;

    try {
      const port = await senderPort();

      verdict = port
        ? await withTenantOrThrow(
            sql,
            tenantId,
            (tx) =>
              port.resolveWhatsappSender(tx, {
                tenantId,
                accountId: lane.senderAccountId!,
                capability
              }),
            { workClass: "background_sync" }
          )
        : { usable: false, reason: "SECRET_STORE_UNAVAILABLE" };
    } catch {
      // tx-swallow-ok: not a transaction handle (see above).
      verdict = { usable: false, reason: "SECRET_STORE_UNAVAILABLE" };
    }

    lane.verdicts.set(capability, verdict);

    return verdict;
  }

  /**
   * The provider this row is sent through, or the reason it cannot be. The
   * deployment lane is the environment's provider, unchanged. A tenant-owned lane
   * is built from that sender's own record and credential, once per pass.
   */
  async function gateRow(lane: LaneState, entry: ClaimedRow): Promise<RowGate> {
    if (lane.senderAccountId === null) {
      return { ok: true, metaWabaId: null, ...lane.deployment! };
    }

    const accountId = lane.senderAccountId;

    // Bounded revocation window (Issue #1231 L1). The verdict and the built
    // provider (the decrypted token, in memory) used to live for the whole
    // claimed lease, so a sender revoked mid-pass kept sending until the batch
    // ended. Every `revalidateEveryRows` rows both are dropped and resolved
    // afresh: a sender that is no longer usable then fails closed through the
    // normal policy (terminal or held, per `classifySenderUnavailable`), and the
    // stale credential is never used again. The window that remains: the rows
    // sent between two re-checks (at most `revalidateEveryRows`, each bounded by
    // the send timeout), and the one row already in flight when the revocation
    // lands. `credentialRejected` is a fact about the provider's answer, not a
    // cached verdict, so it is deliberately NOT reset here.
    if (lane.rowsSinceRevalidation >= revalidateEveryRows) {
      lane.verdicts.clear();
      lane.provider = null;
      lane.providerFailure = null;
      lane.restriction = undefined;
      lane.rowsSinceRevalidation = 0;
    }

    lane.rowsSinceRevalidation += 1;

    if (lane.credentialRejected) {
      // A 401 is as likely to be a token the tenant is about to reconnect (or a
      // transient provider fault) as a revoked one: the row waits and is retried
      // with backoff, bounded by `WHATSAPP_SEND_MAX_RETRIES` (Issue #1233 L1).
      return { ok: false, kind: "hold", reason: "CREDENTIAL_REJECTED" };
    }

    // This sender's breaker only: another sender's failures never reach it.
    if (
      !getProviderCircuitBreaker(lane.breakerKey).wouldAllowAttempt(clock())
    ) {
      return { ok: false, kind: "hold", reason: "BREAKER_OPEN" };
    }

    const verdict = await resolveLaneSender(
      lane,
      capabilityForSend(
        entry.purpose as "transactional" | "security" | "marketing",
        entry.sender_selection === "reply"
      )
    );

    if (!verdict.usable) {
      return {
        ok: false,
        kind: classifySenderUnavailable(verdict.reason),
        reason: verdict.reason
      };
    }

    const rowScope =
      entry.business_scope_type && entry.business_scope_id
        ? { type: entry.business_scope_type, id: entry.business_scope_id }
        : null;

    if (!senderScopeAllows(verdict.sender.businessScope, rowScope)) {
      return { ok: false, kind: "terminal", reason: "SCOPE_MISMATCH" };
    }

    // Issue #1143: the row is sent ONLY from the identity it was queued for.
    // A row queued before `sql/365` has no snapshot and is bound by the
    // current record (which must still have a valid WABA, below).
    if (
      entry.sender_external_id !== null &&
      entry.sender_external_id !== verdict.sender.externalId
    ) {
      return { ok: false, kind: "terminal", reason: "SENDER_BINDING_CHANGED" };
    }

    let metaWabaId: string | null = null;

    if (verdict.sender.provider === "whatsapp_cloud") {
      metaWabaId = verdict.sender.containerExternalId ?? null;

      if (!metaWabaId || !verdict.sender.containerAccountId) {
        return {
          ok: false,
          kind: "terminal",
          reason: "CONTAINER_BINDING_INVALID"
        };
      }

      if (
        entry.sender_container_external_id !== null &&
        entry.sender_container_external_id !==
          verdict.sender.containerExternalId
      ) {
        return {
          ok: false,
          kind: "terminal",
          reason: "SENDER_BINDING_CHANGED"
        };
      }

      if (lane.restriction === undefined) {
        const wabaId = metaWabaId;

        lane.restriction = await withTenantOrThrow(
          sql,
          tenantId,
          (tx) => readMetaRestriction(tx, tenantId, wabaId),
          { workClass: "background_sync" }
        );
      }

      if (lane.restriction) {
        return { ok: false, kind: "hold", reason: "SENDER_RESTRICTED" };
      }
    }

    if (lane.rateLimited) {
      // Backoff after the provider's rate-limit answer (Issue #1143): the rest
      // of this sender's lane waits, uncounted; other senders are unaffected.
      return {
        ok: false,
        kind: "hold",
        reason: "RATE_LIMITED",
        holdMs: RATE_LIMIT_HOLD_MS
      };
    }

    if (lane.providerFailure) {
      return { ok: false, ...lane.providerFailure };
    }

    if (!lane.provider) {
      const credentials = options.credentials;

      if (!credentials) {
        // Only the dispatcher's composition root supplies the credential port.
        lane.providerFailure = {
          kind: "hold",
          reason: "SECRET_STORE_UNAVAILABLE"
        };

        return { ok: false, ...lane.providerFailure };
      }

      let credential;

      try {
        credential = await withTenantOrThrow(
          sql,
          tenantId,
          (tx) =>
            credentials.resolveWhatsappCredential(tx, { tenantId, accountId }),
          { workClass: "background_sync" }
        );
      } catch {
        // tx-swallow-ok: not a transaction handle; a thrown error is a refusal
        // (held), and nothing of it is logged.
        credential = {
          ok: false as const,
          reason: "SECRET_STORE_UNAVAILABLE" as const
        };
      }

      if (!credential.ok) {
        lane.providerFailure = {
          kind: classifySenderUnavailable(credential.reason),
          reason: credential.reason
        };

        return { ok: false, ...lane.providerFailure };
      }

      if (
        verdict.sender.provider === "whatsapp_cloud" &&
        !isWhatsappMetaApiVersionValid(env)
      ) {
        // An operator misconfiguration, not a fact about this message or sender:
        // the row waits (bounded retries) until the deployment is fixed. It is
        // never sent through another sender or provider (Issue #1233 L1).
        lane.providerFailure = {
          kind: "hold",
          reason: "PROVIDER_CONFIG_INVALID"
        };

        return { ok: false, ...lane.providerFailure };
      }

      const built = (
        options.buildSenderProvider ?? buildWhatsappSenderProvider
      )({
        sender: verdict.sender,
        credential: credential.credential,
        breakerKey: lane.breakerKey,
        env
      });

      if (!built) {
        lane.providerFailure = {
          kind: "terminal",
          reason: "PROVIDER_UNAVAILABLE"
        };

        return { ok: false, ...lane.providerFailure };
      }

      lane.provider = {
        provider: built,
        providerName: verdict.sender.provider
      };
    }

    return { ok: true, metaWabaId, ...lane.provider };
  }

  /**
   * Processes one claimed row. It records the lease it owns in `owned` as soon as
   * it has one, so the caller's catch can fail the row if this throws midway.
   */
  async function processRow(
    entry: ClaimedRow,
    claimedLease: Date,
    owned: OwnedRow,
    lane: LaneState,
    summary: WhatsappSenderPassSummary
  ): Promise<void> {
    const retryCount = Number(entry.retry_count);
    const attemptNo = retryCount + 1;
    const messageCorrelationId = entry.correlation_id ?? correlationId;

    // 0. Renew and VERIFY the lease before anything else (audit F2).
    const lease = await renewLease(
      sql,
      tenantId,
      entry.id,
      claimedLease,
      clock(),
      attachmentMs
    );

    if (!lease) {
      log("warning", "whatsapp.dispatch.lease_lost", {
        correlationId: messageCorrelationId,
        tenantId,
        moduleKey: MODULE_KEY,
        templateKey: entry.template_key
      });
      result.leaseLost += 1;

      return;
    }

    const leaseUntil = lease.until;

    owned.lease = leaseUntil;

    const terminal = (
      status: Terminal,
      count: number,
      code: string,
      text: string
    ) =>
      finalizeTerminal(
        sql,
        tenantId,
        entry,
        status,
        count,
        code,
        text,
        leaseUntil
      );

    const atMostOnce = entry.delivery_policy === "at_most_once";
    const failOutcomeUnknown = async (count: number) => {
      const ended = await terminal(
        "failed",
        count,
        OUTCOME_UNKNOWN_FAILURE_CODE,
        OUTCOME_UNKNOWN_ERROR
      );

      // A status webhook settled it in the meantime: it arrived.
      if (!ended) return;

      log("warning", "whatsapp.dispatch.outcome_unknown", {
        correlationId: messageCorrelationId,
        tenantId,
        moduleKey: MODULE_KEY,
        templateKey: entry.template_key,
        ...(lane.senderAccountId
          ? { senderAccountId: lane.senderAccountId }
          : {})
      });
      result.failed += 1;
      summary.failed += 1;
    };

    // 0b. An earlier pass died while it was sending this row (Issue #2324).
    //     Before every other check: a hold, a retry, an expiry or a refusal
    //     would each call it unsent. Read with the lease, not with the claim,
    //     so a pass that overlapped with this one is seen too.
    if (atMostOnce && lease.sendStarted) {
      await failOutcomeUnknown(retryCount);

      return;
    }

    // 1. Poison pill: a row that keeps being re-claimed past the cap is failed.
    if (retryCount > maxRetries) {
      await terminal(
        "failed",
        retryCount,
        "retry_exhausted",
        "Message was claimed repeatedly without completing."
      );
      result.failed += 1;
      summary.failed += 1;

      return;
    }

    let cleared = await clearToSend();

    if (!cleared) return;

    // 4c. The file (Issue #2342): read, checked and uploaded. That takes time,
    //     so everything above is asked again afterwards, from fresh answers.
    let media: WhatsappSendRequest["media"];

    if (entry.attachment_source !== null) {
      media = (await uploadAttachment(cleared.provider)) ?? undefined;

      if (!media) return;

      lane.rowsSinceRevalidation = revalidateEveryRows;
      cleared = await clearToSend();

      if (!cleared) return;
    }

    const {
      provider,
      providerName,
      hashes,
      template,
      identity,
      serviceWindowOpen
    } = cleared;
    const variables = entry.variables ?? {};
    const codeVariable =
      entry.purpose === "security"
        ? authenticationCodeVariable(template)
        : null;

    // 4d. From here on the message may be out (Issue #2324).
    if (atMostOnce) {
      if (!(await markSendStarted(sql, tenantId, entry.id, leaseUntil))) {
        result.leaseLost += 1;

        return;
      }

      owned.mayHaveBeenSent = true;
    }

    const discardMedia = owned.discardMedia;

    owned.discardMedia = null;

    // 5. SEND — outside any transaction.
    const sendResult = await provider.send({
      to: entry.recipient,
      ...(entry.recipient_kind === "user_id"
        ? { recipientKind: entry.recipient_kind }
        : {}),
      toMasked: entry.recipient_masked,
      body: entry.body,
      templateKey: entry.template_key,
      ...(identity ? { providerTemplate: identity } : {}),
      parameters: template.variables.map((name) => variables[name] ?? ""),
      ...(codeVariable !== null
        ? { authenticationCode: variables[codeVariable] ?? "" }
        : {}),
      correlationId: messageCorrelationId,
      ...(atMostOnce ? { messageId: entry.id } : {}),
      ...(serviceWindowOpen ? { serviceWindowOpen: true } : {}),
      ...(media ? { media } : {})
    });

    if (
      !sendResult.ok &&
      (sendResult.skipped ||
        sendResult.recipientInvalid ||
        sendResult.outcome === "not_sent" ||
        sendResult.outcome === "confirmed_failed")
    ) {
      // Meta proved that no message uses the file. Otherwise it stays: the
      // person may be about to open it.
      owned.discardMedia = discardMedia;
    }

    if (!sendResult.ok && sendResult.skipped) {
      // The breaker refused the call (open, or its one half-open probe is held
      // by another send): nothing reached the provider (Issue #1409). The row
      // waits with its retry count UNCHANGED and no delivery attempt recorded,
      // exactly like the gate's BREAKER_OPEN hold.
      await holdMessage(
        sql,
        tenantId,
        entry.id,
        new Date(clock().getTime() + SENDER_HOLD_MS),
        leaseUntil
      );
      result.held += 1;
      summary.held += 1;

      return;
    }

    if (sendResult.ok) {
      await recordDeliveryAttempt(
        sql,
        tenantId,
        entry.id,
        attemptNo,
        "success",
        providerName,
        sendResult.providerMessageId?.slice(0, MAX_RESPONSE_SNIPPET_LENGTH) ??
          null,
        null
      );
      await finalizeSent(
        sql,
        tenantId,
        entry,
        providerName,
        sendResult.providerMessageId,
        leaseUntil
      );

      log("info", "whatsapp.dispatch.sent", {
        correlationId: messageCorrelationId,
        tenantId,
        moduleKey: MODULE_KEY,
        templateKey: entry.template_key,
        recipient: entry.recipient_masked,
        ...(lane.senderAccountId
          ? { senderAccountId: lane.senderAccountId }
          : {})
      });
      result.sent += 1;
      summary.sent += 1;

      return;
    }

    const safeError = sanitizeProviderError(
      sendResult.error,
      entry,
      sendResult.failureCode
    ).slice(0, MAX_RESPONSE_SNIPPET_LENGTH);

    await recordDeliveryAttempt(
      sql,
      tenantId,
      entry.id,
      attemptNo,
      "failure",
      providerName,
      keepsNoProviderText(entry) ? null : safeError,
      safeError
    );

    if (
      (sendResult.failureCode === "unauthorized" ||
        sendResult.failureCode === "device_disconnected") &&
      lane.senderAccountId
    ) {
      // The provider rejected THIS sender's credential, or (StarSender, Issue
      // #1142) reported THIS device as disconnected. The rest of the lane is held
      // without another call; the credential or the pairing is the tenant's to
      // fix, and no other sender, device or credential is tried.
      lane.credentialRejected = true;
      attachments?.pausedSenders.add(lane.senderAccountId);
    }

    if (sendResult.failureCode === "rate_limited" && lane.senderAccountId) {
      // Issue #1143: back off THIS sender for the rest of the pass; the row
      // itself is retried with backoff below. No other sender is tried.
      lane.rateLimited = true;
      attachments?.pausedSenders.add(lane.senderAccountId);
    }

    if (sendResult.recipientInvalid) {
      // Not a delivery failure to retry and not an outage: the provider says
      // this number cannot receive WhatsApp. Suppress it so nothing else is
      // queued to it, and fail this row terminally.
      await withTenantOrThrow(
        sql,
        tenantId,
        async (tx) => {
          // Not for a recipient erased during the call (Issue #2341): the
          // masked number would come back.
          const known = (await tx`
            SELECT id FROM awcms_whatsapp_messages
            WHERE tenant_id = ${tenantId} AND id = ${entry.id}
              AND recipient <> ${ERASED_RECIPIENT}
            FOR UPDATE
          `) as unknown[];

          if (known.length === 0) return;

          await recordHardFailureSuppression(
            tx,
            tenantId,
            hashes,
            entry.recipient_masked
          );
        },
        { workClass: "background_sync" }
      );
      await terminal(
        "failed",
        retryCount + 1,
        sendResult.failureCode,
        safeError
      );
      result.recipientsSuppressed += 1;
      result.failed += 1;
      summary.failed += 1;

      return;
    }

    // A tenant-owned sender's 401 is retried with backoff like any transient
    // failure (bounded), not failed on the spot: the tenant may reconnect, and the
    // rest of this lane is held meanwhile (Issue #1233 L1).
    const retryable =
      sendResult.retryable ||
      (sendResult.failureCode === "unauthorized" &&
        lane.senderAccountId !== null);

    // Without proof that the provider does not have it, an `at_most_once`
    // message is not sent again (Issue #2324). A missing `outcome` is no proof.
    // A failure that is not retried anyway keeps its own code, unless the
    // adapter says that it does not know either.
    if (
      atMostOnce &&
      (sendResult.outcome === "unknown" ||
        (retryable &&
          sendResult.outcome !== "not_sent" &&
          sendResult.outcome !== "confirmed_failed"))
    ) {
      await failOutcomeUnknown(retryCount + 1);

      return;
    }

    const retry = retryable
      ? evaluateWhatsappRetry(retryCount, maxRetries, now)
      : { eligible: false as const };

    if (retry.eligible && retry.nextAttemptAt) {
      // Backoff counts from the real clock, not the pass's start.
      const delay = retry.nextAttemptAt.getTime() - now.getTime();

      await scheduleRetry(
        sql,
        tenantId,
        entry.id,
        retryCount + 1,
        new Date(clock().getTime() + delay),
        sendResult.failureCode,
        safeError,
        leaseUntil
      );
      log("warning", "whatsapp.dispatch.retry_scheduled", {
        correlationId: messageCorrelationId,
        tenantId,
        moduleKey: MODULE_KEY,
        templateKey: entry.template_key,
        retryCount: retryCount + 1,
        failureCode: sendResult.failureCode
      });
      result.retried += 1;
      summary.retried += 1;

      return;
    }

    await terminal("failed", retryCount + 1, sendResult.failureCode, safeError);
    log("error", "whatsapp.dispatch.failed", {
      correlationId: messageCorrelationId,
      tenantId,
      moduleKey: MODULE_KEY,
      templateKey: entry.template_key,
      failureCode: sendResult.failureCode
    });
    result.failed += 1;
    summary.failed += 1;

    return;

    /**
     * Everything that decides whether this row may be sent NOW. `null`: it may
     * not, and the row has been ended, held or scheduled here.
     */
    async function clearToSend() {
      // 2. Expiry: expired, never retried late.
      if (
        entry.expires_at &&
        new Date(entry.expires_at).getTime() <= clock().getTime()
      ) {
        await terminal(
          "expired",
          retryCount,
          "expired",
          "Message passed its expiry before it was sent."
        );
        result.expired += 1;

        return null;
      }

      // 2b. The sender (Issue #1141). A sender that cannot send now never sends
      //     through anything else: terminal for a sender that is gone or was never
      //     approved, a hold (the row waits, retry count untouched) for one that
      //     is only unavailable for now. No other sender, number or provider.
      const gate = await gateRow(lane, entry);

      if (!gate.ok) {
        if (gate.kind === "hold" && BOUNDED_HOLD_REASONS.has(gate.reason)) {
          // Retry with backoff and COUNT the attempt, so a sender whose credential
          // stays rejected (or a deployment that stays misconfigured) ends in a
          // terminal failure instead of waiting forever. No send was attempted
          // this time, so no delivery attempt is recorded.
          const retry = evaluateWhatsappRetry(retryCount, maxRetries, now);

          if (retry.eligible && retry.nextAttemptAt) {
            const delay = retry.nextAttemptAt.getTime() - now.getTime();

            await scheduleRetry(
              sql,
              tenantId,
              entry.id,
              retryCount + 1,
              new Date(clock().getTime() + delay),
              SENDER_UNAVAILABLE_FAILURE_CODE,
              `The sender cannot send this message yet (${gate.reason}).`,
              leaseUntil
            );
            result.retried += 1;
            summary.retried += 1;

            return null;
          }

          await terminal(
            "failed",
            retryCount + 1,
            SENDER_UNAVAILABLE_FAILURE_CODE,
            `The sender cannot send this message (${gate.reason}).`
          );
          log("warning", "whatsapp.dispatch.sender_unavailable", {
            correlationId: messageCorrelationId,
            tenantId,
            moduleKey: MODULE_KEY,
            senderAccountId: lane.senderAccountId,
            reason: gate.reason
          });
          result.failed += 1;
          summary.failed += 1;

          return null;
        }

        if (gate.kind === "hold") {
          await holdMessage(
            sql,
            tenantId,
            entry.id,
            new Date(clock().getTime() + (gate.holdMs ?? SENDER_HOLD_MS)),
            leaseUntil
          );
          result.held += 1;
          summary.held += 1;

          return null;
        }

        await terminal(
          "failed",
          retryCount,
          SENDER_UNAVAILABLE_FAILURE_CODE,
          `The sender cannot send this message (${gate.reason}).`
        );
        log("warning", "whatsapp.dispatch.sender_unavailable", {
          correlationId: messageCorrelationId,
          tenantId,
          moduleKey: MODULE_KEY,
          senderAccountId: lane.senderAccountId,
          reason: gate.reason
        });
        result.failed += 1;
        summary.failed += 1;

        return null;
      }

      const { metaWabaId } = gate;

      // 3. Eligibility, read again immediately before the send, under EVERY ring key.
      //    Keyed by the recipient, never by the sender (ADR-0148 section 4); a
      //    marketing consent must still cover the row's SNAPSHOTTED business
      //    scope (Issue #1231 M4): coverage can only have narrowed since enqueue
      //    (a withdrawal clears every brand), never be widened for this row.
      const hashes = recipientHashes(
        tenantId,
        { kind: entry.recipient_kind, value: entry.recipient },
        ring as Extract<RecipientKeyRing, { ok: true }>
      );
      const messageScope =
        entry.business_scope_type && entry.business_scope_id
          ? { type: entry.business_scope_type, id: entry.business_scope_id }
          : null;
      const decision = decideEligibility(
        entry.purpose as "transactional" | "security" | "marketing",
        await withTenantOrThrow(
          sql,
          tenantId,
          (tx) => readEligibilityFacts(tx, tenantId, hashes, messageScope),
          { workClass: "background_sync" }
        )
      );

      if (!decision.eligible) {
        const code =
          decision.kind === "consent_required"
            ? "consent_required"
            : decision.kind === "consent_scope_required"
              ? "consent_scope_required"
              : decision.reason === "hard_failure"
                ? "suppressed"
                : "consent_withdrawn";

        await terminal(
          "cancelled",
          retryCount,
          code,
          "Recipient is no longer eligible to receive this message."
        );
        result.cancelled += 1;

        return null;
      }

      // 4. The template must still be registered (a module may have been removed
      //    since enqueue); an unknown key is terminal, not retryable.
      const template = getWhatsappTemplate(entry.template_key);

      if (!template) {
        const reason = "Template is no longer registered.";

        await recordDeliveryAttempt(
          sql,
          tenantId,
          entry.id,
          attemptNo,
          "failure",
          gate.providerName,
          null,
          reason
        );
        await terminal("failed", retryCount + 1, "template_unknown", reason);
        result.failed += 1;
        summary.failed += 1;

        return null;
      }

      // The template changed while the row waited: it would go out without the
      // file (Issue #2342).
      if (
        entry.attachment_source !== null &&
        (template.attachment !== "required" || template.providerTemplate)
      ) {
        await terminal(
          "failed",
          retryCount + 1,
          "attachment_unsupported",
          "The template does not take a file any more."
        );
        result.failed += 1;
        summary.failed += 1;

        return null;
      }

      // 4b. Meta's own rules for a TENANT-OWNED Meta number (Issue #1143), read
      //     again immediately before the send: the template must still be
      //     approved on THIS sender's WABA (a webhook may have paused it), or a
      //     free-text row must still be inside the recipient's 24-hour window
      //     with THIS number. Terminal, never free text instead of a template,
      //     never another number.
      //     The deployment's own sender has no WABA of a tenant, so it keeps
      //     the declared name (Issue #2254).
      const purpose = entry.purpose as
        "transactional" | "security" | "marketing";
      let identity = metaTemplateIdentity(template, purpose);
      let serviceWindowOpen = false;

      if (metaWabaId !== null && lane.senderAccountId !== null) {
        const senderAccountId = lane.senderAccountId;
        const meta = await withTenantOrThrow(
          sql,
          tenantId,
          (tx) =>
            decideMetaSendForMessage(tx, {
              tenantId,
              senderAccountId,
              wabaId: metaWabaId,
              purpose,
              template,
              hashes,
              now: clock()
            }),
          { workClass: "background_sync" }
        );

        if (!meta.ok) {
          const code =
            meta.reason === "TEMPLATE_NOT_APPROVED"
              ? "template_not_approved"
              : "outside_service_window";

          await terminal(
            "failed",
            retryCount,
            code,
            meta.reason === "TEMPLATE_NOT_APPROVED"
              ? "The template is not approved on this sender's WABA."
              : "The recipient's 24-hour service window with this sender is closed."
          );
          result.failed += 1;
          summary.failed += 1;

          return null;
        }

        identity = meta.mode === "template" ? meta.identity : undefined;
        // A second lock on the same rule: a one-time code is never free text,
        // whatever the decision above says (Issue #2254).
        serviceWindowOpen =
          meta.mode === "session" && entry.purpose !== "security";
      }

      return { ...gate, hashes, template, identity, serviceWindowOpen };
    }

    /** `null`: there is nothing to send, and the row has been ended, held or scheduled here. */
    async function uploadAttachment(
      provider: WhatsappProvider
    ): Promise<WhatsappSendRequest["media"] | null> {
      const phase = attachments!;
      const sourceKey = entry.attachment_source!;
      const mimeType = entry.attachment_mime_type!;
      const end = async (code: string, text: string) => {
        await terminal("failed", retryCount + 1, code, text);
        result.failed += 1;
        summary.failed += 1;

        return null;
      };
      // Repeated whatever happened: neither step is a message, so nobody can
      // get it twice.
      const again = async (code: string, text: string) => {
        const retry = evaluateWhatsappRetry(retryCount, maxRetries, now);

        if (!retry.eligible || !retry.nextAttemptAt) return end(code, text);

        await scheduleRetry(
          sql,
          tenantId,
          entry.id,
          retryCount + 1,
          new Date(
            clock().getTime() + retry.nextAttemptAt.getTime() - now.getTime()
          ),
          code,
          text,
          leaseUntil
        );
        result.retried += 1;
        summary.retried += 1;

        return null;
      };
      const hold = async () => {
        await holdMessage(
          sql,
          tenantId,
          entry.id,
          new Date(clock().getTime() + SENDER_HOLD_MS),
          leaseUntil
        );
        result.held += 1;
        summary.held += 1;

        return null;
      };

      if (!provider.uploadMedia) {
        return end(
          "attachment_unsupported",
          "This sender's provider sends no files."
        );
      }

      // Before the file is read: it would be read for nothing.
      if (
        !getProviderCircuitBreaker(
          whatsappMediaBreakerKey(lane.breakerKey)
        ).wouldAllowAttempt(clock())
      ) {
        return hold();
      }

      const file = await readAttachment(sql, tenantId, entry.id, leaseUntil);

      if (!file) {
        result.leaseLost += 1;

        return null;
      }

      const fetched = await fetchWhatsappAttachment(sql, phase.sources, {
        tenantId,
        sourceKey,
        reference: file.reference,
        maxBytes: Number(entry.attachment_size_bytes),
        timeoutMs: phase.fetchTimeoutMs
      });

      if (fetched.kind === "unavailable") {
        return end(
          "attachment_unavailable",
          "The file is no longer available from the module that owns it."
        );
      }

      if (fetched.kind === "error") {
        (fetched.errorName === "TimeoutError"
          ? phase.hungSources
          : phase.failedSources
        ).add(sourceKey);
        log("warning", "whatsapp.dispatch.attachment_source_error", {
          correlationId: messageCorrelationId,
          tenantId,
          moduleKey: MODULE_KEY,
          attachmentSource: sourceKey,
          error: fetched.errorName
        });

        return again(
          "attachment_source_error",
          "The module that owns the file could not hand it over."
        );
      }

      if (
        !matchesWhatsappAttachment(fetched.bytes, {
          mimeType,
          sizeBytes: Number(entry.attachment_size_bytes),
          sha256: file.sha256
        })
      ) {
        return end(
          "attachment_mismatch",
          "The file is not the one this message was queued with."
        );
      }

      const uploaded = await provider.uploadMedia({
        bytes: fetched.bytes,
        mimeType
      });

      if (uploaded.ok) {
        owned.discardMedia = async () =>
          provider.deleteMedia?.(uploaded.mediaId);

        return {
          id: uploaded.mediaId,
          kind: mimeType === "application/pdf" ? "document" : "image",
          fileName: file.name
        };
      }

      if (uploaded.skipped) return hold();

      if (
        uploaded.failureCode === "unauthorized" ||
        uploaded.failureCode === "rate_limited"
      ) {
        phase.pausedSenders.add(lane.senderAccountId!);
      }

      const text = `The file could not be uploaded (${uploaded.failureCode}).`;

      await recordDeliveryAttempt(
        sql,
        tenantId,
        entry.id,
        attemptNo,
        "failure",
        lane.provider!.providerName,
        null,
        text
      );

      return uploaded.retryable
        ? again(uploaded.failureCode, text)
        : end(uploaded.failureCode, text);
    }
  }
}

/**
 * Job-level failure: a dispatcher pass that threw as a whole (not one message).
 * Records the `whatsapp.dispatch.failed` event in its own short transaction so
 * the failure is observable even though the pass itself aborted.
 */
export async function recordWhatsappDispatchFailure(
  sql: Bun.SQL,
  tenantId: string,
  failureCode: string,
  now: Date = new Date()
): Promise<void> {
  await withTenantOrThrow(
    sql,
    tenantId,
    (tx) =>
      emitWhatsappDispatchFailedEvent(tx, tenantId, {
        failureCode,
        occurredAt: now
      }),
    { workClass: "background_sync" }
  );
}

/**
 * For `outbound:release` after a restore (Issue #2437): what the restored
 * database still has queued is cancelled, never sent.
 */
export async function cancelWhatsappQueuedBefore(
  tx: Bun.SQL,
  tenantId: string,
  before: Date
): Promise<number> {
  const rows = (await tx`
    UPDATE awcms_whatsapp_messages
    SET status = 'cancelled', next_attempt_at = NULL,
        body = CASE WHEN contains_secret OR clear_content_at_end
                    THEN '' ELSE body END,
        variables = CASE WHEN contains_secret OR clear_content_at_end
                        THEN '{}'::jsonb ELSE variables END,
        updated_at = now()
    WHERE tenant_id = ${tenantId}
      AND status IN ('queued', 'retry_wait', 'sending')
      AND created_at < ${before}
    RETURNING id
  `) as { id: string }[];

  return rows.length;
}
