/**
 * What the three `/admin/crm-leads` screens read, as functions (Issue #1166,
 * ADR-0153, ADR-0149).
 *
 * The screens do not chain directory calls inline in `.astro` frontmatter,
 * where the only test is a source-text match: a refactor that kept the CALL
 * but widened the question (a tenant id taken from the URL, a soft-deleted
 * lead included, a contact point un-masked) would stay green. The chain lives
 * here so a behavioural integration test runs the SAME code as a real viewer.
 *
 * Authorization of the entry itself stays with `loadAdminScreen`; these run
 * only after it allowed the page. Each affordance (move, assign, switch) is
 * decided by the `can()` chokepoint of the render, never by an inline check.
 *
 * Deliberate bounds:
 *
 *   - Every read is for `tenantId` of the access context; no id from the URL
 *     reaches a query without it, and an unknown id and another tenant's id
 *     give the same answer (`found: false`).
 *   - Soft-deleted, merged and anonymised leads are not LISTED (the list asks
 *     for live, open leads; the API, unlike the screen, also returns merged
 *     and anonymised ones). The DETAIL of a live merged or anonymised lead is
 *     still reachable by its id, read-only: the endpoints refuse every write on
 *     it (`LEAD_NOT_OPEN`).
 *   - The detail never carries `externalCustomerRef`: no screen shows it, so
 *     the page does not receive it.
 *   - Contact points are the MASKED view the API returns, never the value.
 *   - The settings screen loads ONE pipeline's catalogue (the selected one),
 *     so the number of queries does not grow with the number of pipelines.
 */
import type { TenantRouteHandlerContext } from "../../_shared/tenant-route";
import type { AccessRequest } from "../../identity-access/domain/access-control";
import {
  CRM_LEADS_GUARDS,
  isCrmLeadsEnabled,
  SOURCE_KINDS,
  STAGE_CATEGORIES,
  type SourceKind,
  type StageCategory
} from "../domain/crm-leads-constants";
import { leadNameSearch } from "../domain/crm-leads-validation";
import {
  fetchLeadHistory,
  fetchLeadView,
  listLeads,
  type LeadHistory,
  type LeadView,
  type StageCounts
} from "./lead-directory";
import { listLeadNotes, type LeadNoteView } from "./lead-notes";
import {
  fetchPipeline,
  listPipelines,
  type PipelineView,
  type RevisionView
} from "./pipeline-directory";
import {
  coveredPipelineIds,
  leadScopeActorFor,
  leadVisible,
  scopedStageCounts,
  type LeadScopeGuard
} from "./lead-scope";
import { fetchSettings, type CrmLeadsSettings } from "./settings-directory";

type Sql = Bun.SQL;

/** The pieces of `loadAdminScreen`'s access context EVERY crm_leads loader needs. */
export type CrmLeadsBaseScreenContext = {
  tx: Sql;
  tenantId: string;
  /** The viewer's own tenant-user id (for "you"). */
  me: string;
};

/**
 * What a loader that reads LEADS needs: the base plus the request-shaped fields
 * the business-scope confinement of ADR-0181 asks the chokepoint with (the same
 * actor a route handler builds, so a screen can never be more generous than the
 * endpoint behind it). They are REQUIRED, so a lead screen that does not supply
 * them does not compile. The settings screen reads no lead and takes the base.
 */
export type CrmLeadsScreenContext = CrmLeadsBaseScreenContext &
  Pick<
    TenantRouteHandlerContext<unknown>,
    | "tx"
    | "tenantId"
    | "tokenHash"
    | "auth"
    | "now"
    | "request"
    | "clientAddress"
  >;

/**
 * Whether the viewer may reach this lead under `guard` (ADR-0181): the screen's
 * `found: false`, exactly like an unknown id, when not. Tenant-wide viewers cost
 * nothing.
 */
export function screenLeadVisible(
  context: CrmLeadsScreenContext,
  guard: LeadScopeGuard,
  leadId: string
): Promise<boolean> {
  return leadVisible(leadScopeActorFor(context), guard, leadId);
}

/** The covered pipelines of a confined viewer under `guard`, or `null` for a tenant-wide one. */
export function screenCoveredPipelineIds(
  context: CrmLeadsScreenContext,
  guard: LeadScopeGuard,
  requestedPipelineId: string | null = null
): Promise<string[] | null> {
  return coveredPipelineIds(
    leadScopeActorFor(context),
    guard,
    requestedPipelineId
  );
}

/** Keeps the pipelines a confined viewer may see; every pipeline for a tenant-wide one. */
export function onlyCovered<T extends { id: string }>(
  pipelines: T[],
  covered: readonly string[] | null
): T[] {
  return covered === null
    ? pipelines
    : pipelines.filter((pipeline) => covered.includes(pipeline.id));
}

