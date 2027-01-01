/**
 * Pay rule sets and versions (Issue #958; `docs/awcms/hr-payroll.md` section 7.3):
 * the terms a tenant wrote for everybody. The repository ships none and judges
 * none. One person drafts and edits a version, another publishes it, and it never
 * changes afterwards.
 *
 * A publication names a decision for every affected run that is finalized by then. The
 * trigger of `sql/1381` compares the two under the lock of a finalization; what is
 * checked here first only gives the answer that says what is wrong. A run finalized
 * after the publication is not covered: that check belongs to the finalization (#960).
 *
 * No person who is paid and no amount of pay. An audit row carries a code and
 * numbers, never the terms, the citation or a reason.
 */
import {
  encodeKeysetCursor,
  utcMicrosecondTextSql,
  type KeysetCursor
} from "../../_shared/keyset-pagination";
import { recordAuditEvent } from "../../logging/application/audit-log";
import { HR_PAYROLL_MODULE_KEY } from "../domain/hr-payroll-permissions";
import {
  MAX_PAY_RULE_RUN_DECISIONS,
  type PayRuleDraftInput,
  type PayRuleEditInput,
  type PayRulePublicationInput,
  type PayRuleRunDecisionKind,
  type PayRuleSetInput
} from "../domain/hr-payroll-pay-rule-validation";
import {
  isPayRuleRounding,
  parsePayRuleTerms,
  type PayRuleBase,
  type PayRuleCalculationKind,
  type PayRuleElementKind,
  type PayRuleRounding,
  type PayRuleRoundingMode,
  type PayRuleSelectionBasis
} from "../domain/hr-payroll-pay-rules";
import { setPayrollActor, type PayrollActor } from "./hr-payroll-actor";

export const PAY_RULE_PAGE_SIZE = 50;

export type PayRuleSet = {
  id: string;
  code: string;
  selectionBasis: PayRuleSelectionBasis;
  /** `null` for a set created before `sql/1490`. */
  elementKind: PayRuleElementKind | null;
  elementCode: string | null;
  /** Of an `earning` set. `null` otherwise, and for a set from before `sql/1510`. */
  countsInGross: boolean | null;
  countsInTaxable: boolean | null;
  ruleBase: PayRuleBase | null;
  createdAt: string;
  createdBy: string;
  /** The open or confirmed retirement. A proposal retires nothing. */
  retirement: PayRuleSetRetirement | null;
};

export type PayRuleSetRetirement = {
  id: string;
  /** The first day on which the set no longer applies. */
  retiredFrom: string;
  reasonCode: string;
  status: "proposed" | "confirmed" | "withdrawn";
  requestedAt: string;
  requestedBy: string;
  confirmedAt: string | null;
  confirmedBy: string | null;
};

/** A version in a list: everything but its parameters, which can be long. */
export type PayRuleVersionSummary = {
  id: string;
  ruleSetId: string;
  /** Counts up per set. */
  version: number;
  /** Counts up per edit of the draft. */
  revision: number;
  calculationKind: PayRuleCalculationKind;
  baseRounding: PayRuleRounding | null;
  resultRounding: PayRuleRounding;
  effectiveFrom: string;
  /** EXCLUSIVE; `null` has no end. */
  effectiveTo: string | null;
  transitionNote: string | null;
  citation: string;
  status: "draft" | "published";
  /** SHA-256 over the terms, written at publication. */
  contentDigest: string | null;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
  publishedAt: string | null;
  publishedBy: string | null;
};

export type PayRuleVersionDetail = PayRuleVersionSummary & {
  parameters: Record<string, unknown>;
};

type SetRow = {
  id: string;
  code: string;
  selection_basis: PayRuleSelectionBasis;
  element_kind: PayRuleElementKind | null;
  element_code: string | null;
  counts_in_gross: boolean | null;
  counts_in_taxable: boolean | null;
  rule_base: PayRuleBase | null;
  created_at: Date;
  created_by: string;
};

export type RetirementRow = {
  id: string;
  retired_from: string;
  reason_code: string;
  status: PayRuleSetRetirement["status"];
  requested_at: Date;
  requested_by: string;
  confirmed_at: Date | null;
  confirmed_by: string | null;
};

export function toRetirement(row: RetirementRow): PayRuleSetRetirement {
  return {
    id: row.id,
    retiredFrom: row.retired_from,
    reasonCode: row.reason_code,
    status: row.status,
    requestedAt: row.requested_at.toISOString(),
    requestedBy: row.requested_by,
    confirmedAt: row.confirmed_at?.toISOString() ?? null,
    confirmedBy: row.confirmed_by
  };
}

