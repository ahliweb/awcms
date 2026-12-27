/**
 * Announcement/notification targeting + enqueue (Issue #497, epic #492).
 * Reuses `awcms_email_messages` (`sql/020`) exactly as the password
 * reset flow (#496) does — one row per resolved recipient, sharing a
 * `correlation_id` for a bulk send rather than a fan-out shape (the
 * `email_recipients` table proposed in #494 was deliberately not built;
 * this is the first real bulk-send caller that confirms that decision).
 * Provider calls never happen here — enqueue only, dispatcher (#495)
 * sends later, outside any transaction.
 */
import { log } from "../../../lib/logging/logger";
import { activeRoleGrants } from "../../identity-access/application/grant-source";
import {
  maskIdentifierValue,
  normalizeIdentifierValue
} from "../../profile-identity/domain/identifier";
import {
  buildEmailRecipientHashes,
  matchesAnyRecipientForm,
  requireEmailRecipientRing
} from "../domain/email-recipient-hash";
import { buildSyntheticSampleVariables } from "../domain/email-template-preview";
import {
  renderEmailTemplate,
  resolveTemplateLocale
} from "../domain/email-template-render";
import { fetchActiveEmailTemplateByKey } from "./email-template-directory";
import { fetchSuppressedRecipientHashes } from "./suppression-directory";
import type { AnnouncementTarget } from "../domain/announcement-validation";
import { purposeForEmailCategory } from "../domain/email-sender";
import type { EmailPurposeForSuppression } from "../domain/suppression-policy";
import {
  assertSecurityMailPermitted,
  type SecurityMailGrant
} from "./security-mail-grant";
import {
  DEPLOYMENT_SENDER_SNAPSHOT,
  type EmailSenderSnapshot
} from "./email-sender-directory";
import { fetchTenantMailLocale, toMailLocale } from "./tenant-mail-locale";

const MODULE_KEY = "email";

/**
 * Hard cap on how many recipients one announcement resolves to (Issue
 * #153). `target.type: "users"` is already bounded to 500 by
 * `announcement-validation.ts`; `tenant`/`role` were unbounded, so a
 * tenant-wide announcement on a 50k-user tenant resolved 50k rows inside
 * one HTTP request's transaction.
 *
 * This is a safety bound, not a product decision: enqueue stays synchronous
 * and bounded rather than silently degrading into a request timeout that
 * enqueues *nobody*. When the cap bites, the recipients that were resolved
 * are still enqueued, `truncated: true` is returned, and
 * `email.announcement.recipients_truncated` is logged at `warning` so it is
 * visible rather than silent. Sending to a tenant larger than this cap
 * needs the async enqueue job #153 lists as the alternative fix — that is
 * deliberately out of scope here.
 */
export const ANNOUNCEMENT_MAX_RECIPIENTS = 5000;

/**
 * Rows per multi-row INSERT. Postgres binds parameters per statement; with
 * `unnest` the row count does not multiply the parameter count (one array
 * parameter per column), but chunking still keeps each statement's payload
 * and memory bounded. 500 matches the `MAX_EXPLICIT_USER_IDS` order of
 * magnitude already used by the validation layer.
 */
const INSERT_BATCH_SIZE = 500;

export type ResolvedRecipient = {
  tenantUserId: string;
  loginIdentifier: string;
  displayName: string;
};

type TargetRow = {
  tenant_user_id: string;
  login_identifier: string;
  display_name: string;
};

export type BoundedTargets = {
  recipients: ResolvedRecipient[];
  /** `true` when the target query hit `ANNOUNCEMENT_MAX_RECIPIENTS` and more matching users exist than were resolved. */
  truncated: boolean;
};

/**
 * Active tenant_user + active identity only (skips deactivated accounts),
 * and always excludes anyone on `awcms_email_suppression_list`
 * (bounce/complaint/manual/unsubscribe — built in #494, this is its first
 * real consumer).
 *
 * Bounded by `ANNOUNCEMENT_MAX_RECIPIENTS` (Issue #153). The `ORDER BY
 * tu.created_at, tu.id` on the capped queries makes the truncation
 * deterministic (oldest accounts first) instead of leaving it to whatever
 * order the planner happens to produce — the same set is previewed and
 * enqueued, and a re-run of the same announcement does not resolve a
 * different arbitrary slice.
 */