/** `can()` of `loadAdminScreen`: the chokepoint, one boolean per probe. */
export type CrmLeadsCan = (guard: AccessRequest) => Promise<boolean>;

/** Two keyset pages of the API's own query: the bound of what the list loads. */
export const LOAD_PAGE_SIZE = 100;
export const LOAD_PAGE_LIMIT = 2;

export type LeadListFilters = {
  pipeline?: string | null;
  category?: string | null;
  owner?: string | null;
  source?: string | null;
  /** Part of a name (Issue #2339): the page's search box. */
  name?: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A UUID the URL carries, lower-cased; anything else is no filter at all. */
export function uuidOrNull(value: string | null | undefined): string | null {
  return typeof value === "string" && UUID.test(value)
    ? value.toLowerCase()
    : null;
}

/** The URL's stage category as the API's closed list; an unknown value is dropped. */
export function categoryOrNull(
  value: string | null | undefined
): StageCategory | null {
  return typeof value === "string" &&
    (STAGE_CATEGORIES as readonly string[]).includes(value)
    ? (value as StageCategory)
    : null;
}

/** The URL's first-source kind as the API's closed list; an unknown value is dropped. */
export function sourceKindOrNull(
  value: string | null | undefined
): SourceKind | null {
  return typeof value === "string" &&
    (SOURCE_KINDS as readonly string[]).includes(value)
    ? (value as SourceKind)
    : null;
}

/**
 * The filters that really apply (Issue #1830, audit L7). The loader drops a
 * value the closed lists do not know (`uuidOrNull`, `categoryOrNull`,
 * `sourceKindOrNull`, owner `me` | `unassigned`) and so lists the WHOLE set, but
 * the page used to echo the raw URL value in its chips, its select and its
 * "filtered" summary, so it showed a filter that was not applied. The page runs
 * its parsed filters through this first, so what it shows is what the query did.
 */
export function effectiveLeadListFilters(
  filters: Readonly<Record<string, string>>
): Record<string, string> {
  const out: Record<string, string> = {};
  const pipeline = uuidOrNull(filters.pipeline);
  const category = categoryOrNull(filters.category);
  const source = sourceKindOrNull(filters.source);

  if (pipeline !== null) out.pipeline = pipeline;
  if (category !== null) out.category = category;
  if (filters.owner === "me" || filters.owner === "unassigned") {
    out.owner = filters.owner;
  }
  if (source !== null) out.source = source;

  return out;
}

export type LeadListRow = LeadView & {
  /** The kind of the FIRST source touch (immutable), or `null` if none is recorded. */
  sourceKind: string | null;
};

export type LeadListData = {
  enabled: boolean;
  tenantEnabled: boolean;
  leads: LeadListRow[];
  more: boolean;
  pipelines: PipelineView[];
  me: string;
  canConfigure: boolean;
  /** Links only: the pages behind them gate themselves. `false` when no guard was given. */
  canCreate: boolean;
  canRestore: boolean;
  /**
   * Open, live leads per stage category under the SAME filters as the list
   * minus the stage category (Issue #1673), counted in SQL over the covered
   * pipelines of a confined viewer only (ADR-0181 section 5).
   */
  stageCounts: StageCounts;
};

const NO_STAGE_COUNTS: StageCounts = {
  total: 0,
  byCategory: STAGE_CATEGORIES.map((category) => ({ category, count: 0 })),
  byStage: null
};

/** The first source touch's kind per lead: one query for the whole page, never one per row. */
async function firstSourceKinds(
  tx: Sql,
  tenantId: string,
  leadIds: string[]
): Promise<Map<string, string>> {
  const out = new Map<string, string>();

  if (leadIds.length === 0) return out;

  const rows = (await tx`
    SELECT lead_id, source_kind
    FROM awcms_crm_lead_source_touches
    WHERE tenant_id = ${tenantId}
      AND touch_number = 1
      AND lead_id = ANY(${tx.array(leadIds, "uuid")})
  `) as { lead_id: string; source_kind: string }[];

  for (const row of rows) out.set(row.lead_id, row.source_kind);

  return out;
}

export async function loadLeadList(input: {
  context: CrmLeadsScreenContext;
  filters: LeadListFilters;
  configureGuard: AccessRequest;
  /** The guards of the two write pages the list links to (create, restore). */
  writeGuards?: { create: AccessRequest; restore: AccessRequest };
  can: CrmLeadsCan;
}): Promise<LeadListData> {
  const { context, filters, can } = input;
  const { tx, tenantId, me } = context;

  // Checked AFTER the screen's authorization, so an unauthorised caller learns
  // nothing about the switch.
  if (!isCrmLeadsEnabled()) {
    return {
      enabled: false,
      tenantEnabled: false,
      leads: [],
      more: false,
      pipelines: [],
      me,
      canConfigure: false,
      canCreate: false,
      canRestore: false,
      stageCounts: NO_STAGE_COUNTS
    };
  }

  const pipelineId = uuidOrNull(filters.pipeline);
  const stageCategory = categoryOrNull(filters.category);
  const ownerTenantUserId = filters.owner === "me" ? me : null;
  // Issue #1673: both are decided in SQL, not over the rows loaded.
  const unassigned = filters.owner === "unassigned";
  const sourceKind = sourceKindOrNull(filters.source);
  // Issue #2339: a text that cannot be searched for is no filter, as above.
  const name = leadNameSearch(filters.name ?? "");
  // A confined viewer lists the covered pipelines' leads only, in the page
  // query itself (ADR-0181 section 5); a tenant-wide viewer has no predicate.
  const pipelineIds = await screenCoveredPipelineIds(
    context,
    CRM_LEADS_GUARDS.readLeads
  );
  // A named pipeline is decided directly (Issue #1820), so the cap on the
  // covered set never hides it; the whole set above still feeds the pipeline
  // picker.
  const listCover =
    pipelineId === null || pipelineIds === null
      ? pipelineIds
      : await screenCoveredPipelineIds(
          context,
          CRM_LEADS_GUARDS.readLeads,
          pipelineId
        );
  // One awaited query at a time: `tx` is one connection.
  const leads: LeadView[] = [];
  let cursor: { createdAt: string; id: string } | null = null;
  let more = false;

  for (let page = 0; page < LOAD_PAGE_LIMIT; page += 1) {
    const result = await listLeads(tx, tenantId, {
      pipelineId,
      stageCategory,
      ownerTenantUserId,
      unassigned,
      sourceKind,
      name,
      includeDeleted: false,
      openOnly: true,
      pipelineIds: listCover,
      cursor,
      limit: LOAD_PAGE_SIZE
    });

    leads.push(...result.items);

    if (result.nextCursor === null) break;

    cursor = result.nextCursor;
    more = page === LOAD_PAGE_LIMIT - 1;
  }

  const sources = await firstSourceKinds(
    tx,
    tenantId,
    leads.map((lead) => lead.id)
  );

  return {
    enabled: true,
    tenantEnabled: (await fetchSettings(tx, tenantId)).enabled,
    leads: leads.map((lead) => ({
      ...lead,
      sourceKind: sources.get(lead.id) ?? null
    })),
    more,
    pipelines: onlyCovered(await listPipelines(tx, tenantId), pipelineIds),
    me,
    canConfigure: await can(input.configureGuard),
    canCreate: input.writeGuards ? await can(input.writeGuards.create) : false,
    canRestore: input.writeGuards
      ? await can(input.writeGuards.restore)
      : false,
    // The one scoped counter (audit M4): it resolves the covered pipelines
    // itself (the same memoised answer the list above used).
    stageCounts: await scopedStageCounts(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.readLeads,
      { pipelineId, ownerTenantUserId, unassigned, sourceKind, name }
    )
  };
}

export type LeadDetailData =
  | { enabled: false }
  | { enabled: true; found: false }
  | {
      enabled: true;
      found: true;
      tenantEnabled: boolean;
      lead: Omit<LeadView, "externalCustomerRef">;
      history: LeadHistory;
      pipeline: PipelineView;
      revision: RevisionView;
      me: string;
      canMove: boolean;
      canAssign: boolean;
      /** Links only: the write pages gate themselves. `false` when no guard was given. */
      canEdit: boolean;
      canMerge: boolean;
      canConvert: boolean;
      /**
       * The live staff notes (Issue #1677), or `null` when the viewer may not
       * read them: the text is read only behind `notes.read` AND the lead's
       * business scope, never as part of the lead.
       */
      notes: LeadNoteView[] | null;
      /** Whether the add-note form and the erase buttons are offered (the endpoints stay the authority). */
      canAddNote: boolean;
      canDeleteNote: boolean;
    };

export async function loadLeadDetail(input: {
  context: CrmLeadsScreenContext;
  leadId: string | null;
  moveGuard: AccessRequest;
  assignGuard: AccessRequest;
  /** The guards of the write pages the detail links to. */
  writeGuards?: {
    update: AccessRequest;
    merge: AccessRequest;
    approve: AccessRequest;
    manual: AccessRequest;
  };
  /** The three guards of the staff notes section (Issue #1677). */
  noteGuards?: {
    read: AccessRequest;
    create: AccessRequest;
    delete: AccessRequest;
  };
  can: CrmLeadsCan;
}): Promise<LeadDetailData> {
  const { context, leadId, can, writeGuards, noteGuards } = input;
  const { tx, tenantId, me } = context;

  if (!isCrmLeadsEnabled()) return { enabled: false };

  if (leadId === null) return { enabled: true, found: false };

  // A lead outside the viewer's business scope is one answer with an unknown
  // id (ADR-0181 section 4), decided before the lead is read at all.
  if (!(await screenLeadVisible(context, CRM_LEADS_GUARDS.readLeads, leadId))) {
    return { enabled: true, found: false };
  }

  const lead = await fetchLeadView(tx, tenantId, leadId);

  // A lead of another tenant, an unknown id and a soft-deleted lead are one
  // answer: the screen lists live leads only.
  if (!lead || lead.deletedAt !== null) return { enabled: true, found: false };

  const pipeline = await fetchPipeline(tx, tenantId, lead.pipelineId);

  if (!pipeline) return { enabled: true, found: false };

  const { currentRevision, ...pipelineView } = pipeline;
  // No screen shows the downstream customer reference; do not hand it over.
  const { externalCustomerRef: _omitted, ...leadView } = lead;
  // An affordance of the notes section is offered only when the chokepoint
  // allows its permission AND the endpoint behind it would accept this lead's
  // scope too (ADR-0181); the text is read only behind `notes.read`.
  const mayNote = async (guard: AccessRequest): Promise<boolean> =>
    (await can(guard)) && (await screenLeadVisible(context, guard, leadId));
  const canReadNotes = noteGuards ? await mayNote(noteGuards.read) : false;
  const canAddNote = noteGuards ? await mayNote(noteGuards.create) : false;
  const canDeleteNote = noteGuards ? await mayNote(noteGuards.delete) : false;

  return {
    enabled: true,
    found: true,
    tenantEnabled: (await fetchSettings(tx, tenantId)).enabled,
    lead: leadView,
    history: await fetchLeadHistory(tx, tenantId, leadId),
    pipeline: pipelineView,
    revision: currentRevision,
    me,
    // An affordance is shown only when the chokepoint allows its permission
    // AND the endpoint behind it would accept this lead's scope too (ADR-0181).
    canMove:
      (await can(input.moveGuard)) &&
      (await screenLeadVisible(context, input.moveGuard, leadId)),
    canAssign:
      (await can(input.assignGuard)) &&
      (await screenLeadVisible(context, input.assignGuard, leadId)),
    canEdit: writeGuards
      ? (await can(writeGuards.update)) &&
        (await screenLeadVisible(context, writeGuards.update, leadId))
      : false,
    canMerge: writeGuards
      ? (await can(writeGuards.merge)) &&
        (await screenLeadVisible(context, writeGuards.merge, leadId))
      : false,
    canConvert: writeGuards
      ? ((await can(writeGuards.approve)) &&
          (await screenLeadVisible(context, writeGuards.approve, leadId))) ||
        ((await can(writeGuards.manual)) &&
          (await screenLeadVisible(context, writeGuards.manual, leadId)))
      : false,
    notes: canReadNotes ? await listLeadNotes(tx, tenantId, leadId) : null,
    canAddNote,
    canDeleteNote
  };
}

export type CrmSettingsData = {
  enabled: boolean;
  /** `null` when the deployment switch is off: nothing is read. */
  settings: CrmLeadsSettings | null;
  pipelines: PipelineView[];
  /** The pipeline whose catalogue is shown (the one in the URL, else the first). */
  selected: (PipelineView & { currentRevision: RevisionView }) | null;
};

/**
 * The settings screen's entry IS `pipelines.configure` (the permission of every
 * write on it), so there is no second `can()` probe here: it would only write a
 * second decision-log row for the decision the entry already made.
 */
export async function loadCrmSettings(input: {
  context: CrmLeadsBaseScreenContext;
  pipelineId: string | null;
}): Promise<CrmSettingsData> {
  const { tx, tenantId } = input.context;

  if (!isCrmLeadsEnabled()) {
    return { enabled: false, settings: null, pipelines: [], selected: null };
  }

  const pipelines = await listPipelines(tx, tenantId);
  const wanted =
    pipelines.find((pipeline) => pipeline.id === input.pipelineId) ??
    pipelines[0] ??
    null;

  return {
    enabled: true,
    settings: await fetchSettings(tx, tenantId),
    pipelines,
    selected: wanted ? await fetchPipeline(tx, tenantId, wanted.id) : null
  };
}
