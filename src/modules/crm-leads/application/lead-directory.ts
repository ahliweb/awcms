/**
 * Leads: intake, reads, edits, assignment, candidates, soft delete and
 * anonymising erasure (Issue #1166, ADR-0153 sections 4, 5 and 7).
 *
 * ## Intake is idempotent on its source key (L4)
 *
 * `(tenant, source kind, channel account, external event id)` is UNIQUE in the
 * database. A transaction-scoped advisory lock on that key serialises two
 * concurrent deliveries of the same event, so the second one finds the first
 * one's lead instead of tripping the unique index after it already wrote a
 * lead row. A replay answers the SAME lead and writes nothing.
 *
 * ## Contact points
 *
 * Ciphertext + per-tenant, per-kind keyed hash + masked form. No read path in
 * this module decrypts: every response carries the masked form only, and a
 * lookup by contact value is an EXACT keyed-hash match inside the tenant.
 *
 * ## No profile, no consent, no customer
 *
 * Intake creates no `profile_identity` row (N2), records the controller's
 * stated legal basis without granting anything (N3), and never writes
 * `external_customer_ref` (N1: only a conversion does).
 */
import { randomUUID } from "node:crypto";

import type { LegalHoldGuardPort } from "../../_shared/ports/legal-hold-guard-port";
import { isLeadErasureHeld } from "./lead-legal-hold";

import { severContactLinksOfLead } from "./contact-link-evidence-directory";
import { unlinkLeadFromProfile } from "./profile-link-directory";
import {
  encryptField,
  keyedHashCandidates,
  keyedHashPrimary
} from "../../../lib/security/field-encryption";
import type { CrmLeadsRings } from "../domain/crm-leads-config";
import { containsPattern } from "../../_shared/keyset-search";
import { maskIdentifierValue } from "../../profile-identity/domain/identifier";
import {
  CONTACT_POINT_AAD_PURPOSE,
  CRM_LEAD_ASSIGNED_EVENT_TYPE,
  CRM_LEAD_CREATED_EVENT_TYPE,
  MAX_CANDIDATES,
  STAGE_CATEGORIES,
  contactPointHashPurpose,
  type ContactPointKind,
  type LeadStatus,
  type SourceKind,
  type StageCategory
} from "../domain/crm-leads-constants";
import {
  buildLeadAssignedPayload,
  buildLeadCreatedPayload
} from "../domain/crm-leads-events";
import type {
  AssignLeadInput,
  ContactPointInput,
  CreateLeadInput,
  LookupInput,
  SourceInput,
  UpdateLeadInput
} from "../domain/crm-leads-validation";
import {
  appendLeadTransition,
  emitLeadEvent,
  type EmitContext
} from "./lead-events";
import { fetchPipeline } from "./pipeline-directory";

type Sql = Bun.SQL;

export type ContactPointView = {
  id: string;
  kind: ContactPointKind;
  platform: string | null;
  masked: string | null;
  createdAt: string;
  revokedAt: string | null;
  erased: boolean;
};

export type LeadView = {
  id: string;
  pipelineId: string;
  revisionId: string;
  stageKey: string;
  stageCategory: StageCategory;
  stageEnteredAt: string;
  displayName: string | null;
  ownerTenantUserId: string | null;
  status: LeadStatus;
  mergedIntoLeadId: string | null;
  externalCustomerRef: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  anonymizedAt: string | null;
  contactPoints: ContactPointView[];
};

type LeadRow = {
  id: string;
  pipeline_id: string;
  revision_id: string;
  stage_key: string;
  stage_category: StageCategory;
  stage_entered_at: Date;
  display_name: string | null;
  owner_tenant_user_id: string | null;
  status: LeadStatus;
  merged_into_lead_id: string | null;
  external_customer_ref: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
  anonymized_at: Date | null;
};

export type LeadRecord = Omit<LeadView, "contactPoints">;

function toLead(row: LeadRow): LeadRecord {
  return {
    id: row.id,
    pipelineId: row.pipeline_id,
    revisionId: row.revision_id,
    stageKey: row.stage_key,
    stageCategory: row.stage_category,
    stageEnteredAt: row.stage_entered_at.toISOString(),
    displayName: row.display_name,
    ownerTenantUserId: row.owner_tenant_user_id,
    status: row.status,
    mergedIntoLeadId: row.merged_into_lead_id,
    externalCustomerRef: row.external_customer_ref,
    version: Number(row.version),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    deletedAt: row.deleted_at?.toISOString() ?? null,
    anonymizedAt: row.anonymized_at?.toISOString() ?? null
  };
}

/** Reads one lead. `update` locks it; the caller must already hold the pipeline row (lock order). */
export async function readLead(
  tx: Sql,
  tenantId: string,
  leadId: string,
  lock: "none" | "update" = "none"
): Promise<LeadRecord | null> {
  const rows = (
    lock === "update"
      ? await tx`
          SELECT id, pipeline_id, revision_id, stage_key, stage_category,
                 stage_entered_at, display_name, owner_tenant_user_id, status,
                 merged_into_lead_id, external_customer_ref, version, created_at,
                 updated_at, deleted_at, anonymized_at
          FROM awcms_crm_leads
          WHERE tenant_id = ${tenantId} AND id = ${leadId}
          FOR UPDATE`
      : await tx`
          SELECT id, pipeline_id, revision_id, stage_key, stage_category,
                 stage_entered_at, display_name, owner_tenant_user_id, status,
                 merged_into_lead_id, external_customer_ref, version, created_at,
                 updated_at, deleted_at, anonymized_at
          FROM awcms_crm_leads
          WHERE tenant_id = ${tenantId} AND id = ${leadId}`
  ) as LeadRow[];

  return rows[0] ? toLead(rows[0]) : null;
}

/**
 * Locks a lead in the module's lock order: its PIPELINE row (shared) first,
 * then the lead (update). The pipeline id is immutable (sql/344), so the
 * unlocked first read cannot be stale about it.
 */
export async function lockLead(
  tx: Sql,
  tenantId: string,
  leadId: string
): Promise<LeadRecord | null> {
  const probe = (await tx`
    SELECT pipeline_id FROM awcms_crm_leads
    WHERE tenant_id = ${tenantId} AND id = ${leadId}
  `) as { pipeline_id: string }[];

  if (!probe[0]) return null;

  await tx`
    SELECT 1 FROM awcms_crm_pipelines
    WHERE tenant_id = ${tenantId} AND id = ${probe[0].pipeline_id}
    FOR SHARE
  `;

  return readLead(tx, tenantId, leadId, "update");
}

async function contactPointsFor(
  tx: Sql,
  tenantId: string,
  leadIds: string[]
): Promise<Map<string, ContactPointView[]>> {
  const out = new Map<string, ContactPointView[]>();

  if (leadIds.length === 0) return out;

  const rows = (await tx`
    SELECT id, lead_id, kind, platform, value_masked, created_at, revoked_at,
           erased_at
    FROM awcms_crm_lead_contact_points
    WHERE tenant_id = ${tenantId}
      AND lead_id = ANY(${tx.array(leadIds, "uuid")})
    ORDER BY created_at, id
  `) as {
    id: string;
    lead_id: string;
    kind: ContactPointKind;
    platform: string | null;
    value_masked: string | null;
    created_at: Date;
    revoked_at: Date | null;
    erased_at: Date | null;
  }[];

  for (const row of rows) {
    const list = out.get(row.lead_id) ?? [];
    list.push({
      id: row.id,
      kind: row.kind,
      platform: row.platform,
      masked: row.value_masked,
      createdAt: row.created_at.toISOString(),
      revokedAt: row.revoked_at?.toISOString() ?? null,
      erased: row.erased_at !== null
    });
    out.set(row.lead_id, list);
  }

  return out;
}

