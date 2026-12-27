/**
 * Persistence of `contact_link_evidence` (Issue #1500; `sql/464`).
 *
 * The ONE write path by which a platform contact is linked to a CRM person
 * (ADR-0148 section 6, I7). It refuses a method outside the closed list before
 * the database does, binds the evidence to a lead and a channel account of the
 * SAME tenant, and answers a missing lead, a deleted or anonymised lead, and a
 * channel account the tenant does not own with ONE outcome (`not_found`), so the
 * answer is no oracle for what exists.
 *
 * Nothing is deleted. A link is revoked in place; erasure of the person nulls
 * the contact reference (`severContactLinksOfLead`, called by the anonymising
 * erasure inside its transaction).
 */
import { utcMicrosecondTextSql } from "../../_shared/keyset-pagination";
import { removeProfileLinksCitingEvidence } from "./profile-link-directory";
import {
  CONTACT_LINK_METHODS,
  maskContactRef,
  type ContactLinkCursor,
  type ContactLinkMethod,
  type ContactLinkRevokeReason,
  type ListContactLinksQuery,
  type RecordContactLinkInput
} from "../domain/contact-link-evidence";

type Sql = Bun.SQL;

type EvidenceRow = {
  id: string;
  lead_id: string;
  channel_account_id: string;
  contact_ref: string | null;
  method: string;
  provenance_ref: string;
  occurred_at: Date;
  recorded_at: Date;
  recorded_by: string;
  revoked_at: Date | null;
  revoked_by: string | null;
  revoke_reason: string | null;
  erased_at: Date | null;
  recorded_at_cursor?: string;
};

export type ContactLinkView = {
  id: string;
  leadId: string;
  channelAccountId: string;
  /** MASKED (first 4 + ellipsis + last 4; fully masked up to 8 characters); null once erased. */
  contactRef: string | null;
  method: ContactLinkMethod;
  provenanceRef: string;
  occurredAt: string;
  recordedAt: string;
  recordedBy: string;
  revokedAt: string | null;
  revokedBy: string | null;
  revokeReason: ContactLinkRevokeReason | null;
  erasedAt: string | null;
};

function toView(row: EvidenceRow): ContactLinkView {
  return {
    id: row.id,
    leadId: row.lead_id,
    channelAccountId: row.channel_account_id,
    contactRef: maskContactRef(row.contact_ref),
    method: row.method as ContactLinkMethod,
    provenanceRef: row.provenance_ref,
    occurredAt: row.occurred_at.toISOString(),
    recordedAt: row.recorded_at.toISOString(),
    recordedBy: row.recorded_by,
    revokedAt: row.revoked_at?.toISOString() ?? null,
    revokedBy: row.revoked_by,
    revokeReason: row.revoke_reason as ContactLinkRevokeReason | null,
    erasedAt: row.erased_at?.toISOString() ?? null
  };
}

export type RecordResult =
  | { outcome: "recorded"; id: string; method: ContactLinkMethod }
  | { outcome: "duplicate"; id: string; method: ContactLinkMethod }
  | { outcome: "not_found" }
  | { outcome: "lead_merged" }
  | { outcome: "method_not_applicable" }
  | { outcome: "contact_linked_elsewhere" };

/**
 * Records that `contactRef` (on `channelAccountId`) was linked to `leadId`.
 * Idempotent on the LIVE link: the same contact already linked to the same lead
 * answers the existing row (`duplicate`) and writes nothing; the same contact
 * live on ANOTHER lead is `contact_linked_elsewhere` (re-pointing is a revoke,
 * then a new link, which keeps both facts).
 */
