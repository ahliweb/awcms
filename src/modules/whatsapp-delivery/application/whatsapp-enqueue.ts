/**
 * Enqueue side of the WhatsApp queue and the `WhatsappDeliveryPort` adapter
 * (Issue #963, ADR-0133 section 8).
 *
 * Takes the CALLER's open transaction, so the message is committed with the
 * fact that produced it (a rolled-back booking sends no reminder). Nothing here
 * touches a provider and nothing here can: sending is `whatsapp-dispatch.ts`,
 * outside any transaction.
 *
 * Refusals are RETURNED, not thrown, so a booking is never rolled back because
 * a reminder could not be queued. A programming error (an empty idempotency
 * key) IS thrown: no honest result exists for it.
 *
 * ## Order of the checks, and why
 *
 * 1. disabled flag, 2. template, 3. expiry rule, 4. recipient, 5. idempotent
 *    replay, 6. length of the text (Issue #2324), 7. sender (Issue #1141),
 *    8. suppression/consent, 9. rate limits, 10. INSERT.
 *
 * The replay check precedes eligibility on purpose: a retried enqueue whose
 * original already queued must answer `duplicate`, not "now suppressed". A
 * message that exists is never contradicted by state that changed afterwards.
 * It also precedes the sender check, so a replay stays `duplicate` even if its
 * sender has since been revoked: the message exists with the sender it was given.
 *
 * ## The sender (Issue #1141, ADR-0148 section 4)
 *
 * Chosen by `resolveEnqueueSender` and SNAPSHOTTED on the row; `null` is the
 * deployment sender and takes today's path with no extra query beyond one read
 * of the (usually empty) policy table. A sender that cannot send is
 * `refused: SENDER_UNAVAILABLE` and nothing is queued: never another sender,
 * never the other provider. Consent, suppression and the rate limits are keyed
 * by the RECIPIENT, never the sender, so they run unchanged for every sender.
 *
 * ## Marketing consent is per brand (Issue #1231 M4, option (c))
 *
 * A granted marketing consent must also cover the message's business scope:
 * that brand listed on the row, or, for a message with no scope, an unscoped
 * (or legacy) opt-in. Otherwise `refused: CONSENT_SCOPE_REQUIRED`, nothing is
 * queued, and nothing is retried under another scope or purpose. The SAME rule
 * runs again at dispatch.
 */
import { log } from "../../../lib/logging/logger";
import { messageScopeFilter } from "./whatsapp-message-scope-filter";
import type { ChannelAccountPort } from "../../_shared/ports/channel-account-port";
import type {
  EnqueueWhatsappInput,
  EnqueueWhatsappResult,
  WhatsappDeliveryPort,
  WhatsappStatus,
  WhatsappTenantTx
} from "../../_shared/ports/whatsapp-delivery-port";
import { isValidWhatsappAttachment } from "../domain/whatsapp-attachment";
import {
  isWhatsappAttachmentsEnabled,
  isWhatsappEnabled,
  isWhatsappUserIdRecipientsEnabled,
  resolveWhatsappDefaultCountryCode,
  resolveWhatsappRatePerRecipientPerHour,
  resolveWhatsappRatePerTenantPerHour,
  resolveWhatsappRateSecurityPerRecipientPerHour
} from "../domain/whatsapp-config";
import { isBusinessScopedUserId } from "../domain/meta-cloud-policy";
import { decideEligibility } from "../domain/whatsapp-eligibility";
import { WHATSAPP_MESSAGE_QUEUED_EVENT_TYPE } from "../domain/whatsapp-events";
import {
  hashListParam,
  maskRecipientValue,
  normalizePhoneNumber,
  parseRecipientHashKeys,
  recipientHashes,
  type RecipientHashes,
  type RecipientValue
} from "../domain/whatsapp-recipient";
import {
  META_AUTHENTICATION_CODE_MAX_LENGTH,
  authenticationCodeVariable,
  getWhatsappTemplate,
  renderWhatsappTemplate
} from "../domain/whatsapp-templates";
import type { BusinessScopeHierarchyPort } from "../../_shared/ports/business-scope-hierarchy-port";
import { eraseWhatsappRecipient } from "./whatsapp-recipient-erasure";
import { whatsappBusinessScopeResolver } from "../infrastructure/business-scope-resolver";
import { loadChannelAccountPort } from "../infrastructure/channel-account-port-loader";
import {
  declaredWhatsappAttachmentSources,
  type DeclaredWhatsappAttachmentSource
} from "./whatsapp-attachment-sources";
import { readEligibilityFacts } from "./whatsapp-consent-directory";
import { decideMetaSendForMessage } from "./whatsapp-meta-directory";
import { emitWhatsappMessageEvent } from "./whatsapp-event-emit";
import {
  getInboundMediaStatus,
  requestInboundMedia
} from "./whatsapp-media-requests";
import {
  logSenderRefusal,
  resolveEnqueueSender
} from "./whatsapp-sender-directory";