function hashDomain(
  tenantId: string,
  kind: ContactPointKind,
  platform: string | null
) {
  return { purpose: contactPointHashPurpose(kind, platform), tenantId };
}

/** Masked display form. An email keeps its domain; everything else keeps a short tail. */
function maskContact(point: ContactPointInput): string {
  return point.kind === "email"
    ? maskIdentifierValue(point.normalized, "email")
    : maskIdentifierValue(point.normalized, "other");
}

async function insertContactPoints(
  tx: Sql,
  tenantId: string,
  leadId: string,
  actor: string,
  points: ContactPointInput[],
  rings: CrmLeadsRings
): Promise<number> {
  let inserted = 0;

  for (const point of points) {
    const id = randomUUID();
    // Two rings (ADR-0137 section 3): the HMAC key never protects a ciphertext.
    const valueHash = keyedHashPrimary(
      point.normalized,
      hashDomain(tenantId, point.kind, point.platform),
      rings.hash
    );
    const ciphertext = encryptField(
      point.normalized,
      { purpose: CONTACT_POINT_AAD_PURPOSE, tenantId, rowId: id },
      rings.encryption
    );
    const rows = (await tx`
      INSERT INTO awcms_crm_lead_contact_points
        (id, tenant_id, lead_id, kind, platform, value_encrypted, value_hash,
         value_masked, created_by)
      VALUES (${id}, ${tenantId}, ${leadId}, ${point.kind}, ${point.platform},
              ${ciphertext}, ${valueHash}, ${maskContact(point)}, ${actor})
      ON CONFLICT (tenant_id, lead_id, value_hash)
        WHERE value_hash IS NOT NULL AND revoked_at IS NULL
        DO NOTHING
      RETURNING id
    `) as { id: string }[];

    inserted += rows.length;
  }

  return inserted;
}

/** True when the tenant user exists, belongs to this tenant and is active. */
export async function isAssignableUser(
  tx: Sql,
  tenantId: string,
  tenantUserId: string
): Promise<boolean> {
  const rows = (await tx`
    SELECT 1 AS present
    FROM awcms_tenant_users
    WHERE tenant_id = ${tenantId} AND id = ${tenantUserId}
      AND status = 'active'
  `) as { present: number }[];

  return rows.length > 0;
}

const NIL_UUID = "00000000-0000-0000-0000-000000000000";

/** Serialises concurrent deliveries of one intake key for the rest of the transaction. */
async function lockIntakeKey(
  tx: Sql,
  tenantId: string,
  source: SourceInput
): Promise<void> {
  await tx`
    SELECT pg_advisory_xact_lock(hashtextextended(${`crm_leads:intake:${tenantId}:${source.kind}:${source.channelAccountId ?? NIL_UUID}:${source.externalEventId}`}, 0))
  `;
}

async function findTouchByIntakeKey(
  tx: Sql,
  tenantId: string,
  source: SourceInput
): Promise<{ leadId: string; touchId: string } | null> {
  const rows = (await tx`
    SELECT lead_id, id
    FROM awcms_crm_lead_source_touches
    WHERE tenant_id = ${tenantId}
      AND source_kind = ${source.kind}
      AND COALESCE(channel_account_id, ${NIL_UUID}::uuid)
          = COALESCE(${source.channelAccountId}::uuid, ${NIL_UUID}::uuid)
      AND external_event_id = ${source.externalEventId}
  `) as { lead_id: string; id: string }[];

  return rows[0] ? { leadId: rows[0].lead_id, touchId: rows[0].id } : null;
}

async function insertTouch(
  tx: Sql,
  tenantId: string,
  leadId: string,
  actor: string,
  source: SourceInput
): Promise<{ id: string; touchNumber: number }> {
  const rows = (await tx`
    INSERT INTO awcms_crm_lead_source_touches
      (tenant_id, lead_id, touch_number, source_kind, channel_account_id,
       external_event_id, campaign_ref, utm_source, utm_medium, utm_campaign,
       landing_path, referrer_host, legal_basis, occurred_at, recorded_by)
    SELECT ${tenantId}, ${leadId}, COALESCE(MAX(touch_number), 0) + 1,
           ${source.kind}, ${source.channelAccountId}, ${source.externalEventId},
           ${source.campaignRef}, ${source.utmSource}, ${source.utmMedium},
           ${source.utmCampaign}, ${source.landingPath}, ${source.referrerHost},
           ${source.legalBasis}, ${source.occurredAt}, ${actor}
    FROM awcms_crm_lead_source_touches
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
    RETURNING id, touch_number
  `) as { id: string; touch_number: number }[];

  return { id: rows[0]!.id, touchNumber: Number(rows[0]!.touch_number) };
}

export type CreateLeadResult =
  | { outcome: "created"; lead: LeadView }
  | { outcome: "duplicate"; leadId: string }
  | { outcome: "pipeline_not_found" }
  | { outcome: "pipeline_archived" }
  | { outcome: "owner_not_found" };

export async function createLead(
  tx: Sql,
  tenantId: string,
  actor: string,
  input: CreateLeadInput,
  rings: CrmLeadsRings,
  emit: EmitContext,
  /**
   * Write-time eligibility of a NAMED owner other than the caller (Issue #1820
   * L4): the route supplies the staff-directory predicate asked at the
   * PIPELINE's scope, the rule `assignLead` applies, so a lead is never born
   * owned by someone who could not see it. Not asked for the caller's own id.
   */
  isEligibleOwner: (ownerTenantUserId: string) => Promise<boolean>
): Promise<CreateLeadResult> {
  if (input.source.externalEventId) {
    await lockIntakeKey(tx, tenantId, input.source);
    const existing = await findTouchByIntakeKey(tx, tenantId, input.source);

    // A replay answers the lead's ID only: the caller holds `leads.create`,
    // which is not a right to read whatever lead the source key resolves to.
    if (existing) return { outcome: "duplicate", leadId: existing.leadId };
  }

  const pipeline = await fetchPipeline(tx, tenantId, input.pipelineId, "share");

  if (!pipeline) return { outcome: "pipeline_not_found" };
  if (pipeline.status !== "active") return { outcome: "pipeline_archived" };

  if (
    input.ownerTenantUserId &&
    (!(await isAssignableUser(tx, tenantId, input.ownerTenantUserId)) ||
      (input.ownerTenantUserId !== actor &&
        !(await isEligibleOwner(input.ownerTenantUserId))))
  ) {
    // Unknown, inactive and ineligible are ONE answer (no existence oracle).
    return { outcome: "owner_not_found" };
  }

  const revision = pipeline.currentRevision;
  const initial = revision.stages.find(
    (stage) => stage.key === revision.initialStageKey
  )!;
  const leadId = randomUUID();
  const now = new Date();

  await tx`
    INSERT INTO awcms_crm_leads
      (id, tenant_id, pipeline_id, revision_id, stage_key, stage_category,
       display_name, owner_tenant_user_id, created_by, updated_by)
    VALUES (${leadId}, ${tenantId}, ${pipeline.id}, ${revision.id},
            ${initial.key}, ${initial.category}, ${input.displayName},
            ${input.ownerTenantUserId}, ${actor}, ${actor})
  `;

  await insertContactPoints(
    tx,
    tenantId,
    leadId,
    actor,
    input.contactPoints,
    rings
  );

  const touch = await insertTouch(tx, tenantId, leadId, actor, input.source);

  await appendLeadTransition(tx, tenantId, emit, {
    leadId,
    kind: "created",
    pipelineId: pipeline.id,
    revisionId: revision.id,
    fromStageKey: null,
    fromCategory: null,
    toStageKey: initial.key,
    toCategory: initial.category,
    reason: null,
    actor,
    occurredAt: input.source.occurredAt,
    idempotencyKey: emit.idempotencyKey ?? null
  });

  if (input.ownerTenantUserId) {
    await tx`
      INSERT INTO awcms_crm_lead_assignments
        (tenant_id, lead_id, from_owner_tenant_user_id, to_owner_tenant_user_id,
         assigned_by)
      VALUES (${tenantId}, ${leadId}, NULL, ${input.ownerTenantUserId}, ${actor})
    `;
  }

  const kinds = [
    ...new Set(input.contactPoints.map((point) => point.kind))
  ].sort() as ContactPointKind[];

  await emitLeadEvent(tx, tenantId, emit, {
    eventType: CRM_LEAD_CREATED_EVENT_TYPE,
    aggregateId: leadId,
    payload: buildLeadCreatedPayload({
      leadId,
      pipelineId: pipeline.id,
      revisionId: revision.id,
      stageKey: initial.key,
      stageCategory: initial.category,
      touchId: touch.id,
      sourceKind: input.source.kind as SourceKind,
      channelAccountId: input.source.channelAccountId,
      campaignRef: input.source.campaignRef,
      contactPointKinds: kinds,
      ownerTenantUserId: input.ownerTenantUserId ?? null,
      occurredAt: input.source.occurredAt,
      recordedAt: now
    })
  });

  const lead = await fetchLeadView(tx, tenantId, leadId);

  return { outcome: "created", lead: lead! };
}