type VersionRow = {
  id: string;
  rule_set_id: string;
  version: number;
  revision: number;
  calculation_kind: PayRuleCalculationKind;
  parameters: Record<string, unknown>;
  base_rounding_mode: PayRuleRoundingMode | null;
  base_rounding_unit: string | null;
  result_rounding_mode: PayRuleRoundingMode;
  result_rounding_unit: string;
  effective_from: string;
  effective_to: string | null;
  transition_note: string | null;
  citation: string;
  status: "draft" | "published";
  content_digest: string | null;
  created_at: Date;
  created_by: string;
  updated_at: Date;
  updated_by: string;
  published_at: Date | null;
  published_by: string | null;
};

const SET_COLUMNS = `id, code, selection_basis, element_kind, element_code,
  counts_in_gross, counts_in_taxable, rule_base, created_at, created_by`;

// A unit is stored with four decimals and answered without the trailing zeros.
const SUMMARY_COLUMNS = `id, rule_set_id, version, revision, calculation_kind,
  base_rounding_mode, trim_scale(base_rounding_unit)::text AS base_rounding_unit,
  result_rounding_mode, trim_scale(result_rounding_unit)::text AS result_rounding_unit,
  effective_from::text AS effective_from, effective_to::text AS effective_to,
  transition_note, citation, status, content_digest, created_at, created_by,
  updated_at, updated_by, published_at, published_by`;

const VERSION_COLUMNS = `${SUMMARY_COLUMNS}, parameters`;

function toSet(
  row: SetRow,
  retirement: PayRuleSetRetirement | null
): PayRuleSet {
  return {
    id: row.id,
    code: row.code,
    selectionBasis: row.selection_basis,
    elementKind: row.element_kind,
    elementCode: row.element_code,
    countsInGross: row.counts_in_gross,
    countsInTaxable: row.counts_in_taxable,
    ruleBase: row.rule_base,
    createdAt: row.created_at.toISOString(),
    createdBy: row.created_by,
    retirement
  };
}

function toSummary(row: Omit<VersionRow, "parameters">): PayRuleVersionSummary {
  return {
    id: row.id,
    ruleSetId: row.rule_set_id,
    version: row.version,
    revision: row.revision,
    calculationKind: row.calculation_kind,
    baseRounding:
      row.base_rounding_mode === null || row.base_rounding_unit === null
        ? null
        : { mode: row.base_rounding_mode, unit: row.base_rounding_unit },
    resultRounding: {
      mode: row.result_rounding_mode,
      unit: row.result_rounding_unit
    },
    effectiveFrom: row.effective_from,
    effectiveTo: row.effective_to,
    transitionNote: row.transition_note,
    citation: row.citation,
    status: row.status,
    contentDigest: row.content_digest,
    createdAt: row.created_at.toISOString(),
    createdBy: row.created_by,
    updatedAt: row.updated_at.toISOString(),
    updatedBy: row.updated_by,
    publishedAt: row.published_at?.toISOString() ?? null,
    publishedBy: row.published_by
  };
}

function toVersion(row: VersionRow): PayRuleVersionDetail {
  return { ...toSummary(row), parameters: row.parameters };
}

/** SQLSTATE of a refused statement. Bun.SQL carries it on `errno`. */
function sqlState(error: unknown): string | null {
  return error instanceof Bun.SQL.PostgresError ? String(error.errno) : null;
}

const UNIQUE_VIOLATION = "23505";
/** `program_limit_exceeded`: the limits of `sql/1381`. */
const LIMIT_EXCEEDED = "54000";