export async function recordContactLink(
  tx: Sql,
  tenantId: string,
  actor: string,
  input: RecordContactLinkInput
): Promise<RecordResult> {
  // Defence in depth: the validator already refused, and so does the CHECK.
  if (!CONTACT_LINK_METHODS.includes(input.method)) {
    return { outcome: "not_found" };
  }

  // FOR SHARE: the anonymising erasure takes FOR UPDATE on the same row first,
  // so a link is never recorded against a person being erased.
  const lead = (await tx`
    SELECT status, deleted_at FROM awcms_crm_leads
    WHERE tenant_id = ${tenantId} AND id = ${input.leadId}
    FOR SHARE
  `) as { status: string; deleted_at: Date | null }[];
  const row = lead[0];

  if (!row || row.deleted_at !== null || row.status === "anonymized") {
    return { outcome: "not_found" };
  }

  const account = (await tx`
    SELECT 1 AS present FROM awcms_channel_accounts
    WHERE tenant_id = ${tenantId} AND id = ${input.channelAccountId}
      AND deleted_at IS NULL
  `) as { present: number }[];

  if (!account[0]) return { outcome: "not_found" };

  if (row.status === "merged") return { outcome: "lead_merged" };

  // The origin is read from the FIRST source touch, which is append-only.
  // `created_by` would not do: the machine intake fills it as well (#2331).
  if (input.method === "lead_created_from_conversation") {
    const origin = (await tx`
      SELECT 1 AS present FROM awcms_crm_lead_source_touches
      WHERE tenant_id = ${tenantId} AND lead_id = ${input.leadId}
        AND touch_number = 1 AND source_kind = 'manual'
        AND channel_account_id = ${input.channelAccountId}
    `) as { present: number }[];

    if (!origin[0]) return { outcome: "method_not_applicable" };
  }

  const inserted = (await tx`
    INSERT INTO awcms_contact_link_evidence
      (tenant_id, lead_id, channel_account_id, contact_ref, method,
       provenance_ref, occurred_at, recorded_by)
    VALUES
      (${tenantId}, ${input.leadId}, ${input.channelAccountId},
       ${input.contactRef}, ${input.method}, ${input.provenanceRef},
       ${input.occurredAt}::timestamptz, ${actor})
    ON CONFLICT (tenant_id, channel_account_id, contact_ref)
      WHERE revoked_at IS NULL
    DO NOTHING
    RETURNING id
  `) as { id: string }[];

  if (inserted[0]) {
    return { outcome: "recorded", id: inserted[0].id, method: input.method };
  }

  const live = (await tx`
    SELECT id, lead_id, method FROM awcms_contact_link_evidence
    WHERE tenant_id = ${tenantId}
      AND channel_account_id = ${input.channelAccountId}
      AND contact_ref = ${input.contactRef}
      AND revoked_at IS NULL
  `) as { id: string; lead_id: string; method: string }[];
  const existing = live[0];

  if (existing && existing.lead_id === input.leadId) {
    return {
      outcome: "duplicate",
      id: existing.id,
      method: existing.method as ContactLinkMethod
    };
  }

  return { outcome: "contact_linked_elsewhere" };
}

export type RevokeResult =
  | { outcome: "revoked"; leadId: string }
  | { outcome: "already_revoked" }
  | { outcome: "not_found" };

/** Revokes in place. The evidence row is kept; a second revoke is `already_revoked`. */
export async function revokeContactLink(
  tx: Sql,
  tenantId: string,
  actor: string,
  id: string,
  reason: ContactLinkRevokeReason,
  correlationId?: string
): Promise<RevokeResult> {
  // A profile link rests on its evidence (#1678): it ends first, with its audit
  // row (a no-op when the evidence is already revoked, its link long gone).
  await removeProfileLinksCitingEvidence(
    tx,
    tenantId,
    actor,
    [id],
    "evidence_revoked",
    correlationId
  );

  const updated = (await tx`
    UPDATE awcms_contact_link_evidence
    SET revoked_at = now(), revoked_by = ${actor}, revoke_reason = ${reason}
    WHERE tenant_id = ${tenantId} AND id = ${id} AND revoked_at IS NULL
    RETURNING lead_id
  `) as { lead_id: string }[];

  if (updated[0]) return { outcome: "revoked", leadId: updated[0].lead_id };

  const existing = (await tx`
    SELECT 1 AS present FROM awcms_contact_link_evidence
    WHERE tenant_id = ${tenantId} AND id = ${id}
  `) as { present: number }[];

  return existing[0]
    ? { outcome: "already_revoked" }
    : { outcome: "not_found" };
}

/** The lead a link belongs to, or `null` when there is no such link in this tenant (the scope check of the id-addressed routes). */
export async function fetchContactLinkLeadId(
  tx: Sql,
  tenantId: string,
  id: string
): Promise<string | null> {
  const rows = (await tx`
    SELECT lead_id FROM awcms_contact_link_evidence
    WHERE tenant_id = ${tenantId} AND id = ${id}
  `) as { lead_id: string }[];

  return rows[0]?.lead_id ?? null;
}