export async function fetchLeadView(
  tx: Sql,
  tenantId: string,
  leadId: string
): Promise<LeadView | null> {
  const lead = await readLead(tx, tenantId, leadId);

  if (!lead) return null;

  const points = await contactPointsFor(tx, tenantId, [leadId]);

  return { ...lead, contactPoints: points.get(leadId) ?? [] };
}

export type LeadListFilter = {
  pipelineId: string | null;
  stageCategory: StageCategory | null;
  ownerTenantUserId: string | null;
  /**
   * Only leads with NO owner (Issue #1673). Never together with
   * `ownerTenantUserId` (the validator refuses the pair; if both arrive here
   * anyway, no lead can match both, so the page is empty rather than wide).
   */
  unassigned?: boolean;
  /**
   * Only leads whose FIRST source touch has this kind (Issue #1673), decided in
   * the query: a semi-join on `touch_number = 1`, never a filter over rows
   * already loaded.
   */
  sourceKind?: SourceKind | null;
  /** Only leads whose display name contains this text, in any case (Issue #2339). */
  name?: string | null;
  includeDeleted: boolean;
  /**
   * Only leads still in play (`status = 'open'`): a merged lead is a duplicate
   * of its survivor and an anonymised one is a tombstone. The admin list asks
   * for this; the API leaves it unset and returns every status.
   */
  openOnly?: boolean;
  /**
   * The pipelines a scope-CONFINED caller may see (ADR-0181 section 5), as the
   * predicate `pipeline_id = ANY(...)` of the page query itself: never a
   * post-filter, so the keyset page, the cursor and "more" are all computed
   * over the same filtered set. `null` = no restriction (a tenant-wide
   * caller); `[]` = nothing is covered, and then no query runs at all.
   */
  pipelineIds?: readonly string[] | null;
  /**
   * With `includeDeleted`, the pipelines whose DELETED leads the caller may see
   * (Issue #1820 L5): decided by the key that opened the deleted listing
   * (`restore`, else `delete`), while `pipelineIds` stays the cover of
   * `leads.read` and decides the LIVE rows. Each row is judged by its own
   * state: `(deleted_at IS NULL AND pipeline in pipelineIds) OR (deleted_at IS
   * NOT NULL AND pipeline in deletedPipelineIds)`, so a key that opens the
   * deleted listing never widens what `leads.read` shows (nor steps over an
   * ABAC deny of it). Omitted = the same cover for both, as before.
   */
  deletedPipelineIds?: readonly string[] | null;
  cursor: { createdAt: string; id: string } | null;
  limit: number;
};

const EMPTY_PAGE = { items: [] as LeadView[], nextCursor: null };

/** The extra predicate of a confined page; `TRUE` (folded away by the planner) when unrestricted. */
function pipelinePredicate(
  tx: Sql,
  pipelineIds: readonly string[] | null,
  alias: "" | "l." = ""
) {
  return pipelineIds === null
    ? tx`TRUE`
    : tx`${tx.unsafe(`${alias}pipeline_id`)} = ANY(${tx.array([...pipelineIds], "uuid")})`;
}

/**
 * The owner predicate of the list and of the counts. `unassigned` is the
 * LITERAL `owner_tenant_user_id IS NULL`, never a parameter: a partial index can
 * serve a predicate only when the planner can see it is implied, and a boolean
 * parameter would hide it (the reason `listDeletedLeads` is a separate query).
 * `unassigned` wins over a named owner (the validator refuses the pair).
 */
function ownerPredicate(
  tx: Sql,
  filter: { ownerTenantUserId: string | null; unassigned?: boolean }
) {
  if (filter.unassigned) {
    return filter.ownerTenantUserId === null
      ? tx`l.owner_tenant_user_id IS NULL`
      : tx`FALSE`;
  }

  return tx`(${filter.ownerTenantUserId}::uuid IS NULL
             OR l.owner_tenant_user_id = ${filter.ownerTenantUserId}::uuid)`;
}

/** The first-source filter (Issue #1673): a semi-join on the immutable first touch; `TRUE` when absent. */
function sourcePredicate(tx: Sql, sourceKind: SourceKind | null | undefined) {
  return sourceKind
    ? tx`EXISTS (
        SELECT 1 FROM awcms_crm_lead_source_touches st
        WHERE st.tenant_id = l.tenant_id AND st.lead_id = l.id
          AND st.touch_number = 1 AND st.source_kind = ${sourceKind}
      )`
    : tx`TRUE`;
}

/**
 * The name filter (Issue #2339); `TRUE` when absent. `%`, `_` and `\` in the text
 * match themselves. No index serves it: `ILIKE` is not leakproof, so under
 * row-level security PostgreSQL runs it only on the rows the tenant policy let
 * through. The other predicates (the covered pipelines above all) decide how
 * many rows that is.
 */
function namePredicate(tx: Sql, name: string | null | undefined) {
  if (!name) return tx`TRUE`;

  // A name is stored as it was sent, so an accent may be composed or not. Two
  // patterns cost less than `normalize()` on every row.
  const composed = containsPattern(name);
  const decomposed = containsPattern(name.normalize("NFD"));

  return composed === decomposed
    ? tx`l.display_name ILIKE ${composed} ESCAPE '\\'`
    : tx`(l.display_name ILIKE ${composed} ESCAPE '\\'
          OR l.display_name ILIKE ${decomposed} ESCAPE '\\')`;
}