/** Newest first, keyset paginated. */
export async function listPayRuleSets(
  tx: Bun.SQL,
  tenantId: string,
  cursor?: KeysetCursor
): Promise<{ ruleSets: PayRuleSet[]; nextCursor: string | null }> {
  const cursorAt = cursor?.createdAt ?? null;
  const cursorId = cursor?.id ?? null;
  const rows = (await tx`
    SELECT s.id, s.code, s.selection_basis, s.element_kind, s.element_code,
           s.counts_in_gross, s.counts_in_taxable, s.rule_base, s.created_at,
           s.created_by,
           r.id AS retirement_id, r.retired_from::text AS retired_from,
           r.reason_code, r.status, r.requested_at, r.requested_by,
           r.confirmed_at, r.confirmed_by,
           ${tx.unsafe(utcMicrosecondTextSql("s.created_at"))} AS cursor_at
    FROM awcms_hr_pay_rule_sets s
    -- At most one, by the unique index of sql/1510.
    LEFT JOIN awcms_hr_pay_rule_set_retirements r
      ON r.tenant_id = s.tenant_id AND r.rule_set_id = s.id
     AND r.status <> 'withdrawn'
    WHERE s.tenant_id = ${tenantId}
      AND (${cursorAt}::timestamptz IS NULL
           OR (s.created_at, s.id) < (${cursorAt}::timestamptz, ${cursorId}::uuid))
    ORDER BY s.created_at DESC, s.id DESC
    LIMIT ${PAY_RULE_PAGE_SIZE}
  `) as (SetRow &
    Omit<RetirementRow, "id"> & {
      retirement_id: string | null;
      cursor_at: string;
    })[];
  const last = rows[rows.length - 1];

  return {
    ruleSets: rows.map((row) =>
      toSet(
        row,
        row.retirement_id === null
          ? null
          : toRetirement({ ...row, id: row.retirement_id })
      )
    ),
    nextCursor:
      rows.length === PAY_RULE_PAGE_SIZE && last
        ? encodeKeysetCursor(last.cursor_at, last.id)
        : null
  };
}

async function setCode(
  tx: Bun.SQL,
  tenantId: string,
  setId: string
): Promise<string | null> {
  const rows = (await tx`
    SELECT code FROM awcms_hr_pay_rule_sets
    WHERE tenant_id = ${tenantId} AND id = ${setId}
  `) as { code: string }[];

  return rows[0]?.code ?? null;
}

/** Newest first, keyset paginated, without parameters. Null: no such set. */
export async function listPayRuleVersions(
  tx: Bun.SQL,
  tenantId: string,
  setId: string,
  cursor?: KeysetCursor
): Promise<{
  versions: PayRuleVersionSummary[];
  nextCursor: string | null;
} | null> {
  if ((await setCode(tx, tenantId, setId)) === null) return null;

  const cursorAt = cursor?.createdAt ?? null;
  const cursorId = cursor?.id ?? null;
  const rows = (await tx`
    SELECT ${tx.unsafe(SUMMARY_COLUMNS)},
           ${tx.unsafe(utcMicrosecondTextSql("created_at"))} AS cursor_at
    FROM awcms_hr_pay_rule_versions
    WHERE tenant_id = ${tenantId} AND rule_set_id = ${setId}
      AND (${cursorAt}::timestamptz IS NULL
           OR (created_at, id) < (${cursorAt}::timestamptz, ${cursorId}::uuid))
    ORDER BY created_at DESC, id DESC
    LIMIT ${PAY_RULE_PAGE_SIZE}
  `) as (Omit<VersionRow, "parameters"> & { cursor_at: string })[];
  const last = rows[rows.length - 1];

  return {
    versions: rows.map(toSummary),
    nextCursor:
      rows.length === PAY_RULE_PAGE_SIZE && last
        ? encodeKeysetCursor(last.cursor_at, last.id)
        : null
  };
}

export async function getPayRuleVersion(
  tx: Bun.SQL,
  tenantId: string,
  setId: string,
  id: string
): Promise<PayRuleVersionDetail | null> {
  const rows = (await tx`
    SELECT ${tx.unsafe(VERSION_COLUMNS)}
    FROM awcms_hr_pay_rule_versions
    WHERE tenant_id = ${tenantId} AND rule_set_id = ${setId} AND id = ${id}
  `) as VersionRow[];

  return rows[0] ? toVersion(rows[0]) : null;
}

async function audit(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  event: "set.created" | "version.drafted" | "version.edited",
  resourceId: string,
  attributes: Record<string, string | number>
): Promise<void> {
  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: actor.actorTenantUserId,
    moduleKey: HR_PAYROLL_MODULE_KEY,
    action: `hr_payroll.pay_rule_${event}`,
    resourceType:
      event === "set.created"
        ? "payroll_pay_rule_set"
        : "payroll_pay_rule_version",
    resourceId,
    severity: "info",
    message: `Payroll pay rule ${event.replace(".", " ")}.`,
    attributes,
    correlationId: actor.correlationId
  });
}

