/**
 * Internal push dispatcher (Issue #465, epic #463, ADR-0074). NOT a public HTTP
 * endpoint — the same "trusted internal worker only" boundary as
 * `email/application/email-dispatch.ts` and
 * `sync-storage/application/object-dispatch.ts`. Invoked by
 * `scripts/push-dispatch.ts`, one tenant at a time.
 *
 * Three-phase pattern (ADR-0006 — never call a provider inside a DB
 * transaction), copied from `email-dispatch.ts` rather than reinvented:
 *
 * 1. CLAIM — one short transaction flips eligible `queued`/`retry_wait` rows to
 *    a transient `sending` (`FOR UPDATE SKIP LOCKED`), reusing
 *    `next_attempt_at` as the claim lease expiry. No new column: the same reuse
 *    `sql/014` and `object-dispatch.ts` established. The lease is READABLE, not
 *    write-only — a `sending` row whose lease has expired is re-claimed by a
 *    later pass, which is what keeps a worker that died mid-flight from
 *    stranding rows in permanent limbo (Issue #143).
 * 2. SEND — resolves the delivery target and calls the `PushProvider` OUTSIDE
 *    any transaction.
 * 3. FINALIZE — one short transaction per row: `sent`, or `retry_wait` with
 *    backoff, or terminal `failed`. Every attempt is recorded.
 *
 * The accepted trade-off is identical to its two siblings': a crash in the
 * narrow window after the provider accepted but before FINALIZE can produce one
 * duplicate notification. For a push that is a repeated banner, which is
 * strictly better than a notification stuck forever.
 *
 * ## The one thing this dispatcher does that email's does not
 *
 * It can DISABLE its target. A push service answering `404`/`410`, or FCM
 * answering `UNREGISTERED`, is not a delivery failure and not a provider
 * outage: it is the subscription reporting that it is dead. Retrying it wastes
 * the budget; failing it silently leaves a tombstone endpoint that collects one
 * permanent failure per message forever. So `subscriptionGone` is its own
 * result branch, and it takes the subscription out of every future fan-out.
 */
import { getProviderCircuitBreaker } from "../../../lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { log } from "../../../lib/logging/logger";
import { readOutboundHold } from "../../../lib/database/outbound-hold";
import {
  PUSH_CIRCUIT_BREAKER_KEY,
  isPushEnabled,
  resolvePushSendMaxRetries
} from "../domain/push-config";
import {
  PushAuthSecretError,
  resolvePushAuthSecretRing
} from "../domain/push-auth-secret";
import { evaluatePushRetry } from "../domain/push-retry";
import type {
  PushProvider,
  PushTarget
} from "../domain/push-provider-contract";
import { resolvePushProvider } from "../infrastructure/push-provider-resolver";
import {
  disablePushSubscription,
  buildDeliveryTarget,
  fetchDeliveryTargetRow,
  markSubscriptionDelivered
} from "./subscription-directory";

const MODULE_KEY = "push_delivery";

export const PUSH_DISPATCH_DEFAULT_LIMIT = 50;
export const PUSH_DISPATCH_LEASE_MINUTES = 2;
const MAX_RESPONSE_SNIPPET_LENGTH = 500;
/** How long a row waits after the breaker refused a call mid-pass (Issue #1409): the breaker's default open window. */
const PUSH_BREAKER_HOLD_MS = 30_000;

type ClaimedRow = {
  id: string;
  correlation_id: string | null;
  category: string;
  subscription_id: string;
  recipient_tenant_user_id: string | null;
  title: string;
  body: string;
  target_path: string | null;
  data: Record<string, string> | null;
  retry_count: string | number;
  /** The row was `sending` with an expired lease when claimed (Issue #1985). */
  reclaimed: boolean;
};

export type DispatchPushQueueOptions = {
  limit?: number;
  now?: Date;
  correlationId?: string;
  resolveProvider?: (env?: NodeJS.ProcessEnv) => PushProvider;
  env?: NodeJS.ProcessEnv;
};

export type DispatchPushQueueResult = {
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  /** Rows whose subscription the push service reported gone. Counted apart from `failed` because it is not an error to chase. */
  subscriptionsDisabled: number;
  /** Rows the circuit breaker refused mid-pass (open, or its one half-open probe was held): parked with no attempt and no retry spent. */
  deferred: number;
  breakerOpen: boolean;
};