/** Keyset page, newest first, live rows unless asked. Masked contact points only. */
export async function listLeads(
  tx: Sql,
  tenantId: string,
  filter: LeadListFilter
): Promise<{
  items: LeadView[];
  nextCursor: { createdAt: string; id: string } | null;
}> {
  const pipelineIds = filter.pipelineIds ?? null;

  const deletedPipelineIds =
    filter.includeDeleted && filter.deletedPipelineIds !== undefined
      ? filter.deletedPipelineIds
      : pipelineIds;

  if (
    pipelineIds !== null &&
    pipelineIds.length === 0 &&
    (!filter.includeDeleted ||
      (deletedPipelineIds !== null && deletedPipelineIds.length === 0))
  ) {
    return EMPTY_PAGE;
  }

  // The deleted and open-only predicates are LITERALS, not boolean parameters,
  // for the same reason as the owner's: a partial index needs to see them.
  const rows = (await tx`
    SELECT l.id, l.pipeline_id, l.revision_id, l.stage_key, l.stage_category,
           l.stage_entered_at, l.display_name, l.owner_tenant_user_id, l.status,
           l.merged_into_lead_id, l.external_customer_ref, l.version, l.created_at,
           l.updated_at, l.deleted_at, l.anonymized_at
    FROM awcms_crm_leads l
    WHERE l.tenant_id = ${tenantId}
      AND ${
        filter.includeDeleted
          ? tx`((l.deleted_at IS NULL AND ${pipelinePredicate(tx, pipelineIds, "l.")})
                OR (l.deleted_at IS NOT NULL AND ${pipelinePredicate(tx, deletedPipelineIds, "l.")}))`
          : tx`TRUE`
      }
      AND ${filter.includeDeleted ? tx`TRUE` : tx`l.deleted_at IS NULL`}
      AND ${filter.includeDeleted ? tx`TRUE` : pipelinePredicate(tx, pipelineIds, "l.")}
      AND ${filter.openOnly ? tx`l.status = 'open'` : tx`TRUE`}
      AND (${filter.pipelineId}::uuid IS NULL OR l.pipeline_id = ${filter.pipelineId}::uuid)
      AND (${filter.stageCategory}::text IS NULL OR l.stage_category = ${filter.stageCategory}::text)
      AND ${ownerPredicate(tx, filter)}
      AND ${sourcePredicate(tx, filter.sourceKind)}
      AND ${namePredicate(tx, filter.name)}
      AND (${filter.cursor?.createdAt ?? null}::timestamptz IS NULL
           OR (l.created_at, l.id) < (${filter.cursor?.createdAt ?? null}::timestamptz,
                                      ${filter.cursor?.id ?? null}::uuid))
    ORDER BY l.created_at DESC, l.id DESC
    LIMIT ${filter.limit + 1}
  `) as LeadRow[];
  const page = rows.slice(0, filter.limit);
  const points = await contactPointsFor(
    tx,
    tenantId,
    page.map((row) => row.id)
  );
  const last = page[page.length - 1];

  return {
    items: page.map((row) => ({
      ...toLead(row),
      contactPoints: points.get(row.id) ?? []
    })),
    nextCursor:
      rows.length > filter.limit && last
        ? { createdAt: last.created_at.toISOString(), id: last.id }
        : null
  };
}

/** One exported lead: the fixed column set of the CSV (Issue #1675). */
export type LeadExportRow = {
  id: string;
  pipelineId: string;
  pipelineName: string;
  stageKey: string;
  stageCategory: StageCategory;
  status: LeadStatus;
  ownerTenantUserId: string | null;
  firstSourceKind: SourceKind | null;
  createdAt: string;
  updatedAt: string;
  /** Live contact points, as `kind` and the stored MASKED form only. */
  contactPoints: { kind: ContactPointKind; masked: string }[];
};

export type LeadExportFilter = {
  pipelineId: string | null;
  stageCategory: StageCategory | null;
  ownerTenantUserId: string | null;
  unassigned: boolean;
  sourceKind: SourceKind | null;
  /**
   * The pipelines the caller may export (ADR-0181 section 5), decided by the
   * route's scope helper: `null` = no restriction (tenant-wide), `[]` = nothing,
   * and then no query runs. REQUIRED, so leaving it out is a compile error and
   * never reads as "everything".
   */
  pipelineIds: readonly string[] | null;
  /** At most this many rows are read, plus one to tell the caller there are more. */
  maxRows: number;
};

/**
 * The live leads of a tenant for the CSV export (Issue #1675), newest first,
 * decided in SQL by the same predicates as the list (live rows, covered
 * pipelines, owner, first source, stage category). Reads `maxRows + 1` rows so
 * the route can refuse a file that would be cut instead of silently truncating
 * it. Contact points are the STORED masked form of the live ones (not revoked,
 * not erased); nothing is decrypted, and the display name is never selected.
 */
export async function listLeadsForExport(
  tx: Sql,
  tenantId: string,
  filter: LeadExportFilter
): Promise<LeadExportRow[]> {
  const pipelineIds = filter.pipelineIds;

  if (pipelineIds !== null && pipelineIds.length === 0) return [];

  const rows = (await tx`
    SELECT l.id, l.pipeline_id, p.name AS pipeline_name, l.stage_key,
           l.stage_category, l.status, l.owner_tenant_user_id, l.created_at,
           l.updated_at,
           (SELECT st.source_kind FROM awcms_crm_lead_source_touches st
             WHERE st.tenant_id = l.tenant_id AND st.lead_id = l.id
               AND st.touch_number = 1) AS first_source_kind
    FROM awcms_crm_leads l
    JOIN awcms_crm_pipelines p
      ON p.tenant_id = l.tenant_id AND p.id = l.pipeline_id
    WHERE l.tenant_id = ${tenantId}
      AND l.deleted_at IS NULL
      AND ${pipelinePredicate(tx, pipelineIds, "l.")}
      AND (${filter.pipelineId}::uuid IS NULL OR l.pipeline_id = ${filter.pipelineId}::uuid)
      AND (${filter.stageCategory}::text IS NULL OR l.stage_category = ${filter.stageCategory}::text)
      AND ${ownerPredicate(tx, filter)}
      AND ${sourcePredicate(tx, filter.sourceKind)}
    ORDER BY l.created_at DESC, l.id DESC
    LIMIT ${filter.maxRows + 1}
  `) as {
    id: string;
    pipeline_id: string;
    pipeline_name: string;
    stage_key: string;
    stage_category: StageCategory;
    status: LeadStatus;
    owner_tenant_user_id: string | null;
    created_at: Date;
    updated_at: Date;
    first_source_kind: SourceKind | null;
  }[];
  const points = await contactPointsFor(
    tx,
    tenantId,
    rows.map((row) => row.id)
  );

  return rows.map((row) => ({
    id: row.id,
    pipelineId: row.pipeline_id,
    pipelineName: row.pipeline_name,
    stageKey: row.stage_key,
    stageCategory: row.stage_category,
    status: row.status,
    ownerTenantUserId: row.owner_tenant_user_id,
    firstSourceKind: row.first_source_kind,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    contactPoints: (points.get(row.id) ?? [])
      .filter((point) => point.revokedAt === null && !point.erased)
      .flatMap((point) =>
        point.masked === null
          ? []
          : [{ kind: point.kind, masked: point.masked }]
      )
  }));
}

export type StageCountsFilter = {
  pipelineId: string | null;
  ownerTenantUserId: string | null;
  unassigned?: boolean;
  sourceKind?: SourceKind | null;
  /** As in {@link LeadListFilter.name}. */
  name?: string | null;
  /**
   * As in {@link LeadListFilter.pipelineIds}: the confined caller's covered
   * pipelines, `null` = no restriction, `[]` = no query and all zeros.
   * REQUIRED (audit M4): leaving it out would read as "no restriction", so a
   * caller must say it. Only `scopedStageCounts` (`lead-scope.ts`) calls the
   * counter, and it resolves the list itself.
   */
  pipelineIds: readonly string[] | null;
};

export type StageCounts = {
  /** Open, live leads matching the filters. */
  total: number;
  /** Always every closed category, in the platform order, with `0` where none. */
  byCategory: { category: StageCategory; count: number }[];
  /** Per stage key of the named pipeline; `null` when no pipeline is named (stage keys are a pipeline's own). */
  byStage:
    { stageKey: string; stageCategory: StageCategory; count: number }[] | null;
};