export async function resolveBoundedAnnouncementTargets(
  tx: Bun.SQL,
  tenantId: string,
  target: AnnouncementTarget,
  /**
   * Issue #1161: which suppressions apply depends on the mail (ADR-0151
   * section 4). Announcements are `transactional` unless their category is a
   * security one, which `purposeForEmailCategory` decides.
   */
  purpose: EmailPurposeForSuppression = "transactional"
): Promise<BoundedTargets> {
  let rows: TargetRow[];

  if (target.type === "tenant") {
    rows = (await tx`
      SELECT tu.id AS tenant_user_id, i.login_identifier, p.display_name
      FROM awcms_tenant_users tu
      JOIN awcms_identities i
        ON i.id = tu.identity_id AND i.tenant_id = tu.tenant_id
      JOIN awcms_profiles p
        ON p.id = i.profile_id AND p.tenant_id = tu.tenant_id
      WHERE tu.tenant_id = ${tenantId} AND tu.status = 'active' AND i.status = 'active'
      ORDER BY tu.created_at, tu.id
      LIMIT ${ANNOUNCEMENT_MAX_RECIPIENTS}
    `) as TargetRow[];
  } else if (target.type === "role") {
    // `EXISTS` rather than a JOIN: one subject may hold the same role through
    // more than one grant once grants carry scope (ADR-0078), and a JOIN would
    // then address the same person twice. Membership is a yes/no question here.
    rows = (await tx`
      SELECT tu.id AS tenant_user_id, i.login_identifier, p.display_name
      FROM awcms_tenant_users tu
      JOIN awcms_identities i
        ON i.id = tu.identity_id AND i.tenant_id = tu.tenant_id
      JOIN awcms_profiles p
        ON p.id = i.profile_id AND p.tenant_id = tu.tenant_id
      WHERE tu.tenant_id = ${tenantId}
        AND EXISTS (
          SELECT 1 FROM (${activeRoleGrants(tx, tenantId)}) g
          WHERE g.tenant_user_id = tu.id AND g.role_id = ${target.roleId}
        )
        AND tu.status = 'active' AND i.status = 'active'
      ORDER BY tu.created_at, tu.id
      LIMIT ${ANNOUNCEMENT_MAX_RECIPIENTS}
    `) as TargetRow[];
  } else {
    // `tx.array(...)` — direct `= ANY(${array})` interpolation fails with
    // Bun.SQL (documented gotcha); array bind values must go through
    // `tx.array(values, "type")`.
    rows = (await tx`
      SELECT tu.id AS tenant_user_id, i.login_identifier, p.display_name
      FROM awcms_tenant_users tu
      JOIN awcms_identities i
        ON i.id = tu.identity_id AND i.tenant_id = tu.tenant_id
      JOIN awcms_profiles p
        ON p.id = i.profile_id AND p.tenant_id = tu.tenant_id
      WHERE tu.tenant_id = ${tenantId}
        AND tu.id = ANY(${tx.array(target.userIds, "uuid")})
        AND tu.status = 'active' AND i.status = 'active'
    `) as TargetRow[];
  }

  // `truncated` is decided on the *pre-suppression* row count: the cap is a
  // property of the target query, and suppression filtering happens after it
  // in application code. A resolve that came back exactly at the cap is
  // reported as truncated even in the rare case the tenant has exactly that
  // many active users — over-reporting a bound is safe, under-reporting a
  // silently dropped recipient is not.
  const truncated = rows.length >= ANNOUNCEMENT_MAX_RECIPIENTS;

  if (rows.length === 0) {
    return { recipients: [], truncated };
  }

  // Every form of each address is matched (every ring key and the pre-#1663
  // unkeyed value), so a suppression written before the ring existed still
  // holds. No usable ring throws: nothing is filtered by a hash that cannot be
  // computed, and nothing unkeyed is ever written (ADR-0179 section 4.5).
  const ring = requireEmailRecipientRing();
  // Each row's forms are computed once and reused for both the suppression
  // query and the match, so the database is asked only about the addresses in
  // this bounded batch instead of the tenant's whole suppression list.
  const hashedRows = rows.map((row) => ({
    row,
    hashes: buildEmailRecipientHashes(
      tenantId,
      normalizeIdentifierValue("email", row.login_identifier),
      ring
    )
  }));
  const suppressedHashes = await fetchSuppressedRecipientHashes(
    tx,
    tenantId,
    purpose,
    hashedRows.flatMap((entry) => entry.hashes.all)
  );

  const recipients = hashedRows
    .filter((entry) => !matchesAnyRecipientForm(suppressedHashes, entry.hashes))
    .map(({ row }) => ({
      tenantUserId: row.tenant_user_id,
      loginIdentifier: row.login_identifier,
      displayName: row.display_name
    }));

  return { recipients, truncated };
}

/** Unchanged signature kept for existing callers (and domain modules) that only need the list. */
export async function resolveAnnouncementTargets(
  tx: Bun.SQL,
  tenantId: string,
  target: AnnouncementTarget
): Promise<ResolvedRecipient[]> {
  const resolved = await resolveBoundedAnnouncementTargets(
    tx,
    tenantId,
    target
  );

  return resolved.recipients;
}