const MODULE_KEY = "whatsapp_delivery";
const ATTACHMENT_EXPIRY_MS = 24 * 60 * 60 * 1000;

export type EnqueueWhatsappOptions = {
  env?: NodeJS.ProcessEnv;
  now?: Date;
  /**
   * How a tenant-owned sender is resolved (Issue #1141). Omitted: the
   * `channel_accounts` adapter, loaded lazily and only when a sender is in play.
   * A test seam and the composition roots' override; never a request input.
   */
  senders?: ChannelAccountPort;
  /**
   * Issue #1231 M4 (audit M-1). Resolves the business scope of a MARKETING
   * message against the tenant. Omitted: `tenant_admin`'s office hierarchy. A
   * test seam, never a request input.
   */
  scopes?: BusinessScopeHierarchyPort;
  /** Issue #2342. Omitted: what the modules declare. A test seam, never a request input. */
  attachmentSources?: readonly DeclaredWhatsappAttachmentSource[];
};

type ResolvedRecipient =
  | ({ ok: true; profileId: string | null } & RecipientValue)
  | { ok: false; reason: "RECIPIENT_INVALID" | "RECIPIENT_UNRESOLVED" };

async function resolveRecipient(
  tx: Bun.SQL,
  input: EnqueueWhatsappInput,
  env: NodeJS.ProcessEnv
): Promise<ResolvedRecipient> {
  const defaultCountryCode = resolveWhatsappDefaultCountryCode(env);

  if (input.recipient.kind === "user_id") {
    const { userId } = input.recipient;

    return isBusinessScopedUserId(userId)
      ? { ok: true, kind: "user_id", value: userId, profileId: null }
      : { ok: false, reason: "RECIPIENT_INVALID" };
  }

  if (input.recipient.kind === "address") {
    const phone = normalizePhoneNumber(
      input.recipient.phone,
      defaultCountryCode
    );

    return phone.valid
      ? { ok: true, kind: "phone", value: phone.e164, profileId: null }
      : { ok: false, reason: "RECIPIENT_INVALID" };
  }

  const profileId = input.recipient.profileId;
  const rows = (await tx`
    SELECT normalized_value
    FROM awcms_profile_identifiers
    WHERE tenant_id = ${input.tenantId} AND profile_id = ${profileId}
      AND identifier_type IN ('whatsapp', 'phone') AND deleted_at IS NULL
    ORDER BY (identifier_type = 'whatsapp') DESC, is_primary DESC, created_at
    LIMIT 1
  `) as { normalized_value: string }[];

  if (!rows[0]) {
    return { ok: false, reason: "RECIPIENT_UNRESOLVED" };
  }

  const phone = normalizePhoneNumber(
    rows[0].normalized_value,
    defaultCountryCode
  );

  return phone.valid
    ? { ok: true, kind: "phone", value: phone.e164, profileId }
    : { ok: false, reason: "RECIPIENT_UNRESOLVED" };
}

async function findByIdempotencyKey(
  tx: Bun.SQL,
  tenantId: string,
  idempotencyKey: string
): Promise<string | null> {
  const rows = (await tx`
    SELECT id FROM awcms_whatsapp_messages
    WHERE tenant_id = ${tenantId} AND idempotency_key = ${idempotencyKey}
  `) as { id: string }[];

  return rows[0]?.id ?? null;
}