/** The most distinct stage keys one pipeline's leads can sit on (revisions keep their own keys). */
const MAX_COUNTED_STAGES = 200;

/**
 * Open, live leads per stage CATEGORY, and per stage key when a pipeline is
 * named (Issue #1673): the numbers of the list screen. Counted in SQL, over the
 * same filters as the list minus the stage category and the paging.
 *
 * ADR-0181 section 5: a count with no scope predicate would hand a confined
 * caller the size of other scopes' funnels, so the covered pipelines are in the
 * statement itself (an empty cover runs no query), exactly as in the page query.
 * Naming a pipeline outside the cover counts nothing, like naming none.
 *
 * Not for a route or a loader to call: they use `scopedStageCounts`
 * (`lead-scope.ts`), which resolves the cover itself (audit M4; the scope gate
 * forbids a direct call).
 */
export async function countLeadsByStage(
  tx: Sql,
  tenantId: string,
  filter: StageCountsFilter
): Promise<StageCounts> {
  const empty = (): StageCounts => ({
    total: 0,
    byCategory: STAGE_CATEGORIES.map((category) => ({ category, count: 0 })),
    byStage: filter.pipelineId === null ? null : []
  });
  const pipelineIds = filter.pipelineIds;

  if (pipelineIds !== null && pipelineIds.length === 0) return empty();

  const where = tx`
    l.tenant_id = ${tenantId}
      AND ${pipelinePredicate(tx, pipelineIds, "l.")}
      AND l.deleted_at IS NULL AND l.status = 'open'
      AND (${filter.pipelineId}::uuid IS NULL OR l.pipeline_id = ${filter.pipelineId}::uuid)
      AND ${ownerPredicate(tx, filter)}
      AND ${sourcePredicate(tx, filter.sourceKind)}
      AND ${namePredicate(tx, filter.name)}
  `;
  const categories = (await tx`
    SELECT l.stage_category, count(*)::int AS count
    FROM awcms_crm_leads l
    WHERE ${where}
    GROUP BY l.stage_category
  `) as { stage_category: StageCategory; count: number }[];
  const byCategory = new Map(
    categories.map((row) => [row.stage_category, row.count])
  );
  let byStage: StageCounts["byStage"] = null;

  if (filter.pipelineId !== null) {
    const stages = (await tx`
      SELECT l.stage_key, l.stage_category, count(*)::int AS count
      FROM awcms_crm_leads l
      WHERE ${where}
      GROUP BY l.stage_key, l.stage_category
      ORDER BY l.stage_key, l.stage_category
      LIMIT ${MAX_COUNTED_STAGES}
    `) as { stage_key: string; stage_category: StageCategory; count: number }[];

    byStage = stages.map((row) => ({
      stageKey: row.stage_key,
      stageCategory: row.stage_category,
      count: row.count
    }));
  }

  return {
    total: [...byCategory.values()].reduce((sum, count) => sum + count, 0),
    byCategory: STAGE_CATEGORIES.map((category) => ({
      category,
      count: byCategory.get(category) ?? 0
    })),
    byStage
  };
}

/**
 * One keyset page of the SOFT-DELETED leads of the tenant, newest first, with
 * masked contact points only (the restore screen, Issue #1166). A separate
 * query rather than a flag on {@link listLeads}: the predicate has to be the
 * literal `deleted_at IS NOT NULL` for the planner to use the partial index of
 * `sql/430`, which a boolean parameter would hide.
 */
export async function listDeletedLeads(
  tx: Sql,
  tenantId: string,
  filter: {
    cursor: { createdAt: string; id: string } | null;
    limit: number;
    /** See {@link LeadListFilter.pipelineIds}. */
    pipelineIds?: readonly string[] | null;
  }
): Promise<{
  items: LeadView[];
  nextCursor: { createdAt: string; id: string } | null;
}> {
  const pipelineIds = filter.pipelineIds ?? null;

  if (pipelineIds !== null && pipelineIds.length === 0) return EMPTY_PAGE;

  const rows = (await tx`
    SELECT id, pipeline_id, revision_id, stage_key, stage_category,
           stage_entered_at, display_name, owner_tenant_user_id, status,
           merged_into_lead_id, external_customer_ref, version, created_at,
           updated_at, deleted_at, anonymized_at
    FROM awcms_crm_leads
    WHERE tenant_id = ${tenantId}
      AND ${pipelinePredicate(tx, pipelineIds)}
      AND deleted_at IS NOT NULL
      AND (${filter.cursor?.createdAt ?? null}::timestamptz IS NULL
           OR (created_at, id) < (${filter.cursor?.createdAt ?? null}::timestamptz,
                                  ${filter.cursor?.id ?? null}::uuid))
    ORDER BY created_at DESC, id DESC
    LIMIT ${filter.limit + 1}
  `) as LeadRow[];
  const page = rows.slice(0, filter.limit);
  const points = await contactPointsFor(
    tx,
    tenantId,
    page.map((row) => row.id)
  );
  const last = page[page.length - 1];

  return {
    items: page.map((row) => ({
      ...toLead(row),
      contactPoints: points.get(row.id) ?? []
    })),
    nextCursor:
      rows.length > filter.limit && last
        ? { createdAt: last.created_at.toISOString(), id: last.id }
        : null
  };
}

/**
 * Several leads of the tenant by id, in two queries whatever the count (the
 * merge review shows each candidate beside the lead). A foreign or unknown id
 * is simply absent.
 */
export async function fetchLeadViews(
  tx: Sql,
  tenantId: string,
  leadIds: string[]
): Promise<LeadView[]> {
  if (leadIds.length === 0) return [];

  const rows = (await tx`
    SELECT id, pipeline_id, revision_id, stage_key, stage_category,
           stage_entered_at, display_name, owner_tenant_user_id, status,
           merged_into_lead_id, external_customer_ref, version, created_at,
           updated_at, deleted_at, anonymized_at
    FROM awcms_crm_leads
    WHERE tenant_id = ${tenantId}
      AND id = ANY(${tx.array(leadIds, "uuid")})
    ORDER BY created_at DESC, id DESC
  `) as LeadRow[];
  const points = await contactPointsFor(
    tx,
    tenantId,
    rows.map((row) => row.id)
  );

  return rows.map((row) => ({
    ...toLead(row),
    contactPoints: points.get(row.id) ?? []
  }));
}

export type LeadHistory = {
  touches: Record<string, unknown>[];
  transitions: Record<string, unknown>[];
  assignments: Record<string, unknown>[];
  conversions: Record<string, unknown>[];
  merges: Record<string, unknown>[];
};

/**
 * The lead's history. Free-text reasons and notes are returned to an
 * authorised reader (they are the tenant's own working notes); they never
 * appear in an event or an audit row.
 */