export async function fetchContactLink(
  tx: Sql,
  tenantId: string,
  id: string
): Promise<ContactLinkView | null> {
  const rows = (await tx`
    SELECT id, lead_id, channel_account_id, contact_ref, method, provenance_ref,
           occurred_at, recorded_at, recorded_by, revoked_at, revoked_by,
           revoke_reason, erased_at
    FROM awcms_contact_link_evidence
    WHERE tenant_id = ${tenantId} AND id = ${id}
  `) as EvidenceRow[];

  return rows[0] ? toView(rows[0]) : null;
}

/** Keyset page, newest first. Bounded by `limit` (at most 100). */
export async function listContactLinks(
  tx: Sql,
  tenantId: string,
  filter: ListContactLinksQuery,
  /**
   * The pipelines a scope-CONFINED caller may see (ADR-0181 section 5): the
   * link's lead must be one of a covered pipeline, decided in the page query
   * itself so the cursor and the page stay over the same set. `null` = no
   * restriction (a tenant-wide caller); `[]` = nothing covered, no query runs.
   */
  pipelineIds: readonly string[] | null = null
): Promise<{ items: ContactLinkView[]; nextCursor: ContactLinkCursor | null }> {
  if (pipelineIds !== null && pipelineIds.length === 0) {
    return { items: [], nextCursor: null };
  }

  const leadPredicate =
    pipelineIds === null
      ? tx`TRUE`
      : tx`lead_id IN (
          SELECT l.id FROM awcms_crm_leads l
          WHERE l.tenant_id = ${tenantId}
            AND l.pipeline_id = ANY(${tx.array([...pipelineIds], "uuid")})
        )`;
  const rows = (await tx`
    SELECT id, lead_id, channel_account_id, contact_ref, method, provenance_ref,
           occurred_at, recorded_at, recorded_by, revoked_at, revoked_by,
           revoke_reason, erased_at,
           ${tx.unsafe(utcMicrosecondTextSql("recorded_at"))} AS recorded_at_cursor
    FROM awcms_contact_link_evidence
    WHERE tenant_id = ${tenantId}
      AND ${leadPredicate}
      AND (${filter.leadId}::uuid IS NULL OR lead_id = ${filter.leadId}::uuid)
      AND (${filter.status}::text = 'all'
           OR (${filter.status}::text = 'live' AND revoked_at IS NULL)
           OR (${filter.status}::text = 'revoked' AND revoked_at IS NOT NULL))
      AND (${filter.cursor?.createdAt ?? null}::timestamptz IS NULL
           OR (recorded_at, id) < (${filter.cursor?.createdAt ?? null}::timestamptz,
                                   ${filter.cursor?.id ?? null}::uuid))
    ORDER BY recorded_at DESC, id DESC
    LIMIT ${filter.limit + 1}
  `) as EvidenceRow[];
  const page = rows.slice(0, filter.limit);
  const last = page[page.length - 1];

  return {
    items: page.map(toView),
    nextCursor:
      rows.length > filter.limit && last
        ? { createdAt: last.recorded_at_cursor!, id: last.id }
        : null
  };
}

/**
 * The anonymising erasure of a lead (ADR-0153 section 7): every link of the
 * person is revoked (`lead_anonymized`) and its contact reference erased, in the
 * ERASURE's transaction. The rows stay as evidence that a link existed and by
 * which method; they no longer name the contact. Returns the number of rows
 * whose reference was erased.
 */
export async function severContactLinksOfLead(
  tx: Sql,
  tenantId: string,
  actor: string,
  leadId: string
): Promise<number> {
  // A profile link rests on its evidence (#1678): it ends first, with its audit
  // row, while the evidence is still there to name.
  const live = (await tx`
    SELECT id FROM awcms_contact_link_evidence
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
      AND erased_at IS NULL
  `) as { id: string }[];

  await removeProfileLinksCitingEvidence(
    tx,
    tenantId,
    actor,
    live.map((row) => row.id),
    "evidence_erased"
  );

  const erased = (await tx`
    UPDATE awcms_contact_link_evidence
    SET contact_ref = NULL,
        erased_at = now(),
        revoked_at = COALESCE(revoked_at, now()),
        revoked_by = COALESCE(revoked_by, ${actor}),
        revoke_reason = COALESCE(revoke_reason, 'lead_anonymized')
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
      AND erased_at IS NULL
    RETURNING id
  `) as { id: string }[];

  return erased.length;
}