/**
 * Bounded counts over the trailing hour: each subquery stops at the limit, so
 * the check costs at most `limit` index rows however busy the tenant is. The
 * count is racy under concurrency (two enqueues can both pass at limit - 1);
 * the limit is a cost and abuse control, not an exact quota.
 */
async function isRateLimited(
  tx: Bun.SQL,
  tenantId: string,
  hashes: RecipientHashes,
  purpose: string,
  env: NodeJS.ProcessEnv
): Promise<boolean> {
  const security = purpose === "security";
  // Two buckets per recipient: `security` (OTP) and everything else count
  // separately, each against its own limit.
  const perRecipient = security
    ? resolveWhatsappRateSecurityPerRecipientPerHour(env)
    : resolveWhatsappRatePerRecipientPerHour(env);
  const perTenant = resolveWhatsappRatePerTenantPerHour(env);
  const list = hashListParam(hashes);

  const rows = (await tx`
    SELECT
      (SELECT count(*) FROM (
        SELECT 1 FROM awcms_whatsapp_messages
        WHERE tenant_id = ${tenantId}
          AND recipient_hash = ANY(string_to_array(${list}, ','))
          AND (purpose = 'security') = ${security}
          AND created_at > now() - interval '1 hour'
        LIMIT ${perRecipient}) r) AS recipient_count,
      (SELECT count(*) FROM (
        SELECT 1 FROM awcms_whatsapp_messages
        WHERE tenant_id = ${tenantId}
          AND created_at > now() - interval '1 hour'
        LIMIT ${perTenant}) t) AS tenant_count
  `) as { recipient_count: string | number; tenant_count: string | number }[];

  return (
    Number(rows[0]?.recipient_count ?? 0) >= perRecipient ||
    Number(rows[0]?.tenant_count ?? 0) >= perTenant
  );
}