export async function fetchLeadHistory(
  tx: Sql,
  tenantId: string,
  leadId: string
): Promise<LeadHistory> {
  const touches = (await tx`
    SELECT id, touch_number, source_kind, channel_account_id, external_event_id,
           campaign_ref, utm_source, utm_medium, utm_campaign, landing_path,
           referrer_host, legal_basis, occurred_at, recorded_at
    FROM awcms_crm_lead_source_touches
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
    ORDER BY touch_number
  `) as Record<string, unknown>[];
  const transitions = (await tx`
    SELECT id, sequence, kind, revision_id, from_stage_key, to_stage_key,
           from_category, to_category, reason, actor_tenant_user_id,
           occurred_at, recorded_at, corrects_transition_id
    FROM awcms_crm_lead_transitions
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
    ORDER BY sequence
  `) as Record<string, unknown>[];
  const assignments = (await tx`
    SELECT id, from_owner_tenant_user_id, to_owner_tenant_user_id, assigned_by,
           assigned_at
    FROM awcms_crm_lead_assignments
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
    ORDER BY assigned_at, id
  `) as Record<string, unknown>[];
  const conversions = (await tx`
    SELECT id, mode, external_customer_ref, evidence_ref, note, occurred_at,
           recorded_at, recorded_by, reversed_at, reversal_evidence_ref,
           reversal_occurred_at, reversed_by
    FROM awcms_crm_lead_conversions
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
    ORDER BY recorded_at, id
  `) as Record<string, unknown>[];
  const merges = (await tx`
    SELECT id, survivor_lead_id, absorbed_lead_id, merged_by, merged_at,
           undo_until, reverted_at, reverted_by
    FROM awcms_crm_lead_merges
    WHERE tenant_id = ${tenantId}
      AND (survivor_lead_id = ${leadId} OR absorbed_lead_id = ${leadId})
    ORDER BY merged_at, id
  `) as Record<string, unknown>[];

  return {
    touches: touches.map(camelize).map(maskInboundTouchKey),
    transitions: transitions.map(camelize),
    assignments: assignments.map(camelize),
    conversions: conversions.map(camelize),
    merges: merges.map(camelize)
  };
}

/**
 * An `inbound_message` touch is keyed by the account-scoped CONTACT reference
 * (Issue #1674, owner decision of 16 December 2026): the key stays in the table
 * for idempotency, but the history (the API and the lead screen) returns it
 * MASKED, never in clear, with the repository's own masking of an opaque
 * identifier (`maskIdentifierValue`: all but the last four characters hidden). The
 * key of every other kind (an import's event id, a website submission id) is
 * unchanged.
 */
export function maskInboundTouchKey(
  touch: Record<string, unknown>
): Record<string, unknown> {
  if (
    touch.sourceKind !== "inbound_message" ||
    typeof touch.externalEventId !== "string"
  ) {
    return touch;
  }

  return {
    ...touch,
    externalEventId: maskIdentifierValue(touch.externalEventId, "other")
  };
}

function camelize(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(row)) {
    const camel = key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
    out[camel] =
      value instanceof Date
        ? value.toISOString()
        : typeof value === "bigint"
          ? Number(value)
          : value;
  }

  return out;
}

export type LeadWriteRefusal =
  | { outcome: "not_found" }
  | { outcome: "version_conflict"; currentVersion: number }
  | { outcome: "not_open"; status: LeadStatus | "deleted" };

/** The shared preconditions of a write to a lead the caller has locked. */
export function writeRefusal(
  lead: LeadRecord | null,
  expectedVersion: number | null
): LeadWriteRefusal | null {
  if (!lead) return { outcome: "not_found" };
  if (lead.deletedAt) return { outcome: "not_open", status: "deleted" };
  if (lead.status !== "open")
    return { outcome: "not_open", status: lead.status };

  if (expectedVersion !== null && lead.version !== expectedVersion) {
    return { outcome: "version_conflict", currentVersion: lead.version };
  }

  return null;
}

export type UpdateLeadResult =
  | { outcome: "updated"; lead: LeadView; changed: string[] }
  | LeadWriteRefusal
  | { outcome: "contact_point_not_found" }
  | { outcome: "relationship_ended" };

/**
 * Whether the tenant's period for this lead's name and contact points has
 * passed, so that the sweep erases them and a new one must not be stored. The
 * condition is the one of `awcms_crm_lead_retention_due` (`sql/1008`), without
 * the text window. `false` for every lead with no reported end and for every
 * tenant that set no period.
 */
async function isIdentityPeriodOver(
  tx: Sql,
  tenantId: string,
  leadId: string
): Promise<boolean> {
  const rows = (await tx`
    SELECT 1 AS present
    FROM awcms_crm_leads l
    JOIN awcms_crm_leads_settings s ON s.tenant_id = l.tenant_id
    WHERE l.tenant_id = ${tenantId} AND l.id = ${leadId}
      AND s.retention_converted_identity_months BETWEEN 1 AND 120
      AND s.retention_converted_identity_changed_at <= now() - interval '30 days'
      AND l.relationship_end_recorded_at <= now() - interval '30 days'
      AND l.relationship_ended_at
          <= now() - make_interval(months => s.retention_converted_identity_months)
  `) as unknown[];

  return rows.length > 0;
}

export async function updateLead(
  tx: Sql,
  tenantId: string,
  actor: string,
  leadId: string,
  input: UpdateLeadInput,
  rings: CrmLeadsRings
): Promise<UpdateLeadResult> {
  const lead = await lockLead(tx, tenantId, leadId);
  const refused = writeRefusal(lead, input.expectedVersion);

  if (refused) return refused;

  // Issue #2338: the sweep erases the name and the contact points of this lead,
  // so a new one would only disappear again at its next pass. Taking data away
  // stays possible.
  if (
    (input.displayName || input.addContactPoints.length > 0) &&
    (await isIdentityPeriodOver(tx, tenantId, leadId))
  ) {
    return { outcome: "relationship_ended" };
  }

  if (input.revokeContactPointIds.length > 0) {
    const live = (await tx`
      SELECT id FROM awcms_crm_lead_contact_points
      WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
        AND id = ANY(${tx.array(input.revokeContactPointIds, "uuid")})
        AND revoked_at IS NULL AND erased_at IS NULL
    `) as { id: string }[];

    if (live.length !== input.revokeContactPointIds.length) {
      return { outcome: "contact_point_not_found" };
    }
  }

  const changed: string[] = [];

  if (input.displayName !== undefined) {
    await tx`
      UPDATE awcms_crm_leads SET display_name = ${input.displayName}
      WHERE tenant_id = ${tenantId} AND id = ${leadId}
    `;
    changed.push("displayName");
  }

  if (input.revokeContactPointIds.length > 0) {
    await tx`
      UPDATE awcms_crm_lead_contact_points SET revoked_at = now()
      WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
        AND id = ANY(${tx.array(input.revokeContactPointIds, "uuid")})
    `;
    changed.push("revokeContactPointIds");
  }

  if (input.addContactPoints.length > 0) {
    await insertContactPoints(
      tx,
      tenantId,
      leadId,
      actor,
      input.addContactPoints,
      rings
    );
    changed.push("addContactPoints");
  }

  await tx`
    UPDATE awcms_crm_leads
    SET version = version + 1, updated_at = now(), updated_by = ${actor}
    WHERE tenant_id = ${tenantId} AND id = ${leadId}
  `;

  return {
    outcome: "updated",
    lead: (await fetchLeadView(tx, tenantId, leadId))!,
    changed
  };
}

export type AddTouchResult =
  | { outcome: "added"; touchId: string; touchNumber: number }
  | { outcome: "duplicate"; touchId: string }
  | { outcome: "key_used_by_other_lead" }
  | LeadWriteRefusal;

/**
 * A later touch (ADR-0153 section 4): appended, never replacing the first. A
 * replay of the same source key on the same lead answers the existing touch; the
 * same key already attributed to ANOTHER lead is a conflict (deciding that two
 * leads are one person is a merge, never a side effect of a touch).
 */
