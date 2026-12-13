/**
 * The "send a test email" workflow of `email` (Issue #1521, follow-up of #1162).
 * Everything here runs inside the caller's tenant transaction on `tx`, one
 * statement at a time, and never calls a provider: the message is an ordinary
 * outbox row (`awcms_email_messages`) that `email:dispatch` sends later, outside
 * every transaction, through the same suppression re-check and sender-health
 * freshness gate as any other message (ADR-0006, ADR-0151 sections 4 and 6).
 *
 * ## Who may receive a test
 *
 * Exactly two kinds of address, and nothing else:
 *
 * - the caller's OWN login address (their active identity's `login_identifier`,
 *   when it is an email address), or
 * - an address on the tenant's test-recipient allowlist
 *   (`awcms_email_test_recipients`, `sql/468`), looked up by its KEYED hash
 *   (Issue #1663, ADR-0179) and, while legacy rows exist, by the unkeyed one.
 *
 * Whichever way it fails, the answer is one: `allowed: false`. The route cannot
 * tell the caller whether the address is somebody else's, unknown or merely not
 * listed, so the endpoint is not a way to probe the allowlist or the user list.
 *
 * ## What is never stored or logged
 *
 * The allowlist keeps a hash and a masked form. The queue row necessarily
 * carries the address (the dispatcher needs it, and every message does); the
 * audit row, the logs, the idempotency record and the response carry the masked
 * form and ids only.
 */
import {
  maskIdentifierValue,
  normalizeIdentifierValue
} from "../../profile-identity/domain/identifier";
import {
  emailRecipientHashListParam,
  emailRecipientHashesFor,
  matchesAnyRecipientForm,
  type EmailRecipientHashes
} from "../domain/email-recipient-hash";
import {
  EMAIL_TEST_SEND_CATEGORY,
  EMAIL_TEST_SEND_LIMIT_PER_SENDER_PER_HOUR,
  EMAIL_TEST_SEND_LIMIT_PER_TENANT_PER_HOUR,
  EMAIL_TEST_SEND_TEMPLATE,
  EMAIL_TEST_SEND_WINDOW_SECONDS
} from "../domain/email-test-send";
import { resolveLocaleVariant } from "../domain/email-template-render";
import type { EmailSenderSnapshot } from "./email-sender-directory";
import {
  lockEmailTestRecipients,
  upgradeTestRecipientHash
} from "./email-test-recipients-directory";
import { fetchSuppressedRecipientHashes } from "./suppression-directory";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type EmailTestRecipientSource = "own_login" | "allowlist";

export type EmailTestRecipient = {
  /** Trimmed and lower-cased: what the queue row and the suppression list use. */
  normalized: string;
  /**
   * Every form of the address's recipient hash (ADR-0179): `primary` is what the
   * queue row's `to_address_hash` carries, and the whole list is what the
   * suppression check at enqueue matches.
   */
  hashes: EmailRecipientHashes;
  masked: string;
  source: EmailTestRecipientSource;
};

export type EmailTestRecipientDecision =
  { allowed: true; recipient: EmailTestRecipient } | { allowed: false };

/**
 * The address is allowed when it is the caller's own login address or is on the
 * tenant's allowlist; otherwise `{ allowed: false }`, with no reason. With no
 * usable hash ring the allowlist cannot be consulted and answers the same
 * `{ allowed: false }` (fail closed, and still no oracle); a person's own login
 * address needs no hash and is unaffected.
 *
 * A matching row that is not on the active key (the unkeyed hash, or an older
 * ring key's) is rewritten under the active key here, in the caller's
 * transaction (upgrade on touch).
 */
export async function decideEmailTestRecipient(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  rawRecipient: string
): Promise<EmailTestRecipientDecision> {
  const normalized = normalizeIdentifierValue("email", rawRecipient);
  const hashes = emailRecipientHashesFor(tenantId, normalized);

  // Fail closed and uniformly: no ring, no test send, for anyone (the queue row
  // needs the keyed hash).
  if (hashes === null) return { allowed: false };

  const masked = maskIdentifierValue(normalized, "email");
  const own = (await tx`
    SELECT i.login_identifier
    FROM awcms_tenant_users tu
    JOIN awcms_identities i
      ON i.id = tu.identity_id AND i.tenant_id = tu.tenant_id
    WHERE tu.tenant_id = ${tenantId} AND tu.id = ${actorTenantUserId}
      AND tu.status = 'active' AND i.status = 'active'
  `) as { login_identifier: string }[];
  const ownLogin = own[0]
    ? normalizeIdentifierValue("email", own[0].login_identifier)
    : null;

  if (
    ownLogin !== null &&
    EMAIL_PATTERN.test(ownLogin) &&
    ownLogin === normalized
  ) {
    return {
      allowed: true,
      recipient: { normalized, hashes, masked, source: "own_login" }
    };
  }

  // Before the lookup, not only inside the upgrade: a remove that commits
  // between the SELECT and the upgrade would otherwise admit an address that was
  // taken off the list a moment ago. Held to the end of the transaction, and
  // taken before the send-rate lock, never after it.
  await lockEmailTestRecipients(tx, tenantId);

  const listed = (await tx`
    SELECT id, recipient_hash
    FROM awcms_email_test_recipients
    WHERE tenant_id = ${tenantId}
      AND recipient_hash = ANY(string_to_array(${emailRecipientHashListParam(hashes)}, ','))
    LIMIT 1
  `) as { id: string; recipient_hash: string }[];

  if (listed[0]) {
    await upgradeTestRecipientHash(
      tx,
      tenantId,
      listed[0].id,
      listed[0].recipient_hash,
      hashes
    );
  }

  return listed.length > 0
    ? {
        allowed: true,
        recipient: { normalized, hashes, masked, source: "allowlist" }
      }
    : { allowed: false };
}