export async function enqueueWhatsappMessage(
  tx: WhatsappTenantTx,
  input: EnqueueWhatsappInput,
  options: EnqueueWhatsappOptions = {}
): Promise<EnqueueWhatsappResult> {
  if (!input.idempotencyKey || input.idempotencyKey.length > 200) {
    throw new TypeError(
      "enqueueWhatsappMessage requires an idempotencyKey of 1..200 characters."
    );
  }

  const env = options.env ?? process.env;
  const now = options.now ?? new Date();

  if (!isWhatsappEnabled(env)) {
    // Nothing is written: a disabled deployment must not accumulate rows that
    // nothing will ever claim.
    return { status: "refused", reason: "DISABLED" };
  }

  // Fail closed: without a usable key ring there is no safe way to look a
  // recipient up in the consent and suppression stores, so nothing is queued.
  const ring = parseRecipientHashKeys(env);

  if (!ring.ok) {
    return { status: "refused", reason: "MISCONFIGURED" };
  }

  const template = getWhatsappTemplate(input.templateKey);

  if (!template) {
    return { status: "refused", reason: "TEMPLATE_UNKNOWN" };
  }

  if (template.purpose === "security" && !input.expiresAt) {
    return { status: "refused", reason: "EXPIRY_REQUIRED" };
  }

  const attachment = input.attachment ?? null;

  if (template.attachment ? attachment === null : attachment !== null) {
    return { status: "refused", reason: "ATTACHMENT_INVALID" };
  }

  if (
    attachment !== null &&
    (!isValidWhatsappAttachment(attachment) ||
      !(options.attachmentSources ?? declaredWhatsappAttachmentSources()).some(
        ({ source }) => source.key === attachment.source
      ))
  ) {
    return { status: "refused", reason: "ATTACHMENT_INVALID" };
  }

  const recipient = await resolveRecipient(tx, input, env);

  if (!recipient.ok) {
    return { status: "refused", reason: recipient.reason };
  }

  const existing = await findByIdempotencyKey(
    tx,
    input.tenantId,
    input.idempotencyKey
  );

  if (existing) {
    return { status: "duplicate", messageId: existing };
  }

  const rendered = renderWhatsappTemplate(template, input.variables);

  if (rendered.tooLong.length > 0) {
    log("warning", "whatsapp.enqueue.text_too_long", {
      tenantId: input.tenantId,
      moduleKey: MODULE_KEY,
      correlationId: input.correlationId,
      templateKey: template.key,
      tooLong: rendered.tooLong.join(",")
    });

    return { status: "refused", reason: "TEXT_TOO_LONG" };
  }

  const hashes = recipientHashes(input.tenantId, recipient, ring);
  const recipientMasked = maskRecipientValue(recipient);

  const sender = await resolveEnqueueSender(tx, {
    tenantId: input.tenantId,
    input,
    purpose: template.purpose,
    hashes,
    senders: async () => options.senders ?? (await loadChannelAccountPort()),
    env
  });

  if (!sender.ok) {
    logSenderRefusal(input.tenantId, sender.detail, input.correlationId);

    return { status: "refused", reason: sender.reason };
  }

  const ownMetaNumber =
    sender.senderAccountId !== null &&
    sender.resolved?.provider === "whatsapp_cloud";

  // Only Meta takes a file here, and only through the tenant's own number.
  if (
    attachment !== null &&
    (!isWhatsappAttachmentsEnabled(env) || !ownMetaNumber)
  ) {
    return { status: "refused", reason: "ATTACHMENT_NOT_SUPPORTED" };
  }

  // Issue #2347: the id means nothing to another provider, Meta sends no
  // one-time code to it, and no marketing opt-in can be recorded under it. No
  // other sender is tried.
  if (
    recipient.kind === "user_id" &&
    (!isWhatsappUserIdRecipientsEnabled(env) ||
      !ownMetaNumber ||
      template.purpose !== "transactional")
  ) {
    return { status: "refused", reason: "RECIPIENT_NOT_SUPPORTED" };
  }

  // The brand of a MARKETING message decides which opt-in covers it, so it must
  // be a REAL scope of this tenant (#1231 audit M-1): an unknown type, an id
  // that does not exist, another tenant's, a deleted or inactive office is
  // `BUSINESS_SCOPE_UNRESOLVED`, nothing queued. It is still the scope the
  // CALLER declares: with a scoped sender it is bound to that sender's own
  // scope (`senderScopeAllows`); with a tenant-wide or deployment sender
  // nothing ties the declared brand to the number that sends it (README).
  if (template.purpose === "marketing" && sender.businessScope !== null) {
    const resolution = await (
      options.scopes ?? whatsappBusinessScopeResolver
    ).resolveScope(
      tx,
      input.tenantId,
      sender.businessScope.type,
      sender.businessScope.id
    );

    if (!resolution.resolved) {
      return { status: "refused", reason: "BUSINESS_SCOPE_UNRESOLVED" };
    }
  }

  // Coverage is asked for the scope the message is SNAPSHOTTED with (the
  // request's, or the thread's for a reply).
  const decision = decideEligibility(
    template.purpose,
    await readEligibilityFacts(tx, input.tenantId, hashes, sender.businessScope)
  );

  if (!decision.eligible) {
    switch (decision.kind) {
      case "consent_required":
        return { status: "refused", reason: "CONSENT_REQUIRED" };
      case "consent_scope_required":
        return { status: "refused", reason: "CONSENT_SCOPE_REQUIRED" };
      case "suppressed":
        return { status: "suppressed", reason: decision.reason };
    }
  }

  // Issue #1143: Meta's own rules, for a TENANT-OWNED Meta number only (not the
  // deployment sender, not StarSender). The template must be approved on THAT
  // number's WABA in the category the purpose requires; a registration without
  // a provider template may go only inside the 24-hour window the recipient
  // opened with THAT number. Checked again immediately before the send.
  if (
    sender.resolved?.provider === "whatsapp_cloud" &&
    sender.senderAccountId !== null
  ) {
    const meta = await decideMetaSendForMessage(tx, {
      tenantId: input.tenantId,
      senderAccountId: sender.senderAccountId,
      wabaId: sender.resolved.containerExternalId!,
      purpose: template.purpose,
      template,
      hashes,
      now
    });

    if (!meta.ok) {
      return { status: "refused", reason: meta.reason };
    }

    // Issue #2254: refused here, where the caller still learns of it.
    const codeVariable = authenticationCodeVariable(template);

    if (
      template.purpose === "security" &&
      codeVariable !== null &&
      (rendered.variables[codeVariable] ?? "").length >
        META_AUTHENTICATION_CODE_MAX_LENGTH
    ) {
      return { status: "refused", reason: "TEXT_TOO_LONG" };
    }
  }

  if (await isRateLimited(tx, input.tenantId, hashes, template.purpose, env)) {
    return { status: "refused", reason: "RATE_LIMITED" };
  }

  const dueAt = input.notBefore ?? now;
  // A reply with a file is worth nothing after the 24-hour window. The end lets
  // the purge empty a row that no dispatcher ever reaches (Issue #2342).
  const expiresAt =
    input.expiresAt ??
    (attachment ? new Date(dueAt.getTime() + ATTACHMENT_EXPIRY_MS) : null);

  const inserted = (await tx`
    INSERT INTO awcms_whatsapp_messages
      (tenant_id, idempotency_key, correlation_id, template_key,
       template_version, purpose, recipient, recipient_kind, recipient_hash,
       recipient_masked, profile_id, variables, body, contains_secret, status, not_before,
       expires_at, next_attempt_at, created_by, sender_account_id,
       sender_selection, sender_policy_version, business_scope_type,
       business_scope_id, sender_external_id, sender_container_external_id,
       delivery_policy, clear_content_at_end, attachment_source,
       attachment_reference, attachment_mime_type, attachment_size_bytes,
       attachment_sha256, attachment_name)
    VALUES (
      ${input.tenantId}, ${input.idempotencyKey}, ${input.correlationId ?? null},
      ${template.key}, ${template.version}, ${template.purpose},
      ${recipient.value}, ${recipient.kind}, ${hashes.primary},
      ${recipientMasked},
      ${recipient.profileId}, ${rendered.variables}::jsonb, ${rendered.body},
      ${rendered.containsSecret}, 'queued', ${input.notBefore ?? null},
      ${expiresAt}, ${dueAt}, ${input.createdBy ?? null},
      ${sender.senderAccountId}, ${sender.selection}, ${sender.policyVersion},
      ${sender.businessScope?.type ?? null}, ${sender.businessScope?.id ?? null},
      ${sender.resolved?.externalId ?? null},
      ${sender.resolved?.containerExternalId ?? null},
      ${template.deliveryPolicy ?? "at_least_once"},
      ${template.clearContentAtEnd ?? false},
      ${attachment?.source ?? null}, ${attachment?.reference ?? null},
      ${attachment?.mimeType ?? null}, ${attachment?.sizeBytes ?? null},
      ${attachment?.sha256 ?? null}, ${attachment?.displayName ?? null}
    )
    ON CONFLICT ON CONSTRAINT awcms_whatsapp_messages_idempotency_unique
    DO NOTHING
    RETURNING id
  `) as { id: string }[];

  if (inserted.length === 0) {
    // Lost a race to a concurrent enqueue of the same key: that one is the
    // message, and this call is its replay.
    const winner = await findByIdempotencyKey(
      tx,
      input.tenantId,
      input.idempotencyKey
    );

    if (winner) {
      return { status: "duplicate", messageId: winner };
    }

    throw new Error("WhatsApp enqueue conflicted but found no existing row.");
  }

  const messageId = inserted[0]!.id;

  await emitWhatsappMessageEvent(
    tx,
    input.tenantId,
    WHATSAPP_MESSAGE_QUEUED_EVENT_TYPE,
    {
      messageId,
      templateKey: template.key,
      purpose: template.purpose,
      recipientMasked,
      status: "queued",
      senderAccountId: sender.senderAccountId,
      correlationId: input.correlationId ?? null,
      actorTenantUserId: input.createdBy ?? null
    }
  );

  log("info", "whatsapp.enqueue.queued", {
    tenantId: input.tenantId,
    moduleKey: MODULE_KEY,
    correlationId: input.correlationId,
    templateKey: template.key,
    purpose: template.purpose,
    recipient: recipientMasked,
    ...(sender.senderAccountId
      ? {
          senderAccountId: sender.senderAccountId,
          senderSelection: sender.selection
        }
      : {}),
    droppedVariableCount: rendered.droppedVariables.length
  });

  return { status: "queued", messageId };
}