export type CreatePayRuleSetResult =
  | { outcome: "ok"; ruleSet: PayRuleSet }
  | { outcome: "code_taken" }
  | { outcome: "limit_reached" }
  /** A `deduction` set needs a published type with evidence on the type. */
  | { outcome: "deduction_type_unusable" };

export async function createPayRuleSet(
  tx: Bun.TransactionSQL,
  tenantId: string,
  actor: PayrollActor,
  input: PayRuleSetInput
): Promise<CreatePayRuleSetResult> {
  await setPayrollActor(tx, actor.actorTenantUserId);

  // A rule cannot name evidence per line, so only a type that covers every use
  // counts. The type can be withdrawn later; a calculation has to ask again.
  if (input.elementKind === "deduction") {
    const types = (await tx`
      SELECT 1 FROM awcms_hr_payroll_deduction_types
      WHERE tenant_id = ${tenantId} AND code = ${input.elementCode}
        AND status = 'published' AND evidence_scope = 'type'
    `) as unknown[];

    if (types.length === 0) return { outcome: "deduction_type_unusable" };
  }

  let rows: SetRow[];

  try {
    // A savepoint: a refusal must not abort the transaction of the request.
    rows = (await tx.savepoint(
      (sp) => sp`
        INSERT INTO awcms_hr_pay_rule_sets
          (tenant_id, code, selection_basis, element_kind, element_code,
           counts_in_gross, counts_in_taxable, rule_base)
        VALUES (${tenantId}, ${input.code}, ${input.selectionBasis},
                ${input.elementKind}, ${input.elementCode},
                ${input.countsInGross}, ${input.countsInTaxable},
                ${input.ruleBase})
        RETURNING ${sp.unsafe(SET_COLUMNS)}
      `
    )) as SetRow[];
  } catch (error) {
    const state = sqlState(error);

    if (state === UNIQUE_VIOLATION) return { outcome: "code_taken" };
    if (state === LIMIT_EXCEEDED) return { outcome: "limit_reached" };

    throw error;
  }

  const ruleSet = toSet(rows[0]!, null);
  await audit(tx, tenantId, actor, "set.created", ruleSet.id, {
    code: ruleSet.code,
    elementKind: input.elementKind,
    elementCode: input.elementCode
  });

  return { outcome: "ok", ruleSet };
}

export type DraftPayRuleVersionResult =
  | { outcome: "ok"; version: PayRuleVersionDetail }
  | { outcome: "not_found" }
  | { outcome: "limit_reached" }
  | { outcome: "rule_base_required" }
  | { outcome: "set_retired" };

/** A confirmed retirement closes the set for drafts and publications (`sql/1510`). */
async function isRetired(
  tx: Bun.SQL,
  tenantId: string,
  setId: string
): Promise<boolean> {
  const rows = (await tx`
    SELECT 1 FROM awcms_hr_pay_rule_set_retirements
    WHERE tenant_id = ${tenantId} AND rule_set_id = ${setId}
      AND status = 'confirmed'
  `) as unknown[];

  return rows.length > 0;
}

/** A rule computed from a base needs the base of its set (`sql/1510`). */
async function lacksRuleBase(
  tx: Bun.SQL,
  tenantId: string,
  setId: string,
  kind: PayRuleCalculationKind
): Promise<boolean> {
  if (kind === "fixed") return false;

  const rows = (await tx`
    SELECT 1 FROM awcms_hr_pay_rule_sets
    WHERE tenant_id = ${tenantId} AND id = ${setId}
      AND element_kind <> 'earning' AND rule_base IS NULL
  `) as unknown[];

  return rows.length > 0;
}