/**
 * The claim predicate MIRRORS the lease it writes (Issue #143). A worker that
 * dies between CLAIM and FINALIZE leaves the row `sending`; since every
 * finalize is guarded by `status = 'sending'` and `cancelPushMessage` refuses
 * `sending`, such a row would be unsendable, uncancellable, and unretryable
 * without the `OR (status = 'sending' AND next_attempt_at <= now)` arm.
 */
async function claimEligibleMessages(
  sql: Bun.SQL,
  tenantId: string,
  now: Date,
  limit: number
): Promise<ClaimedRow[]> {
  const leaseExpiry = new Date(
    now.getTime() + PUSH_DISPATCH_LEASE_MINUTES * 60_000
  );

  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      if ((await readOutboundHold(tx)).held) return [];

      // `MATERIALIZED` is load-bearing: an inlined locking sub-select can be
      // re-run per outer row on stale statistics and claim more than `limit`
      // (Issue #1007). The CTE computes the locked, limited id set once.
      const rows = await tx`
        WITH due AS MATERIALIZED (
          SELECT id, (status = 'sending') AS reclaimed FROM awcms_push_messages
          WHERE tenant_id = ${tenantId}
            AND (
              (status IN ('queued', 'retry_wait')
                AND (next_attempt_at IS NULL OR next_attempt_at <= ${now}))
              OR (status = 'sending' AND next_attempt_at <= ${now})
            )
          ORDER BY
            CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,
            created_at
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE awcms_push_messages AS t
        SET status = 'sending', next_attempt_at = ${leaseExpiry},
            -- Issue #1985: re-claiming an EXPIRED sending row is a failed
            -- attempt; count it so a poison pill reaches the retry cap.
            retry_count = t.retry_count
              + CASE WHEN t.status = 'sending' THEN 1 ELSE 0 END,
            updated_at = now()
        FROM due
        WHERE t.id = due.id
        RETURNING t.id, t.correlation_id, t.category, t.subscription_id,
                  t.recipient_tenant_user_id, t.title, t.body, t.target_path, t.data, t.retry_count,
                  due.reclaimed
      `;

      return rows as unknown as ClaimedRow[];
    },
    { workClass: "background_sync" }
  );
}

/**
 * `ON CONFLICT DO NOTHING` is required by the expired-lease re-claim above: a
 * crash after this insert but before FINALIZE used to leave `retry_count`
 * untouched, so the re-claiming pass computed the same `attempt_no`; since
 * Issue #1985 the claim counts the re-claim and `attempt_no` moves on, and the
 * guard stays as defence. An unhandled 23505 would abort the whole pass and
 * take the other claimed messages with it.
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
      INSERT INTO awcms_push_delivery_attempts
        (tenant_id, message_id, attempt_no, outcome, provider_name,
         provider_response_snippet, error_message)
      VALUES (
        ${tenantId}, ${messageId}, ${attemptNo}, ${outcome}, ${providerName},
        ${snippet}, ${errorMessage}
      )
      ON CONFLICT ON CONSTRAINT awcms_push_delivery_attempts_unique_attempt
      DO NOTHING
    `,
    { workClass: "background_sync" }
  );
}

/**
 * `status = 'sent'` / `sent_at` record PROVIDER ACCEPTANCE (the push service
 * answered 2xx), not display on a device. `last_success_at` on the subscription
 * has the same meaning. See `PushDeliveryResult` in the provider contract.
 */
async function finalizeSent(
  sql: Bun.SQL,
  tenantId: string,
  row: ClaimedRow,
  providerName: string,
  providerMessageId: string | undefined,
  now: Date
): Promise<void> {
  await withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      await tx`
        UPDATE awcms_push_messages
        SET status = 'sent', sent_at = now(), next_attempt_at = null,
            updated_at = now(), provider_name = ${providerName},
            provider_message_id = ${providerMessageId ?? null}
        WHERE tenant_id = ${tenantId} AND id = ${row.id}
          AND status = 'sending'
      `;

      await markSubscriptionDelivered(tx, tenantId, row.subscription_id, now);
    },
    { workClass: "background_sync" }
  );
}