export type EmailTestSendRateDecision =
  { allowed: true } | { allowed: false; scope: "tenant" | "sender" };

/**
 * The rate limit, counted from the queue itself over the last hour (so it cannot
 * drift from what was enqueued, and a cancelled message still counts). The
 * per-tenant advisory lock is held to the end of the transaction, which also
 * covers the INSERT that follows: two parallel requests cannot both read "one
 * left" and both enqueue. A replay of an idempotent request never reaches here.
 */
export async function checkEmailTestSendRate(
  tx: Bun.SQL,
  tenantId: string,
  senderAccountId: string
): Promise<EmailTestSendRateDecision> {
  await tx`
    SELECT pg_advisory_xact_lock(hashtextextended(${`email_test_send:${tenantId}`}, 0))
  `;

  const rows = (await tx`
    SELECT count(*)::int AS tenant_count,
           (count(*) FILTER (WHERE sender_account_id = ${senderAccountId}::uuid))::int
             AS sender_count
    FROM awcms_email_messages
    WHERE tenant_id = ${tenantId}
      AND category = ${EMAIL_TEST_SEND_CATEGORY}
      AND created_at > now() - make_interval(secs => ${EMAIL_TEST_SEND_WINDOW_SECONDS})
  `) as { tenant_count: number; sender_count: number }[];
  const counts = rows[0] ?? { tenant_count: 0, sender_count: 0 };

  if (counts.tenant_count >= EMAIL_TEST_SEND_LIMIT_PER_TENANT_PER_HOUR) {
    return { allowed: false, scope: "tenant" };
  }

  if (counts.sender_count >= EMAIL_TEST_SEND_LIMIT_PER_SENDER_PER_HOUR) {
    return { allowed: false, scope: "sender" };
  }

  return { allowed: true };
}

/**
 * Enqueues the one fixed test message as the given (already authorised,
 * verified) sender. The sender comes from `resolveEmailSender`, never from the
 * request; the database's own guard (`sql/346`) refuses a sender that is not a
 * connected Mailketing identity of this tenant, or one used outside its scope.
 */
export async function enqueueEmailTestSend(
  tx: Bun.SQL,
  input: {
    tenantId: string;
    actorTenantUserId: string;
    correlationId: string;
    recipient: EmailTestRecipient;
    sender: EmailSenderSnapshot;
  }
): Promise<{ messageId: string; status: "queued" | "suppressed" }> {
  const { tenantId, recipient, sender } = input;
  // The subject line is stored on the row (the dispatcher prefers it), in the
  // tenant's default locale like the body the dispatcher renders for it.
  // `awcms_tenants` has no RLS; a missing row falls back to English.
  const localeRows = (await tx`
    SELECT default_locale FROM awcms_tenants WHERE id = ${tenantId}
  `) as { default_locale: string }[];
  const subject =
    resolveLocaleVariant(
      EMAIL_TEST_SEND_TEMPLATE.subjectTemplate,
      localeRows[0]?.default_locale ?? "en"
    ) ?? "Test email";
  // The queue row carries the KEYED hash, so the dispatcher's equality re-check
  // cannot see a suppression that is still on the legacy or an older key's form.
  // The check is therefore made here, over every form (the same rule as every
  // other enqueue, ADR-0179 section 4.3), and a blocked test is recorded as
  // `suppressed` rather than queued: the answer the dispatcher would have given.
  const suppressed = matchesAnyRecipientForm(
    await fetchSuppressedRecipientHashes(
      tx,
      tenantId,
      "transactional",
      recipient.hashes.all
    ),
    recipient.hashes
  );
  const rows = (await tx`
    INSERT INTO awcms_email_messages
      (tenant_id, correlation_id, category, template_key, to_address,
       to_address_hash, to_address_masked, subject, variables, priority,
       purpose, sender_account_id, sender_selection, sender_policy_version,
       sender_address, sender_name, business_scope_type, business_scope_id,
       created_by, status, last_error)
    VALUES
      (${tenantId}, ${input.correlationId}, ${EMAIL_TEST_SEND_CATEGORY},
       ${EMAIL_TEST_SEND_CATEGORY}, ${recipient.normalized},
       ${recipient.hashes.primary},
       ${recipient.masked}, ${subject}, '{}'::jsonb, 'normal', 'transactional',
       ${sender.senderAccountId}::uuid, 'explicit', NULL,
       ${sender.senderAddress}::text, ${sender.senderName}::text,
       ${sender.businessScope?.type ?? null}::text,
       ${sender.businessScope?.id ?? null}::uuid,
       ${input.actorTenantUserId}::uuid,
       ${suppressed ? "suppressed" : "queued"},
       ${suppressed ? "Recipient is on the suppression list." : null})
    RETURNING id
  `) as { id: string }[];

  return {
    messageId: rows[0]!.id,
    // What the row IS (audit L-3 of #1828), so the route never reports `queued`
    // for a message the suppression guard already held back.
    status: suppressed ? "suppressed" : "queued"
  };
}