export async function draftPayRuleVersion(
  tx: Bun.TransactionSQL,
  tenantId: string,
  actor: PayrollActor,
  setId: string,
  draft: PayRuleDraftInput
): Promise<DraftPayRuleVersionResult> {
  // A set is never deleted, so what is found here stays.
  const code = await setCode(tx, tenantId, setId);

  if (code === null) return { outcome: "not_found" };
  if (await isRetired(tx, tenantId, setId)) return { outcome: "set_retired" };
  if (await lacksRuleBase(tx, tenantId, setId, draft.kind)) {
    return { outcome: "rule_base_required" };
  }

  await setPayrollActor(tx, actor.actorTenantUserId);

  let rows: VersionRow[];

  try {
    rows = (await tx.savepoint(
      (sp) => sp`
        INSERT INTO awcms_hr_pay_rule_versions
          (tenant_id, rule_set_id, calculation_kind, parameters,
           base_rounding_mode, base_rounding_unit, result_rounding_mode,
           result_rounding_unit, effective_from, effective_to, transition_note,
           citation)
        VALUES (${tenantId}, ${setId}, ${draft.kind}, ${draft.parameters}::jsonb,
                ${draft.baseRounding?.mode ?? null},
                ${draft.baseRounding?.unit ?? null}::numeric,
                ${draft.resultRounding.mode},
                ${draft.resultRounding.unit}::numeric,
                ${draft.effectiveFrom}::date, ${draft.effectiveTo}::date,
                ${draft.transitionNote}, ${draft.citation})
        RETURNING ${sp.unsafe(VERSION_COLUMNS)}
      `
    )) as VersionRow[];
  } catch (error) {
    if (sqlState(error) === LIMIT_EXCEEDED) return { outcome: "limit_reached" };

    throw error;
  }

  const version = toVersion(rows[0]!);
  await audit(tx, tenantId, actor, "version.drafted", version.id, {
    code,
    version: version.version,
    revision: version.revision
  });

  return { outcome: "ok", version };
}

/** Why a version cannot be edited or published as it was asked. */
export type PayRuleVersionRefusal =
  | { outcome: "not_found" }
  | { outcome: "already_published" }
  | { outcome: "stale_revision"; revision: number };

export type EditPayRuleVersionResult =
  | { outcome: "ok"; version: PayRuleVersionDetail }
  | { outcome: "not_author" }
  | { outcome: "rule_base_required" }
  | { outcome: "set_retired" }
  | PayRuleVersionRefusal;

/** Replaces the terms of a draft. Only its author does that. */
export async function editPayRuleVersion(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  setId: string,
  id: string,
  input: PayRuleEditInput
): Promise<EditPayRuleVersionResult> {
  await setPayrollActor(tx, actor.actorTenantUserId);

  const found = (await tx`
    SELECT v.status, v.revision, s.code,
           awcms_hr_pay_rule_same_person(
             v.tenant_id, ${actor.actorTenantUserId}::uuid, v.created_by) AS own
    FROM awcms_hr_pay_rule_versions v
    JOIN awcms_hr_pay_rule_sets s
      ON s.tenant_id = v.tenant_id AND s.id = v.rule_set_id
    WHERE v.tenant_id = ${tenantId} AND v.rule_set_id = ${setId} AND v.id = ${id}
    FOR UPDATE OF v
  `) as {
    status: "draft" | "published";
    revision: number;
    code: string;
    own: boolean;
  }[];
  const current = found[0];

  if (!current) return { outcome: "not_found" };
  if (current.status !== "draft") return { outcome: "already_published" };
  if (!current.own) return { outcome: "not_author" };
  if (current.revision !== input.revision) {
    return { outcome: "stale_revision", revision: current.revision };
  }

  const { draft } = input;

  if (await isRetired(tx, tenantId, setId)) return { outcome: "set_retired" };
  if (await lacksRuleBase(tx, tenantId, setId, draft.kind)) {
    return { outcome: "rule_base_required" };
  }

  const rows = (await tx`
    UPDATE awcms_hr_pay_rule_versions
    SET calculation_kind = ${draft.kind},
        parameters = ${draft.parameters}::jsonb,
        base_rounding_mode = ${draft.baseRounding?.mode ?? null},
        base_rounding_unit = ${draft.baseRounding?.unit ?? null}::numeric,
        result_rounding_mode = ${draft.resultRounding.mode},
        result_rounding_unit = ${draft.resultRounding.unit}::numeric,
        effective_from = ${draft.effectiveFrom}::date,
        effective_to = ${draft.effectiveTo}::date,
        transition_note = ${draft.transitionNote},
        citation = ${draft.citation}
    WHERE tenant_id = ${tenantId} AND id = ${id}
    RETURNING ${tx.unsafe(VERSION_COLUMNS)}
  `) as VersionRow[];
  const version = toVersion(rows[0]!);
  await audit(tx, tenantId, actor, "version.edited", version.id, {
    code: current.code,
    version: version.version,
    revision: version.revision
  });

  return { outcome: "ok", version };
}

/** A finalized or paid run that a version affects: no person and no amount. */
export type PayRuleAffectedRun = {
  runId: string;
  periodId: string;
  periodKey: string;
  status: string;
};