export type AnnouncementPreviewResult = {
  /** Capped at `ANNOUNCEMENT_MAX_RECIPIENTS`; read together with `truncated`. */
  matchedCount: number;
  /** `true` when more users matched than the cap — preview is the screen an admin uses to answer "how many will this reach?", so a capped count must say so rather than under-report silently (Issue #153). */
  truncated: boolean;
  sample: {
    subject: string;
    textBody?: string;
    htmlBody?: string;
  };
};

/** Never returns the resolved recipient list/addresses — count only, plus a rendered sample using synthetic data merged with any caller-supplied variables (still allowlist-filtered by `renderEmailTemplate`). */
export async function previewAnnouncement(
  tx: Bun.SQL,
  tenantId: string,
  templateKey: string,
  variables: Record<string, string>,
  target: AnnouncementTarget,
  /** Left out: the tenant's default language, as the mail itself. */
  locale?: string
): Promise<AnnouncementPreviewResult | null> {
  const template = await fetchActiveEmailTemplateByKey(
    tx,
    tenantId,
    templateKey
  );

  if (!template) {
    return null;
  }

  const resolved = await resolveBoundedAnnouncementTargets(
    tx,
    tenantId,
    target,
    purposeForEmailCategory(templateKey)
  );
  const sampleVariables = {
    ...buildSyntheticSampleVariables(templateKey),
    ...variables
  };
  const rendered = renderEmailTemplate(
    template,
    sampleVariables,
    templateKey,
    locale === undefined
      ? await fetchTenantMailLocale(tx, tenantId)
      : toMailLocale(locale)
  );

  return {
    matchedCount: resolved.recipients.length,
    truncated: resolved.truncated,
    sample: rendered
  };
}

export type EnqueueAnnouncementResult = {
  recipientCount: number;
  correlationId: string;
  /** `true` when `ANNOUNCEMENT_MAX_RECIPIENTS` capped the audience — the enqueued recipients were sent, but not every matching user was reached (Issue #153). Additive field; the HTTP layer's response shape is unchanged. */
  truncated: boolean;
};

/**
 * Returns `null` if `templateKey` has no active template — callers must
 * check this before enqueuing (mirrors the dispatcher's own
 * missing-template handling, #495).
 */