export async function addTouch(
  tx: Sql,
  tenantId: string,
  actor: string,
  leadId: string,
  source: SourceInput
): Promise<AddTouchResult> {
  const lead = await lockLead(tx, tenantId, leadId);
  const refused = writeRefusal(lead, null);

  if (refused) return refused;

  if (source.externalEventId) {
    await lockIntakeKey(tx, tenantId, source);
    const existing = await findTouchByIntakeKey(tx, tenantId, source);

    if (existing) {
      return existing.leadId === leadId
        ? { outcome: "duplicate", touchId: existing.touchId }
        : { outcome: "key_used_by_other_lead" };
    }
  }

  const touch = await insertTouch(tx, tenantId, leadId, actor, source);

  await tx`
    UPDATE awcms_crm_leads
    SET version = version + 1, updated_at = now(), updated_by = ${actor}
    WHERE tenant_id = ${tenantId} AND id = ${leadId}
  `;

  return {
    outcome: "added",
    touchId: touch.id,
    touchNumber: touch.touchNumber
  };
}

export type AssignLeadResult =
  | {
      outcome: "assigned";
      lead: LeadView;
      from: string | null;
      to: string | null;
    }
  | { outcome: "unchanged"; lead: LeadView }
  | { outcome: "owner_not_found" }
  | LeadWriteRefusal;

export async function assignLead(
  tx: Sql,
  tenantId: string,
  actor: string,
  leadId: string,
  input: AssignLeadInput,
  emit: EmitContext,
  /**
   * Write-time eligibility of a NAMED owner (Issue #1672): the route supplies
   * the shared staff-directory predicate, so the server never trusts the
   * client's pick. Not asked for the caller's own id (they just passed the
   * `assign` chokepoint) nor for an unassign.
   */
  isEligibleOwner: (ownerTenantUserId: string) => Promise<boolean>
): Promise<AssignLeadResult> {
  const lead = await lockLead(tx, tenantId, leadId);
  const refused = writeRefusal(lead, input.expectedVersion);

  if (refused) return refused;

  if (lead!.ownerTenantUserId === input.ownerTenantUserId) {
    return {
      outcome: "unchanged",
      lead: (await fetchLeadView(tx, tenantId, leadId))!
    };
  }

  if (
    input.ownerTenantUserId &&
    (!(await isAssignableUser(tx, tenantId, input.ownerTenantUserId)) ||
      (input.ownerTenantUserId !== actor &&
        !(await isEligibleOwner(input.ownerTenantUserId))))
  ) {
    // Unknown, inactive and ineligible are ONE answer (no existence oracle).
    return { outcome: "owner_not_found" };
  }

  const now = new Date();

  await tx`
    UPDATE awcms_crm_leads
    SET owner_tenant_user_id = ${input.ownerTenantUserId},
        version = version + 1, updated_at = now(), updated_by = ${actor}
    WHERE tenant_id = ${tenantId} AND id = ${leadId}
  `;
  await tx`
    INSERT INTO awcms_crm_lead_assignments
      (tenant_id, lead_id, from_owner_tenant_user_id, to_owner_tenant_user_id,
       assigned_by)
    VALUES (${tenantId}, ${leadId}, ${lead!.ownerTenantUserId},
            ${input.ownerTenantUserId}, ${actor})
  `;
  await emitLeadEvent(tx, tenantId, emit, {
    eventType: CRM_LEAD_ASSIGNED_EVENT_TYPE,
    aggregateId: leadId,
    payload: buildLeadAssignedPayload({
      leadId,
      fromOwnerTenantUserId: lead!.ownerTenantUserId,
      toOwnerTenantUserId: input.ownerTenantUserId,
      assignedAt: now
    })
  });

  return {
    outcome: "assigned",
    lead: (await fetchLeadView(tx, tenantId, leadId))!,
    from: lead!.ownerTenantUserId,
    to: input.ownerTenantUserId
  };
}

export type CandidateView = {
  leadId: string;
  status: LeadStatus;
  stageCategory: StageCategory;
  matchedKinds: ContactPointKind[];
};

/**
 * Identity CANDIDATES for a lead (ADR-0153 section 5): other live leads of THIS
 * tenant sharing an exact keyed hash with one of its live contact points. The
 * hash domain is per tenant and per kind, so another tenant's lead with the
 * same address has a different hash and is never found (T-I1), and an email is
 * never matched to a phone or a platform id. A candidate is never a merge.
 */
export async function findCandidates(
  tx: Sql,
  tenantId: string,
  leadId: string,
  /** See {@link LeadListFilter.pipelineIds}: a confined caller sees candidates of covered pipelines only. */
  pipelineIds: readonly string[] | null = null
): Promise<CandidateView[]> {
  if (pipelineIds !== null && pipelineIds.length === 0) return [];

  const rows = (await tx`
    SELECT other.lead_id, l.status, l.stage_category,
           array_agg(DISTINCT other.kind ORDER BY other.kind) AS kinds
    FROM awcms_crm_lead_contact_points mine
    JOIN awcms_crm_lead_contact_points other
      ON other.tenant_id = mine.tenant_id
     AND other.value_hash = mine.value_hash
     AND other.lead_id <> mine.lead_id
     AND other.revoked_at IS NULL
    JOIN awcms_crm_leads l
      ON l.tenant_id = other.tenant_id AND l.id = other.lead_id
    WHERE mine.tenant_id = ${tenantId}
      AND mine.lead_id = ${leadId}
      AND mine.value_hash IS NOT NULL
      AND mine.revoked_at IS NULL
      AND l.deleted_at IS NULL
      AND l.status = 'open'
      AND ${pipelinePredicate(tx, pipelineIds, "l.")}
    GROUP BY other.lead_id, l.status, l.stage_category
    ORDER BY other.lead_id
    LIMIT ${MAX_CANDIDATES}
  `) as {
    lead_id: string;
    status: LeadStatus;
    stage_category: StageCategory;
    kinds: ContactPointKind[];
  }[];

  return rows.map((row) => ({
    leadId: row.lead_id,
    status: row.status,
    stageCategory: row.stage_category,
    matchedKinds: [...row.kinds]
  }));
}

/** Exact keyed-hash lookup by a contact value, inside this tenant, against every ring key. */
export async function lookupByContact(
  tx: Sql,
  tenantId: string,
  input: LookupInput,
  rings: CrmLeadsRings,
  /** See {@link LeadListFilter.pipelineIds}: a confined caller finds leads of covered pipelines only. */
  pipelineIds: readonly string[] | null = null
): Promise<{ leadId: string; contactPointId: string }[]> {
  if (pipelineIds !== null && pipelineIds.length === 0) return [];

  const candidates = keyedHashCandidates(
    input.normalized,
    hashDomain(tenantId, input.kind, input.platform),
    rings.hash
  );
  const rows = (await tx`
    SELECT cp.lead_id, cp.id
    FROM awcms_crm_lead_contact_points cp
    JOIN awcms_crm_leads l ON l.tenant_id = cp.tenant_id AND l.id = cp.lead_id
    WHERE cp.tenant_id = ${tenantId}
      AND cp.value_hash = ANY(${tx.array(candidates, "text")})
      AND cp.revoked_at IS NULL
      AND l.deleted_at IS NULL
      AND ${pipelinePredicate(tx, pipelineIds, "l.")}
    ORDER BY cp.lead_id
    LIMIT ${MAX_CANDIDATES}
  `) as { lead_id: string; id: string }[];

  return rows.map((row) => ({ leadId: row.lead_id, contactPointId: row.id }));
}

export type SoftDeleteResult =
  | { outcome: "deleted" }
  | { outcome: "restored" }
  | { outcome: "not_found" }
  | { outcome: "version_conflict"; currentVersion: number }
  | { outcome: "already_deleted" }
  | { outcome: "not_deleted" };