type StatusRow = {
  id: string;
  template_key: string;
  purpose: WhatsappStatus["purpose"];
  status: WhatsappStatus["status"];
  recipient_masked: string;
  failure_code: string | null;
  sent_at: Date | string | null;
  created_at: Date | string;
};

const iso = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString();

export async function getWhatsappStatusByCorrelation(
  tx: Bun.SQL,
  tenantId: string,
  correlationId: string
): Promise<WhatsappStatus[]> {
  const rows = (await tx`
    SELECT id, template_key, purpose, status, recipient_masked, failure_code,
           sent_at, created_at
    FROM awcms_whatsapp_messages
    WHERE tenant_id = ${tenantId} AND correlation_id = ${correlationId}
    ORDER BY created_at, id
    LIMIT 200
  `) as StatusRow[];

  return rows.map((row) => ({
    messageId: row.id,
    templateKey: row.template_key,
    purpose: row.purpose,
    status: row.status,
    recipientMasked: row.recipient_masked,
    failureCode: row.failure_code,
    sentAt: row.sent_at ? iso(row.sent_at) : null,
    createdAt: iso(row.created_at)
  }));
}

/**
 * Cancels still-waiting messages for a correlation id. Refuses `sending`
 * (already in a provider call), so it is a no-op once sent — as the port
 * promises. Secrets are cleared with the cancel.
 */
