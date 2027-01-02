/**
 * Enqueue one auth email to a RAW ADDRESS — the recipient shape
 * `enqueueAnnouncement` cannot express (Gelombang 4 of Issue #423, ADR-0082).
 *
 * ## Why this exists at all
 *
 * Every existing delivery path resolves recipients through
 * `awcms_tenant_users → awcms_identities → awcms_profiles`, requiring both rows
 * to be `active`. That is correct for every email this system sent until now,
 * because all of them were addressed to an ACCOUNT.
 *
 * An invitation is not. The whole point of the message is that its recipient
 * has no membership row yet — the row only comes into existence if they accept.
 * `AuthNotificationPort.enqueueAuthNotification` takes a
 * `recipientTenantUserId` and therefore cannot address them, so this is a
 * second operation rather than a widening of the first: making that field
 * nullable would leave every existing caller one typo away from enqueueing an
 * unaddressed row.
 *
 * ## Enqueue only, and the same suppression rule
 *
 * No provider call happens here (ADR-0006) — the dispatcher sends later,
 * outside any transaction, exactly as it does for announcements. The
 * suppression list is honoured, because an address that asked to stop hearing
 * from this tenant did not make an exception for invitations.
 *
 * ## The deliberate asymmetry between the address and its hash
 *
 * `to_address_hash` and `to_address_masked` are computed from the NORMALIZED
 * (lowercased) address, because that is what `fetchSuppressedRecipientHashes`
 * matches on and a suppression that missed `Foo@x.com` while catching
 * `foo@x.com` would be no suppression at all.
 *
 * The hash is KEYED (Issue #1663, ADR-0179): the row carries the active key's
 * form, and the suppression check matches EVERY form of the address (each ring
 * key and the pre-#1663 unkeyed value), so a suppression written before the
 * ring existed, or under an older key, still holds back this mail. With no
 * usable ring this throws {@link EmailRecipientRingUnavailableError}; it never
 * falls back to an unkeyed hash. Callers that must not reveal anything to the
 * requester (the public newsletter form, the auth ports) catch it, log it and
 * answer as if nothing was queued.
 *
 * `to_address` is stored normalized too, matching what `enqueueAnnouncement`
 * writes for every other message — this column is what the SMTP envelope uses,
 * and mail domains are case-insensitive.
 *
 * What is NOT normalized is `awcms_invitations.login_identifier`, and the split
 * is the point: that column has to match `awcms_identities.login_identifier`
 * byte for byte, because every lookup on the auth path is exact equality. See
 * `identity-access/domain/invitation-policy.ts`.
 */
import {
  maskIdentifierValue,
  normalizeIdentifierValue
} from "../../profile-identity/domain/identifier";
import {
  buildEmailRecipientHashes,
  matchesAnyRecipientForm,
  requireEmailRecipientRing
} from "../domain/email-recipient-hash";
import { purposeForEmailCategory } from "../domain/email-sender";
import {
  renderEmailTemplate,
  resolveTemplateLocale
} from "../domain/email-template-render";
import { fetchActiveEmailTemplateByKey } from "./email-template-directory";
import { fetchSuppressedRecipientHashes } from "./suppression-directory";
import {
  assertSecurityMailPermitted,
  type SecurityMailGrant
} from "./security-mail-grant";
import { fetchTenantMailLocale, toMailLocale } from "./tenant-mail-locale";

/**
 * `enqueued: false` when the tenant has no ACTIVE template for the key, or the
 * address is suppressed. `messageId` names the queue row.
 */
export type EnqueueDirectAddressResult =
  { enqueued: true; messageId: string } | { enqueued: false };