export async function softDeleteLead(
  tx: Sql,
  tenantId: string,
  actor: string,
  leadId: string,
  expectedVersion: number
): Promise<SoftDeleteResult> {
  const lead = await lockLead(tx, tenantId, leadId);

  if (!lead) return { outcome: "not_found" };
  if (lead.deletedAt) return { outcome: "already_deleted" };
  if (lead.version !== expectedVersion) {
    return { outcome: "version_conflict", currentVersion: lead.version };
  }

  await tx`
    UPDATE awcms_crm_leads
    SET deleted_at = now(), deleted_by = ${actor},
        version = version + 1, updated_at = now(), updated_by = ${actor}
    WHERE tenant_id = ${tenantId} AND id = ${leadId}
  `;

  return { outcome: "deleted" };
}

export async function restoreLead(
  tx: Sql,
  tenantId: string,
  actor: string,
  leadId: string,
  expectedVersion: number
): Promise<SoftDeleteResult> {
  const lead = await lockLead(tx, tenantId, leadId);

  if (!lead) return { outcome: "not_found" };
  if (!lead.deletedAt) return { outcome: "not_deleted" };
  if (lead.version !== expectedVersion) {
    return { outcome: "version_conflict", currentVersion: lead.version };
  }

  await tx`
    UPDATE awcms_crm_leads
    SET deleted_at = NULL, deleted_by = NULL,
        version = version + 1, updated_at = now(), updated_by = ${actor}
    WHERE tenant_id = ${tenantId} AND id = ${leadId}
  `;

  return { outcome: "restored" };
}

export type AnonymizeResult =
  | { outcome: "held" }
  | {
      outcome: "anonymized";
      erasedContactPoints: number;
      /** The staff notes whose text was erased with the lead (Issue #1677). */
      erasedNotes: number;
      /** The typed extension values cleared with the lead (Issue #1679). */
      erasedExtensionValues: number;
      /** The milestone evidence references erased with the lead (Issue #1680, audit M1); the milestone rows stay. */
      erasedMilestoneEvidence: number;
      survivorOfLeadIds: string[];
    }
  | { outcome: "already_anonymized" }
  | { outcome: "not_found" };

/**
 * Anonymising erasure (ADR-0153 section 7, ADR-0094): the display name, every
 * contact point (ciphertext, hash, masked form), every free-text reason and
 * note, the text of every staff note (Issue #1677), every typed extension value
 * (Issue #1679), the evidence reference of every milestone (Issue #1680) and the
 * opaque consent reference (Issue #1676) are erased; the lead row, its stage, its source touches, its transition facts, its
 * conversion facts and its milestones (without their reference) are KEPT, so a reported funnel does not change.
 * A lead this one absorbed by merge keeps its own data and is named in the
 * result, so the controller can erase it too when it is the same person.
 */
export async function anonymizeLead(
  tx: Sql,
  tenantId: string,
  actor: string,
  leadId: string,
  legalHoldGuard: LegalHoldGuardPort
): Promise<AnonymizeResult> {
  const lead = await lockLead(tx, tenantId, leadId);

  if (!lead) return { outcome: "not_found" };
  if (lead.status === "anonymized") return { outcome: "already_anonymized" };
  if (await isLeadErasureHeld(tx, tenantId, legalHoldGuard)) {
    return { outcome: "held" };
  }

  const erased = (await tx`
    UPDATE awcms_crm_lead_contact_points
    SET value_encrypted = NULL, value_hash = NULL, value_masked = NULL,
        erased_at = now()
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId} AND erased_at IS NULL
    RETURNING id
  `) as { id: string }[];

  // The contact-link evidence of this person (#1500): revoked, and the contact
  // reference erased. The rows stay as proof that a link existed and how.
  await severContactLinksOfLead(tx, tenantId, actor, leadId);
  // The canonical-profile link of this person (#1678): REMOVED, so the profile is
  // no longer held out of its own retention by a record about an erased lead.
  await unlinkLeadFromProfile(tx, tenantId, leadId);
  await tx`
    UPDATE awcms_crm_lead_transitions SET reason = NULL
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId} AND reason IS NOT NULL
  `;
  await tx`
    UPDATE awcms_crm_lead_conversions SET note = NULL
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId} AND note IS NOT NULL
  `;
  // The staff notes on this lead (Issue #1677): free text, so erased with the
  // person. The rows stay as tombstones (who wrote, when, erased with the lead).
  const erasedNotes = (await tx`
    UPDATE awcms_crm_lead_notes
    SET body = NULL, erased_at = now(), erased_by = ${actor},
        erase_reason = 'lead_anonymized'
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
      AND erased_at IS NULL
    RETURNING id
  `) as { id: string }[];
  // The typed extension values (Issue #1679): declared non-PII, but a text
  // value is whatever the staff typed, so every value goes with the person. The
  // rows stay (one per lead and field) with no value.
  const erasedExtensionValues = (await tx`
    UPDATE awcms_crm_lead_extensions
    SET value_text = NULL, value_number = NULL, value_date = NULL,
        value_boolean = NULL, updated_at = now(), updated_by = ${actor}
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
      AND num_nonnulls(value_text, value_number, value_date, value_boolean) > 0
    RETURNING id
  `) as { id: string }[];
  await tx`
    UPDATE awcms_crm_lead_merges SET note = NULL
    WHERE tenant_id = ${tenantId}
      AND (survivor_lead_id = ${leadId} OR absorbed_lead_id = ${leadId})
      AND note IS NOT NULL
  `;

  // A merged lead keeps its merge pointer only while it is `merged`; erasure
  // ends its participation, so an anonymised lead is never a rollback target.
  await tx`
    UPDATE awcms_crm_leads
    SET display_name = NULL,
        status = 'anonymized',
        merged_into_lead_id = NULL,
        anonymized_at = now(),
        -- The opaque consent reference the consent authority wrote (Issue
        -- #1676, sql/951): only a format-checked string, so it goes with the
        -- person. Stated here for the reader; the BEFORE trigger of sql/951
        -- does the same for every writer of an anonymised row (the sweep).
        consent_ref = NULL, consent_ref_authority = NULL,
        consent_ref_change_ref = NULL, consent_ref_occurred_at = NULL,
        consent_ref_recorded_at = NULL,
        version = version + 1, updated_at = now(), updated_by = ${actor}
    WHERE tenant_id = ${tenantId} AND id = ${leadId}
  `;

  // The milestones' evidence references (Issue #1680, audit M1): the reference
  // is only an opaque id by contract, and the format CHECK admits a phone number
  // or a national identifier, so it goes with the person. This runs AFTER the
  // lead row says `anonymized` and under the same row lock (`lockLead` above),
  // because the trigger of `sql/821` allows the transition only for an
  // anonymised lead, so a recording cannot slip in between. The rows stay.
  const erasedMilestoneEvidence = (await tx`
    UPDATE awcms_crm_lead_milestones
    SET evidence_ref = NULL
    WHERE tenant_id = ${tenantId} AND lead_id = ${leadId}
      AND evidence_ref IS NOT NULL
    RETURNING id
  `) as { id: string }[];

  const absorbed = (await tx`
    SELECT absorbed_lead_id FROM awcms_crm_lead_merges
    WHERE tenant_id = ${tenantId} AND survivor_lead_id = ${leadId}
      AND reverted_at IS NULL
    ORDER BY absorbed_lead_id
  `) as { absorbed_lead_id: string }[];

  return {
    outcome: "anonymized",
    erasedContactPoints: erased.length,
    erasedNotes: erasedNotes.length,
    erasedExtensionValues: erasedExtensionValues.length,
    erasedMilestoneEvidence: erasedMilestoneEvidence.length,
    survivorOfLeadIds: absorbed.map((row) => row.absorbed_lead_id)
  };
}