export async function enqueueAnnouncement(
  tx: Bun.SQL,
  tenantId: string,
  templateKey: string,
  variables: Record<string, string>,
  target: AnnouncementTarget,
  correlationId: string,
  /**
   * Issue #2315: the language of the title and the body, stored on every row.
   * Left out: the tenant's default language, and the rows carry none. A worker
   * must leave it out, because it may not write that column (`sql/302`).
   */
  locale?: string,
  /**
   * Issue #1160: the sender every row of this announcement is snapshotted with.
   * Default: the deployment sender, today's behaviour. A tenant sender comes
   * ONLY from `resolveEnqueueEmailSender` (the caller's authorised, verified
   * choice), never from request input directly.
   */
  sender: EmailSenderSnapshot = DEPLOYMENT_SENDER_SNAPSHOT,
  /**
   * Issue #1161 audit H-1: a security category (`auth.*`,
   * `system.security_notice`) is enqueued ONLY by an internal security port
   * holding this grant; anything else throws `SecurityMailNotPermittedError`.
   */
  securityMail?: SecurityMailGrant
): Promise<EnqueueAnnouncementResult | null> {
  const purpose = purposeForEmailCategory(templateKey);

  assertSecurityMailPermitted(purpose, securityMail);

  const template = await fetchActiveEmailTemplateByKey(
    tx,
    tenantId,
    templateKey
  );

  if (!template) {
    return null;
  }

  const { recipients, truncated } = await resolveBoundedAnnouncementTargets(
    tx,
    tenantId,
    target,
    purpose
  );
  // The language the template can give, so that a template that gets another
  // language while the mail waits does not change the language of its body.
  const mailLocale = resolveTemplateLocale(
    template,
    locale === undefined
      ? await fetchTenantMailLocale(tx, tenantId)
      : toMailLocale(locale)
  );
  const priority = target.type === "tenant" ? "normal" : "high";

  // Rendering is pure and in-process (`renderEmailTemplate`), so every row is
  // materialized first and the database is touched only by the batched
  // INSERTs below. No provider call happens here at all — enqueue only
  // (ADR-0006); the dispatcher sends later, outside any transaction.
  // Only needed (and only required) when there is someone to hash.
  const ring = recipients.length > 0 ? requireEmailRecipientRing() : null;
  const rows = recipients.map((recipient) => {
    const normalized = normalizeIdentifierValue(
      "email",
      recipient.loginIdentifier
    );
    const recipientVariables = {
      ...variables,
      userName: recipient.displayName
    };
    const rendered = renderEmailTemplate(
      template,
      recipientVariables,
      templateKey,
      mailLocale
    );

    return {
      toAddress: normalized,
      toAddressHash: buildEmailRecipientHashes(tenantId, normalized, ring!)
        .primary,
      toAddressMasked: maskIdentifierValue(normalized),
      subject: rendered.subject,
      variables: JSON.stringify(recipientVariables)
    };
  });

  // Batched (one round trip per `INSERT_BATCH_SIZE` rows, via `unnest`)
  // instead of one INSERT per recipient — Issue #153, same shape as the
  // `awcms_object_sync_queue` batch insert in
  // `src/pages/api/v1/sync/objects/index.ts` (Issue #435's N+1 audit).
  // A tenant-wide announcement to 5000 recipients drops from 5000
  // sequential round trips to 10.
  // Issue #1160. The LEGACY statement is kept byte for byte for the common case
  // (deployment sender, transactional, no scope, no policy version, no language): it names
  // only the ten pre-routing columns, which is all `awcms_worker` may INSERT
  // (`sql/302`, column-scoped) when `hr_workforce` enqueues through the
  // workflow port. Anything else (a tenant sender, a business scope, a policy
  // snapshot, security mail, a language) is an `awcms_app` request path and uses the
  // routed statement that also writes the snapshot and the purpose.
  const preRoutingInsert =
    sender.senderAccountId === null &&
    sender.businessScope === null &&
    sender.policyVersion === null &&
    purpose === "transactional" &&
    locale === undefined;

  for (let offset = 0; offset < rows.length; offset += INSERT_BATCH_SIZE) {
    const chunk = rows.slice(offset, offset + INSERT_BATCH_SIZE);

    if (!preRoutingInsert) {
      await tx`
        INSERT INTO awcms_email_messages
          (tenant_id, correlation_id, category, template_key, to_address,
           to_address_hash, to_address_masked, subject, variables, priority,
           purpose, sender_account_id, sender_selection, sender_policy_version,
           sender_address, sender_name, business_scope_type, business_scope_id,
           locale)
        SELECT ${tenantId}, ${correlationId}, ${templateKey}, ${templateKey},
               t.to_address, t.to_address_hash, t.to_address_masked, t.subject,
               t.variables::jsonb, ${priority},
               ${purpose}, ${sender.senderAccountId}::uuid, ${sender.selection},
               ${sender.policyVersion}::integer, ${sender.senderAddress}::text,
               ${sender.senderName}::text, ${sender.businessScope?.type ?? null}::text,
               ${sender.businessScope?.id ?? null}::uuid,
               ${locale === undefined ? null : mailLocale}::text
        FROM unnest(
          ${tx.array(
            chunk.map((row) => row.toAddress),
            "text"
          )},
          ${tx.array(
            chunk.map((row) => row.toAddressHash),
            "text"
          )},
          ${tx.array(
            chunk.map((row) => row.toAddressMasked),
            "text"
          )},
          ${tx.array(
            chunk.map((row) => row.subject),
            "text"
          )},
          ${tx.array(
            chunk.map((row) => row.variables),
            "text"
          )}
        ) AS t(to_address, to_address_hash, to_address_masked, subject, variables)
      `;
      continue;
    }

    await tx`
      INSERT INTO awcms_email_messages
        (tenant_id, correlation_id, category, template_key, to_address,
         to_address_hash, to_address_masked, subject, variables, priority)
      SELECT ${tenantId}, ${correlationId}, ${templateKey}, ${templateKey},
             t.to_address, t.to_address_hash, t.to_address_masked, t.subject,
             t.variables::jsonb, ${priority}
      FROM unnest(
        ${tx.array(
          chunk.map((row) => row.toAddress),
          "text"
        )},
        ${tx.array(
          chunk.map((row) => row.toAddressHash),
          "text"
        )},
        ${tx.array(
          chunk.map((row) => row.toAddressMasked),
          "text"
        )},
        ${tx.array(
          chunk.map((row) => row.subject),
          "text"
        )},
        ${tx.array(
          chunk.map((row) => row.variables),
          "text"
        )}
      ) AS t(to_address, to_address_hash, to_address_masked, subject, variables)
    `;
  }

  if (truncated) {
    log("warning", "email.announcement.recipients_truncated", {
      correlationId,
      tenantId,
      moduleKey: MODULE_KEY,
      category: templateKey,
      count: recipients.length,
      limit: ANNOUNCEMENT_MAX_RECIPIENTS
    });
  }

  log("info", "email.message.queued", {
    correlationId,
    tenantId,
    moduleKey: MODULE_KEY,
    category: templateKey,
    count: recipients.length,
    // Issue #1160 (AsyncAPI `email.message.queued`, additive): the sender key,
    // never its address or credential. `null` is the deployment sender.
    senderAccountId: sender.senderAccountId
  });

  return { recipientCount: recipients.length, correlationId, truncated };
}