export type PayRuleAffectedRuns = {
  /** At most `MAX_PAY_RULE_RUN_DECISIONS` of them; `total` counts all. */
  runs: PayRuleAffectedRun[];
  total: number;
};

/** What a draft affects now, read by the function its publication is held to. */
async function readAffectedRuns(
  tx: Bun.SQL,
  tenantId: string,
  version: { ruleSetId: string; effectiveFrom: string }
): Promise<PayRuleAffectedRuns> {
  const rows = (await tx`
    SELECT a.run_id, a.period_id, p.period_key, a.run_status,
           count(*) OVER ()::integer AS total
    FROM awcms_hr_pay_rule_sets s
    CROSS JOIN LATERAL awcms_hr_payroll_rule_affected_runs(
      s.tenant_id, s.selection_basis, ${version.effectiveFrom}::date) a
    JOIN awcms_hr_payroll_periods p
      ON p.tenant_id = s.tenant_id AND p.id = a.period_id
    WHERE s.tenant_id = ${tenantId} AND s.id = ${version.ruleSetId}
    ORDER BY p.starts_on, a.run_id
    LIMIT ${MAX_PAY_RULE_RUN_DECISIONS}
  `) as {
    run_id: string;
    period_id: string;
    period_key: string;
    run_status: string;
    total: number;
  }[];

  return {
    runs: rows.map((row) => ({
      runId: row.run_id,
      periodId: row.period_id,
      periodKey: row.period_key,
      status: row.run_status
    })),
    total: rows[0]?.total ?? 0
  };
}

export type RecordedRunDecision = PayRuleAffectedRun & {
  decision: PayRuleRunDecisionKind;
  reason: string;
  decidedAt: string;
  decidedBy: string;
};

export type PayRuleRunImpact = {
  versionId: string;
  status: "draft" | "published";
  revision: number;
  /** Of a draft: the runs its publication has to decide on. */
  affectedRuns: PayRuleAffectedRun[];
  affectedRunCount: number;
  /** Of a published version: what was decided. */
  decisions: RecordedRunDecision[];
};

/** The runs to decide on before a publication, or the decisions after it. */
export async function getPayRuleRunImpact(
  tx: Bun.SQL,
  tenantId: string,
  setId: string,
  id: string
): Promise<PayRuleRunImpact | null> {
  const version = await getPayRuleVersion(tx, tenantId, setId, id);

  if (!version) return null;

  const head = {
    versionId: version.id,
    status: version.status,
    revision: version.revision
  };

  if (version.status === "draft") {
    const affected = await readAffectedRuns(tx, tenantId, version);

    return {
      ...head,
      affectedRuns: affected.runs,
      affectedRunCount: affected.total,
      decisions: []
    };
  }

  const rows = (await tx`
    SELECT d.run_id, r.period_id, p.period_key, r.status,
           d.correction_decision, d.correction_reason, d.decided_at, d.decided_by
    FROM awcms_hr_payroll_rule_run_decisions d
    JOIN awcms_hr_payroll_runs r
      ON r.tenant_id = d.tenant_id AND r.id = d.run_id
    JOIN awcms_hr_payroll_periods p
      ON p.tenant_id = r.tenant_id AND p.id = r.period_id
    WHERE d.tenant_id = ${tenantId} AND d.rule_version_id = ${id}
    ORDER BY p.starts_on, d.run_id
  `) as {
    run_id: string;
    period_id: string;
    period_key: string;
    status: string;
    correction_decision: PayRuleRunDecisionKind;
    correction_reason: string;
    decided_at: Date;
    decided_by: string;
  }[];

  return {
    ...head,
    affectedRuns: [],
    affectedRunCount: rows.length,
    decisions: rows.map((row) => ({
      runId: row.run_id,
      periodId: row.period_id,
      periodKey: row.period_key,
      status: row.status,
      decision: row.correction_decision,
      reason: row.correction_reason,
      decidedAt: row.decided_at.toISOString(),
      decidedBy: row.decided_by
    }))
  };
}

export type PublishPayRuleVersionResult =
  | { outcome: "ok"; version: PayRuleVersionDetail }
  | { outcome: "own_draft" }
  /** The engine cannot read the stored terms. */
  | { outcome: "terms_invalid" }
  /** A draft from before `sql/1510` on a set that names no base. */
  | { outcome: "rule_base_required" }
  | { outcome: "set_retired" }
  /** The decisions are not exactly the affected runs. */
  | { outcome: "decisions_mismatch"; affected: PayRuleAffectedRuns }
  | PayRuleVersionRefusal;