/**
 * Parks a row the breaker refused (Issue #1409): back to `retry_wait` with the
 * retry count UNCHANGED, since nothing reached the push service and this is not
 * a failed attempt.
 */
async function deferMessage(
  sql: Bun.SQL,
  tenantId: string,
  messageId: string,
  until: Date
): Promise<void> {
  await withTenantOrThrow(
    sql,
    tenantId,
    (tx) => tx`
      UPDATE awcms_push_messages
      SET status = 'retry_wait', next_attempt_at = ${until},
          updated_at = now()
      WHERE tenant_id = ${tenantId} AND id = ${messageId}
        AND status = 'sending'
    `,
    { workClass: "background_sync" }
  );
}

/** Reason stored when a re-claimed (lease-expired) row has used up its retries (Issue #1985). */
export const PUSH_LEASE_EXPIRED_RETRY_CAP_CODE = "LEASE_EXPIRED_RETRY_CAP";

/** Issue #1985 — fails a re-claimed row at the retry cap without sending it; the claim already counted the re-claim, so `retry_count` is not incremented again. */
async function failLeaseExpiredRetryCap(
  sql: Bun.SQL,
  tenantId: string,
  messageId: string
): Promise<void> {
  await withTenantOrThrow(
    sql,
    tenantId,
    (tx) => tx`
      UPDATE awcms_push_messages
      SET status = 'failed', next_attempt_at = null,
          last_error = ${`${PUSH_LEASE_EXPIRED_RETRY_CAP_CODE}: the message was claimed again after its lease expired and reached the retry limit; it was not sent.`},
          updated_at = now()
      WHERE tenant_id = ${tenantId} AND id = ${messageId}
        AND status = 'sending'
    `,
    { workClass: "background_sync" }
  );
}

async function finalizeFailure(
  sql: Bun.SQL,
  tenantId: string,
  messageId: string,
  currentRetryCount: number,
  maxRetries: number,
  retryable: boolean,
  now: Date,
  errorMessage: string
): Promise<{ eligible: boolean }> {
  const evaluation = retryable
    ? evaluatePushRetry(currentRetryCount, maxRetries, now)
    : { eligible: false as const };

  if (evaluation.eligible) {
    await withTenantOrThrow(
      sql,
      tenantId,
      (tx) => tx`
        UPDATE awcms_push_messages
        SET status = 'retry_wait', retry_count = ${currentRetryCount + 1},
            next_attempt_at = ${evaluation.nextAttemptAt},
            last_error = ${errorMessage}, updated_at = now()
        WHERE tenant_id = ${tenantId} AND id = ${messageId}
          AND status = 'sending'
      `,
      { workClass: "background_sync" }
    );

    return { eligible: true };
  }

  await withTenantOrThrow(
    sql,
    tenantId,
    (tx) => tx`
      UPDATE awcms_push_messages
      SET status = 'failed', retry_count = ${currentRetryCount + 1},
          next_attempt_at = null, last_error = ${errorMessage},
          updated_at = now()
      WHERE tenant_id = ${tenantId} AND id = ${messageId}
        AND status = 'sending'
    `,
    { workClass: "background_sync" }
  );

  return { eligible: false };
}

/**
 * Dispatches one batch of due `awcms_push_messages` rows for a single tenant.
 * Safe to call repeatedly (claim-lease pattern); the CLI loops per tenant to
 * drain a larger backlog.
 */