/**
 * The leads ACTIVELY linked to one contact (Issue #1485 O2, ADR-0187 section 3):
 * the answer behind `CrmLeadPort.listLeadIdsLinkedToContact`. Ids only.
 *
 * A link counts only if it is neither revoked nor erased AND its lead is open
 * (not merged, not anonymised) and not soft-deleted, in THIS tenant (the
 * composite tenant key, plus the explicit predicates, plus FORCE RLS). The
 * match is the exact `(channel_account_id, contact_ref)` pair of a recorded
 * link, which `awcms_contact_link_evidence_live_contact_key` makes unique among
 * live rows. Runs as the dispatcher's `awcms_worker` role on the column-level
 * grants of sql/970 (no method, no provenance, no author, no lead name).
 */
export const MAX_LEADS_PER_CONTACT = 50;

const UUID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A uuid-shaped reference (a Telegram contact) is compared case-insensitively:
 * the producers emit it lowercase, but a link recorded with another spelling
 * would otherwise never match and the contact's replies would stop nothing
 * (Issue #1485 L-5). Any other reference is compared exactly. Links are NOT
 * rewritten (the evidence row is immutable by design), so the lookup tolerates
 * the spelling instead; the unique live-contact index still bounds the work to
 * the (tenant, channel account) prefix.
 */
export const MAX_ACTIVE_LINK_PAGE = 500;

/**
 * One keyset page of the ACTIVE links (`CrmLeadPort.listActiveContactLinks`):
 * the same "active" as {@link listLeadIdsLinkedToContact}, in the same place.
 * The key `(channel_account_id, contact_ref)` is unique among live rows
 * (`awcms_contact_link_evidence_live_contact_key`), so the page is stable and
 * the index serves the order.
 */
export async function listActiveContactLinks(
  tx: Sql,
  tenantId: string,
  after: { channelAccountId: string; contactRef: string } | null,
  limit: number
): Promise<{
  links: { leadId: string; channelAccountId: string; contactRef: string }[];
  next: { channelAccountId: string; contactRef: string } | null;
}> {
  const size = Math.max(1, Math.min(limit, MAX_ACTIVE_LINK_PAGE));
  const rows = (await tx`
    SELECT e.lead_id, e.channel_account_id::text AS channel_account_id,
           e.contact_ref
    FROM awcms_contact_link_evidence e
    JOIN awcms_crm_leads l
      ON l.tenant_id = e.tenant_id AND l.id = e.lead_id
    WHERE e.tenant_id = ${tenantId}
      AND e.revoked_at IS NULL
      AND e.erased_at IS NULL
      AND e.contact_ref IS NOT NULL
      AND l.status = 'open'
      AND l.deleted_at IS NULL
      AND (${after?.channelAccountId ?? null}::uuid IS NULL
           OR (e.channel_account_id, e.contact_ref) >
              (${after?.channelAccountId ?? null}::uuid, ${after?.contactRef ?? null}::text))
    ORDER BY e.channel_account_id, e.contact_ref
    LIMIT ${size + 1}
  `) as {
    lead_id: string;
    channel_account_id: string;
    contact_ref: string;
  }[];
  const page = rows.slice(0, size);
  const last = page[page.length - 1];

  return {
    links: page.map((row) => ({
      leadId: row.lead_id,
      channelAccountId: row.channel_account_id,
      contactRef: row.contact_ref
    })),
    next:
      rows.length > size && last
        ? {
            channelAccountId: last.channel_account_id,
            contactRef: last.contact_ref
          }
        : null
  };
}

export async function listLeadIdsLinkedToContact(
  tx: Sql,
  tenantId: string,
  channelAccountId: string,
  contactRef: string
): Promise<string[]> {
  const canonical = UUID_SHAPE.test(contactRef)
    ? contactRef.toLowerCase()
    : null;
  const rows = (await tx`
    SELECT e.lead_id
    FROM awcms_contact_link_evidence e
    JOIN awcms_crm_leads l
      ON l.tenant_id = e.tenant_id AND l.id = e.lead_id
    WHERE e.tenant_id = ${tenantId}
      AND e.channel_account_id = ${channelAccountId}
      AND (
        (${canonical}::text IS NULL AND e.contact_ref = ${contactRef})
        OR lower(e.contact_ref) = ${canonical}::text
      )
      AND e.revoked_at IS NULL
      AND e.erased_at IS NULL
      AND l.status = 'open'
      AND l.deleted_at IS NULL
    ORDER BY e.lead_id
    LIMIT ${MAX_LEADS_PER_CONTACT}
  `) as { lead_id: string }[];

  return rows.map((row) => row.lead_id);
}