/** What refuses this publication as things are, or null. */
async function publicationRefusal(
  tx: Bun.SQL,
  tenantId: string,
  actor: PayrollActor,
  setId: string,
  id: string,
  input: PayRulePublicationInput
): Promise<Exclude<PublishPayRuleVersionResult, { outcome: "ok" }> | null> {
  const version = await getPayRuleVersion(tx, tenantId, setId, id);

  if (!version) return { outcome: "not_found" };
  if (version.status !== "draft") return { outcome: "already_published" };

  const own = (await tx`
    SELECT awcms_hr_pay_rule_same_person(
             ${tenantId}::uuid, ${actor.actorTenantUserId}::uuid,
             ${version.createdBy}::uuid)
           OR awcms_hr_pay_rule_same_person(
             ${tenantId}::uuid, ${actor.actorTenantUserId}::uuid,
             ${version.updatedBy}::uuid) AS own
  `) as { own: boolean }[];

  if (own[0]!.own) return { outcome: "own_draft" };
  if (version.revision !== input.revision) {
    return { outcome: "stale_revision", revision: version.revision };
  }

  if (
    !parsePayRuleTerms(version.calculationKind, version.parameters).valid ||
    !isPayRuleRounding(version.resultRounding) ||
    (version.baseRounding !== null && !isPayRuleRounding(version.baseRounding))
  ) {
    return { outcome: "terms_invalid" };
  }

  if (await isRetired(tx, tenantId, setId)) return { outcome: "set_retired" };
  if (await lacksRuleBase(tx, tenantId, setId, version.calculationKind)) {
    return { outcome: "rule_base_required" };
  }

  const affected = await readAffectedRuns(tx, tenantId, version);
  const decided = new Set(input.decisions.map((item) => item.runId));

  return affected.total === decided.size &&
    affected.runs.every((run) => decided.has(run.runId))
    ? null
    : { outcome: "decisions_mismatch", affected };
}

/** States the triggers of `sql/1240` and `sql/1381` refuse a publication with. */
const REFUSED_BY_TRIGGER: readonly (string | null)[] = [
  "55000",
  "23503",
  UNIQUE_VIOLATION,
  "23514"
];

/**
 * Puts a draft into force with its decisions, in one statement. No lock is taken
 * here: the trigger takes the runs before the payroll lock of the tenant, and
 * taking the payroll lock first would be a deadlock with a reversal.
 */
export async function publishPayRuleVersion(
  tx: Bun.TransactionSQL,
  tenantId: string,
  actor: PayrollActor,
  setId: string,
  id: string,
  input: PayRulePublicationInput
): Promise<PublishPayRuleVersionResult> {
  await setPayrollActor(tx, actor.actorTenantUserId);

  const refusal = () =>
    publicationRefusal(tx, tenantId, actor, setId, id, input);
  const before = await refusal();

  if (before) return before;

  const decisions = input.decisions.map((item) => ({
    run_id: item.runId,
    decision: item.decision,
    reason: item.reason
  }));

  try {
    await tx.savepoint(
      (sp) => sp`
        INSERT INTO awcms_hr_payroll_rule_publications
          (tenant_id, rule_version_id, draft_revision, run_decisions)
        VALUES (${tenantId}, ${id}, ${input.revision}, ${decisions}::jsonb)
      `
    );
  } catch (error) {
    // Something changed between the check and the lock: say what it is now.
    const after = REFUSED_BY_TRIGGER.includes(sqlState(error))
      ? await refusal()
      : null;

    if (after) return after;

    throw error;
  }

  const version = (await getPayRuleVersion(tx, tenantId, setId, id))!;
  const reversals = input.decisions.filter(
    (item) => item.decision === "correct_by_reversal"
  ).length;

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId: actor.actorTenantUserId,
    moduleKey: HR_PAYROLL_MODULE_KEY,
    action: "hr_payroll.pay_rule_version.published",
    resourceType: "payroll_pay_rule_version",
    resourceId: version.id,
    severity: "warning",
    message: "Payroll pay rule version published.",
    attributes: {
      code: (await setCode(tx, tenantId, setId))!,
      version: version.version,
      revision: version.revision,
      affectedRuns: decisions.length,
      correctByReversal: reversals
    },
    correlationId: actor.correlationId
  });

  return { outcome: "ok", version };
}