export async function dispatchPushQueue(
  sql: Bun.SQL,
  tenantId: string,
  options: DispatchPushQueueOptions = {}
): Promise<DispatchPushQueueResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const limit = options.limit ?? PUSH_DISPATCH_DEFAULT_LIMIT;
  const correlationId = options.correlationId ?? crypto.randomUUID();
  const maxRetries = resolvePushSendMaxRetries(env);
  const breaker = getProviderCircuitBreaker(PUSH_CIRCUIT_BREAKER_KEY);
  const breakerOpen = !breaker.wouldAllowAttempt(now);

  const result: DispatchPushQueueResult = {
    claimed: 0,
    sent: 0,
    retried: 0,
    failed: 0,
    subscriptionsDisabled: 0,
    deferred: 0,
    breakerOpen
  };

  // Feature-flag rule: off means the provider is never touched AND nothing is
  // claimed, so a disabled deployment can never accumulate rows stranded in
  // `sending` limbo.
  if (!isPushEnabled(env)) {
    return result;
  }

  if (breakerOpen) {
    log("warning", "push.dispatch.breaker_open", {
      correlationId,
      tenantId,
      moduleKey: MODULE_KEY
    });

    return result;
  }

  const claimed = await claimEligibleMessages(sql, tenantId, now, limit);
  result.claimed = claimed.length;

  if (claimed.length === 0) {
    return result;
  }

  const authSecretRing = resolvePushAuthSecretRing(env);
  const provider = (options.resolveProvider ?? resolvePushProvider)(env);
  const providerName = env.PUSH_PROVIDER ?? "unknown";

  log("info", "push.dispatch.claimed", {
    correlationId,
    tenantId,
    moduleKey: MODULE_KEY,
    count: claimed.length
  });

  for (const entry of claimed) {
    const retryCount = Number(entry.retry_count);
    const attemptNo = retryCount + 1;
    const messageCorrelationId = entry.correlation_id ?? correlationId;

    // Issue #1985: a lease-expired re-claim already counted itself in the
    // claim; at the cap the row fails without a send.
    if (entry.reclaimed && retryCount >= maxRetries) {
      await recordDeliveryAttempt(
        sql,
        tenantId,
        entry.id,
        attemptNo,
        "failure",
        providerName,
        null,
        PUSH_LEASE_EXPIRED_RETRY_CAP_CODE
      );
      await failLeaseExpiredRetryCap(sql, tenantId, entry.id);
      log("error", "push.dispatch.failed", {
        correlationId: messageCorrelationId,
        tenantId,
        moduleKey: MODULE_KEY,
        category: entry.category,
        retryCount,
        error: PUSH_LEASE_EXPIRED_RETRY_CAP_CODE
      });
      result.failed += 1;
      continue;
    }

    let target: PushTarget | null;

    try {
      // Read the row inside the tenant transaction, build the target (hash
      // check + decrypt) OUTSIDE it: a refusal here is not a database failure
      // and must not feed the circuit breaker (Issue #1089, L1).
      const targetRow = await withTenantOrThrow(
        sql,
        tenantId,
        (tx) =>
          fetchDeliveryTargetRow(
            tx,
            tenantId,
            entry.subscription_id,
            entry.recipient_tenant_user_id
          ),
        { workClass: "background_sync" }
      );

      target = targetRow
        ? buildDeliveryTarget(
            targetRow,
            tenantId,
            authSecretRing.ok ? authSecretRing : null
          )
        : null;
    } catch (error) {
      // Issue #1089: a ciphertext row whose secret cannot be produced. The
      // message is a fixed string (no secret, ciphertext or key material), so it
      // is safe to persist as the attempt's error. Missing/rotated-away key is
      // retryable (an operator can fix it); a failed authentication is not.
      if (!(error instanceof PushAuthSecretError)) {
        throw error;
      }

      await recordDeliveryAttempt(
        sql,
        tenantId,
        entry.id,
        attemptNo,
        "failure",
        providerName,
        null,
        error.message
      );
      const outcome = await finalizeFailure(
        sql,
        tenantId,
        entry.id,
        retryCount,
        maxRetries,
        error.retryable,
        now,
        error.message
      );

      if (outcome.eligible) {
        result.retried += 1;
      } else {
        result.failed += 1;
      }

      continue;
    }

    if (!target) {
      const reason = "Subscription is no longer active.";

      await recordDeliveryAttempt(
        sql,
        tenantId,
        entry.id,
        attemptNo,
        "failure",
        providerName,
        null,
        reason
      );
      await finalizeFailure(
        sql,
        tenantId,
        entry.id,
        retryCount,
        maxRetries,
        false,
        now,
        reason
      );
      result.failed += 1;
      continue;
    }

    if (!provider.supportedTransports.includes(target.transport)) {
      // Checked here rather than discovered at the wire: a `web_push` row under
      // `PUSH_PROVIDER=fcm` is a configuration mismatch, and burning retries on
      // it would hide that behind an exhausted retry count.
      const reason = `Configured provider cannot deliver transport '${target.transport}'.`;

      await recordDeliveryAttempt(
        sql,
        tenantId,
        entry.id,
        attemptNo,
        "failure",
        providerName,
        null,
        reason
      );
      await finalizeFailure(
        sql,
        tenantId,
        entry.id,
        retryCount,
        maxRetries,
        false,
        now,
        reason
      );
      result.failed += 1;
      continue;
    }

    const deliveryResult = await provider.send(target, {
      title: entry.title,
      body: entry.body,
      ...(entry.target_path ? { targetPath: entry.target_path } : {}),
      ...(entry.data ? { data: entry.data } : {}),
      correlationId: messageCorrelationId
    });

    if (!deliveryResult.ok && deliveryResult.skipped) {
      // The breaker refused the call (open, or its one half-open probe is held
      // by another send): nothing reached the push service (Issue #1409). No
      // attempt row and no retry spent.
      await deferMessage(
        sql,
        tenantId,
        entry.id,
        new Date(now.getTime() + PUSH_BREAKER_HOLD_MS)
      );
      result.deferred += 1;
      continue;
    }

    if (deliveryResult.ok) {
      await recordDeliveryAttempt(
        sql,
        tenantId,
        entry.id,
        attemptNo,
        "success",
        providerName,
        deliveryResult.providerMessageId?.slice(
          0,
          MAX_RESPONSE_SNIPPET_LENGTH
        ) ?? null,
        null
      );
      await finalizeSent(
        sql,
        tenantId,
        entry,
        providerName,
        deliveryResult.providerMessageId,
        now
      );

      log("info", "push.dispatch.sent", {
        correlationId: messageCorrelationId,
        tenantId,
        moduleKey: MODULE_KEY,
        category: entry.category
      });
      result.sent += 1;
      continue;
    }

    const safeError = deliveryResult.error.slice(
      0,
      MAX_RESPONSE_SNIPPET_LENGTH
    );

    await recordDeliveryAttempt(
      sql,
      tenantId,
      entry.id,
      attemptNo,
      "failure",
      providerName,
      safeError,
      safeError
    );

    if (deliveryResult.subscriptionGone) {
      await withTenantOrThrow(
        sql,
        tenantId,
        (tx) =>
          disablePushSubscription(
            tx,
            tenantId,
            entry.subscription_id,
            safeError
          ),
        { workClass: "background_sync" }
      );

      // Terminal for this row and every future one aimed at this target — the
      // subscription is out of the fan-out from here on.
      await finalizeFailure(
        sql,
        tenantId,
        entry.id,
        retryCount,
        maxRetries,
        false,
        now,
        safeError
      );
      result.subscriptionsDisabled += 1;
      continue;
    }

    const finalized = await finalizeFailure(
      sql,
      tenantId,
      entry.id,
      retryCount,
      maxRetries,
      deliveryResult.retryable,
      now,
      safeError
    );

    if (finalized.eligible) {
      log("warning", "push.dispatch.retry_scheduled", {
        correlationId: messageCorrelationId,
        tenantId,
        moduleKey: MODULE_KEY,
        category: entry.category,
        retryCount: retryCount + 1,
        error: safeError
      });
      result.retried += 1;
    } else {
      log("error", "push.dispatch.failed", {
        correlationId: messageCorrelationId,
        tenantId,
        moduleKey: MODULE_KEY,
        category: entry.category,
        retryCount: retryCount + 1,
        error: safeError
      });
      result.failed += 1;
    }
  }

  return result;
}

/**
 * For `outbound:release` after a restore (Issue #2437): what the restored
 * database still has queued is cancelled, never sent.
 */
export async function cancelPushQueuedBefore(
  tx: Bun.SQL,
  tenantId: string,
  before: Date
): Promise<number> {
  const rows = (await tx`
    UPDATE awcms_push_messages
    SET status = 'cancelled', next_attempt_at = NULL, updated_at = now()
    WHERE tenant_id = ${tenantId}
      AND status IN ('queued', 'retry_wait', 'sending')
      AND created_at < ${before}
    RETURNING id
  `) as { id: string }[];

  return rows.length;
}