export async function enqueueDirectAddressEmail(
  tx: Bun.SQL,
  tenantId: string,
  templateKey: string,
  toAddress: string,
  variables: Record<string, string>,
  correlationId: string,
  /** Issue #2315: the language of the title and the body. Left out: the tenant's default language. */
  locale?: string,
  /** Issue #1161 audit H-1: required for a security category (see `security-mail-grant.ts`). */
  securityMail?: SecurityMailGrant
): Promise<EnqueueDirectAddressResult> {
  assertSecurityMailPermitted(
    purposeForEmailCategory(templateKey),
    securityMail
  );

  const template = await fetchActiveEmailTemplateByKey(
    tx,
    tenantId,
    templateKey
  );

  if (!template) {
    return { enqueued: false };
  }

  const normalized = normalizeIdentifierValue("email", toAddress);
  const hashes = buildEmailRecipientHashes(
    tenantId,
    normalized,
    requireEmailRecipientRing()
  );

  // Issue #1161: an invitation or security notice is `security` mail, which a
  // marketing opt-out or an unauthenticated provider report does not hold back.
  const suppressedHashes = await fetchSuppressedRecipientHashes(
    tx,
    tenantId,
    purposeForEmailCategory(templateKey),
    hashes.all
  );
  if (matchesAnyRecipientForm(suppressedHashes, hashes)) {
    return { enqueued: false };
  }

  // The language the template can give, so that a template that gets another
  // language while the mail waits does not change the language of its body.
  const mailLocale = resolveTemplateLocale(
    template,
    locale === undefined
      ? await fetchTenantMailLocale(tx, tenantId)
      : toMailLocale(locale)
  );
  const rendered = renderEmailTemplate(
    template,
    variables,
    templateKey,
    mailLocale
  );

  // Issue #1160: the purpose is recorded (an invitation is `security`), and the
  // sender is always the deployment sender (ADR-0151 Q7) — this path takes no
  // sender at all, and the database refuses a tenant sender on security mail.
  const [message] = (await tx`
    INSERT INTO awcms_email_messages
      (tenant_id, correlation_id, category, template_key, to_address,
       to_address_hash, to_address_masked, subject, variables, priority,
       purpose, locale)
    VALUES
      (${tenantId}, ${correlationId}, ${templateKey}, ${templateKey},
       ${normalized}, ${hashes.primary}, ${maskIdentifierValue(normalized)},
       ${rendered.subject}, ${variables}::jsonb, 'high',
       ${purposeForEmailCategory(templateKey)}, ${mailLocale})
    RETURNING id
  `) as { id: string }[];

  return { enqueued: true, messageId: message!.id };
}

/**
 * Cancels the mails of one template to one address that still wait, and returns
 * how many. For a caller that withdraws the reason of the mail. It compares the
 * address and not its hash, so it also works without a key ring. A mail that is
 * being sent, or was sent, stays as it is.
 */
export async function cancelQueuedDirectAddressEmail(
  tx: Bun.SQL,
  tenantId: string,
  templateKey: string,
  toAddress: string
): Promise<number> {
  const rows = (await tx`
    UPDATE awcms_email_messages
    SET status = 'cancelled', next_attempt_at = null
    WHERE tenant_id = ${tenantId}
      AND template_key = ${templateKey}
      AND to_address = ${normalizeIdentifierValue("email", toAddress)}
      AND status IN ('queued', 'retry_wait')
    RETURNING id
  `) as { id: string }[];

  return rows.length;
}

/**
 * Cancels one mail by its queue row, when it still waits. `false`: it is being
 * sent, was sent, or the row is gone. The template is part of the match, so a
 * caller cannot cancel a mail of another kind. Needs no address and no key.
 */
export async function cancelQueuedDirectAddressEmailById(
  tx: Bun.SQL,
  tenantId: string,
  templateKey: string,
  messageId: string
): Promise<boolean> {
  const rows = (await tx`
    UPDATE awcms_email_messages
    SET status = 'cancelled', next_attempt_at = null
    WHERE tenant_id = ${tenantId}
      AND id = ${messageId}
      AND template_key = ${templateKey}
      AND status IN ('queued', 'retry_wait')
    RETURNING id
  `) as { id: string }[];

  return rows.length > 0;
}
