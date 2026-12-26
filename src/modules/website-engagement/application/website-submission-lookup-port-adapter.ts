/**
 * `WebsiteSubmissionLookupPort` (Issue #2340, ADR-0155 addendum of 26 December
 * 2026): the ids of the submissions that carry one of a contact's values.
 *
 * It compares keyed hashes and decrypts nothing: neither the ciphertext nor a
 * masked column is in a statement here. Only `awcms_app` may read a hash, so a
 * job cannot use it; with the key ring it would be a machine for testing numbers.
 *
 * A hash written under a key that this deployment no longer has cannot be
 * compared with anything. Such a row makes the answer `found_incomplete`, never a
 * plain "found nothing".
 */
import type { ModuleDescriptor } from "../../_shared/module-contract";
import {
  SUBMISSION_LOOKUP_MAX_RESULTS,
  SUBMISSION_LOOKUP_MAX_VALUES,
  type WebsiteSubmissionLookupPort
} from "../../_shared/ports/website-submission-port";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  normalizeSubmissionEmail,
  normalizeSubmissionPhone,
  type NormalizedContactValue
} from "../domain/contact-normalization";
import {
  lookupHashCandidates,
  resolveWebsiteEngagementRings
} from "../domain/engagement-config";
import {
  SUBMISSION_EMAIL_HASH_PURPOSE,
  SUBMISSION_PHONE_HASH_PURPOSE,
  WEBSITE_ENGAGEMENT_MODULE_KEY
} from "../domain/website-engagement-constants";
import { isDeclaredCaller, requireTenantScope } from "./submission-port-caller";

/** The distinct normalized values, or `null` when one of them could not have been stored. */
function normalizeAll(
  values: readonly string[],
  normalize: (raw: string) => NormalizedContactValue
): string[] | null {
  const normalized = new Set<string>();

  for (const raw of values) {
    const result = typeof raw === "string" ? normalize(raw) : null;

    if (!result?.valid) return null;

    normalized.add(result.value);
  }

  return [...normalized];
}

export function createWebsiteSubmissionLookupPort(deps: {
  modules: readonly ModuleDescriptor[];
}): WebsiteSubmissionLookupPort {
  return {
    async findIdsByContact(tx, input) {
      const { requestingModule } = input;
      const tenantId = await requireTenantScope(tx, input.tenantId);

      if (!isDeclaredCaller(deps.modules, requestingModule)) {
        return { outcome: "refused", reason: "CALLER_NOT_DECLARED" };
      }

      const given = (input.emails?.length ?? 0) + (input.phones?.length ?? 0);

      if (given === 0 || given > SUBMISSION_LOOKUP_MAX_VALUES) {
        return { outcome: "invalid_contact" };
      }

      const emails = normalizeAll(input.emails ?? [], normalizeSubmissionEmail);
      const phones = normalizeAll(input.phones ?? [], normalizeSubmissionPhone);

      if (!emails || !phones) return { outcome: "invalid_contact" };

      const resolved = resolveWebsiteEngagementRings();

      if (!resolved.ok) return { outcome: "misconfigured" };

      const { rings } = resolved;
      const hashes = (values: string[], purpose: string) =>
        tx.array(
          values.flatMap((value) =>
            lookupHashCandidates(value, { purpose, tenantId }, rings)
          ),
          "text"
        );
      const emailHashes = hashes(emails, SUBMISSION_EMAIL_HASH_PURPOSE);
      const phoneHashes = hashes(phones, SUBMISSION_PHONE_HASH_PURPOSE);

      // UNION, not OR: each branch has its own partial index (sql/325).
      const rows = (await tx`
        SELECT id FROM (
          SELECT id, received_at FROM awcms_engagement_submissions
          WHERE tenant_id = ${tenantId} AND email_hash = ANY(${emailHashes})
          UNION
          SELECT id, received_at FROM awcms_engagement_submissions
          WHERE tenant_id = ${tenantId} AND phone_hash = ANY(${phoneHashes})
        ) AS matched
        ORDER BY received_at, id
        LIMIT ${SUBMISSION_LOOKUP_MAX_RESULTS + 1}
      `) as { id: string }[];

      const keyIds = tx.array(
        [...rings.hash.keys, ...rings.legacyHash].map((key) => key.id),
        "text"
      );
      const [unknown] = (await tx`
        SELECT EXISTS (
          SELECT 1 FROM awcms_engagement_submissions
          WHERE tenant_id = ${tenantId}
            AND ((${emails.length > 0}::boolean AND email_hash IS NOT NULL
                  AND split_part(email_hash, ':', 1) <> ALL(${keyIds}))
              OR (${phones.length > 0}::boolean AND phone_hash IS NOT NULL
                  AND split_part(phone_hash, ':', 1) <> ALL(${keyIds})))
        ) AS present
      `) as { present: boolean }[];

      const unsearchable = unknown!.present;
      const truncated = rows.length > SUBMISSION_LOOKUP_MAX_RESULTS;
      const submissionIds = rows
        .slice(0, SUBMISSION_LOOKUP_MAX_RESULTS)
        .map((row) => row.id);

      await recordAuditEvent(tx, {
        tenantId,
        actorTenantUserId: input.actorTenantUserId ?? undefined,
        moduleKey: WEBSITE_ENGAGEMENT_MODULE_KEY,
        action: "website_engagement.submission.contact_lookup",
        resourceType: "website_engagement_submission",
        severity: "warning",
        message: "Website submissions searched by contact.",
        attributes: {
          requestingModule,
          valuesSearched: emails.length + phones.length,
          matches: submissionIds.length,
          truncated,
          unsearchable
        },
        correlationId: input.correlationId ?? undefined
      });

      return truncated || unsearchable
        ? {
            outcome: "found_incomplete",
            submissionIds,
            truncated,
            unsearchable
          }
        : { outcome: "found", submissionIds };
    }
  };
}