export async function cancelWhatsappByCorrelation(
  tx: Bun.SQL,
  tenantId: string,
  correlationId: string
): Promise<number> {
  const rows = (await tx`
    UPDATE awcms_whatsapp_messages
    SET status = 'cancelled', next_attempt_at = NULL,
        failure_code = 'cancelled',
        body = CASE WHEN contains_secret OR clear_content_at_end
                        THEN '' ELSE body END,
        variables = CASE WHEN contains_secret OR clear_content_at_end
                        THEN '{}'::jsonb ELSE variables END,
        updated_at = now()
    WHERE tenant_id = ${tenantId} AND correlation_id = ${correlationId}
      AND status IN ('queued', 'retry_wait')
    RETURNING id
  `) as { id: string }[];

  return rows.length;
}

/** Cancels one message by id (the operator action). Same rules as the correlation form. */
export async function cancelWhatsappMessage(
  tx: Bun.SQL,
  tenantId: string,
  messageId: string,
  /**
   * Issue #1265: `null` (explicit, REQUIRED choice) may cancel any row of the tenant; a list
   * restricts the cancel to messages whose own business scope is listed, so a
   * message of another brand, or an unscoped one, is "not cancelled" exactly
   * like an unknown id.
   */
  scopeKeys: string[] | null
): Promise<{ cancelled: boolean }> {
  const scope = messageScopeFilter(tx, scopeKeys);
  const rows = (await tx`
    UPDATE awcms_whatsapp_messages
    SET status = 'cancelled', next_attempt_at = NULL,
        failure_code = 'cancelled',
        body = CASE WHEN contains_secret OR clear_content_at_end
                        THEN '' ELSE body END,
        variables = CASE WHEN contains_secret OR clear_content_at_end
                        THEN '{}'::jsonb ELSE variables END,
        updated_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${messageId}
      AND status IN ('queued', 'retry_wait')
      AND (${scope.unconfined}::boolean
           OR (business_scope_type || ':' || business_scope_id::text) = ANY(${scope.keys}))
    RETURNING id
  `) as { id: string }[];

  return { cancelled: rows.length > 0 };
}

/** The adapter the composition root hands to consumers (ADR-0011). */
export const whatsappDeliveryPortAdapter: WhatsappDeliveryPort = {
  enqueue: (tx, input) => enqueueWhatsappMessage(tx, input),
  getStatusByCorrelation: getWhatsappStatusByCorrelation,
  cancelByCorrelation: cancelWhatsappByCorrelation,
  eraseRecipient: (tx, input) => eraseWhatsappRecipient(tx, input),
  requestInboundMedia: (tx, input) => requestInboundMedia(tx, input),
  getInboundMediaStatus
};
