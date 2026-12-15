/**
 * The tenant's website-form intake rules (Issue #1674, O8, sql/720): which
 * pipeline a website source's submissions become leads in, which submission
 * kinds, under which legal basis, and whether the rule is ON (it is OFF by
 * default). The database function `awcms_crm_lead_website_intake` reads the same
 * rows; this module is the only writer.
 *
 * A rule is switched off, never deleted. Changing an existing one needs its
 * `expectedVersion` (optimistic concurrency); a new one must not carry one.
 */
import type { LegalBasis } from "../domain/crm-leads-constants";
import type { UpsertIntakeRuleInput } from "../domain/crm-leads-validation";
import { fetchPipeline } from "./pipeline-directory";

type Sql = Bun.SQL;

export type IntakeRuleView = {
  id: string;
  sourceKind: "website_form";
  sourceRef: string;
  pipelineId: string;
  kinds: string[];
  legalBasis: LegalBasis;
  enabled: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
};

type Row = {
  id: string;
  source_kind: "website_form";
  source_ref: string;
  pipeline_id: string;
  kinds: string[];
  legal_basis: LegalBasis;
  enabled: boolean;
  version: number;
  created_at: Date;
  updated_at: Date;
};

function view(row: Row): IntakeRuleView {
  return {
    id: row.id,
    sourceKind: row.source_kind,
    sourceRef: row.source_ref,
    pipelineId: row.pipeline_id,
    kinds: row.kinds,
    legalBasis: row.legal_basis,
    enabled: row.enabled,
    version: Number(row.version),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString()
  };
}

/** At most 200: one rule per website source of a tenant. */
export const MAX_INTAKE_RULES_LISTED = 200;

export async function listIntakeRules(
  tx: Sql,
  tenantId: string
): Promise<IntakeRuleView[]> {
  const rows = (await tx`
    SELECT id, source_kind, source_ref, pipeline_id, kinds, legal_basis,
           enabled, version, created_at, updated_at
    FROM awcms_crm_lead_intake_rules
    WHERE tenant_id = ${tenantId}
    ORDER BY created_at, id
    LIMIT ${MAX_INTAKE_RULES_LISTED}
  `) as Row[];

  return rows.map(view);
}

export type UpsertIntakeRuleResult =
  | {
      outcome: "created" | "updated";
      rule: IntakeRuleView;
      previous: IntakeRuleView | null;
    }
  | { outcome: "pipeline_not_found" }
  | { outcome: "pipeline_archived" }
  | { outcome: "version_conflict"; currentVersion: number | null };

export async function upsertIntakeRule(
  tx: Sql,
  tenantId: string,
  actor: string,
  input: UpsertIntakeRuleInput
): Promise<UpsertIntakeRuleResult> {
  const pipeline = await fetchPipeline(tx, tenantId, input.pipelineId, "share");

  if (!pipeline) return { outcome: "pipeline_not_found" };

  // Pointing a rule at an archived pipeline would switch intake on into a
  // pipeline that cannot take a lead (the function answers pipeline_unavailable).
  if (pipeline.status !== "active") return { outcome: "pipeline_archived" };

  const kinds = `{${input.kinds.join(",")}}`;

  await tx`
    SELECT pg_advisory_xact_lock(hashtextextended(${`crm_leads:intake_rule:${tenantId}:${input.sourceKind}:${input.sourceRef}`}, 0))
  `;

  const existing = (await tx`
    SELECT id, source_kind, source_ref, pipeline_id, kinds, legal_basis,
           enabled, version, created_at, updated_at
    FROM awcms_crm_lead_intake_rules
    WHERE tenant_id = ${tenantId} AND source_kind = ${input.sourceKind}
      AND source_ref = ${input.sourceRef}
    FOR UPDATE
  `) as Row[];

  if (existing.length === 0) {
    if (input.expectedVersion !== null) {
      return { outcome: "version_conflict", currentVersion: null };
    }

    const created = (await tx`
      INSERT INTO awcms_crm_lead_intake_rules
        (tenant_id, source_kind, source_ref, pipeline_id, kinds, legal_basis,
         enabled, created_by, updated_by)
      VALUES (${tenantId}, ${input.sourceKind}, ${input.sourceRef},
              ${input.pipelineId}, ${kinds}::text[], ${input.legalBasis},
              ${input.enabled}, ${actor}, ${actor})
      RETURNING id, source_kind, source_ref, pipeline_id, kinds, legal_basis,
                enabled, version, created_at, updated_at
    `) as Row[];

    return { outcome: "created", rule: view(created[0]!), previous: null };
  }

  const current = existing[0]!;

  if (input.expectedVersion !== Number(current.version)) {
    return {
      outcome: "version_conflict",
      currentVersion: Number(current.version)
    };
  }

  const updated = (await tx`
    UPDATE awcms_crm_lead_intake_rules
    SET pipeline_id = ${input.pipelineId}, kinds = ${kinds}::text[],
        legal_basis = ${input.legalBasis}, enabled = ${input.enabled},
        version = version + 1, updated_at = now(), updated_by = ${actor}
    WHERE tenant_id = ${tenantId} AND id = ${current.id}
    RETURNING id, source_kind, source_ref, pipeline_id, kinds, legal_basis,
              enabled, version, created_at, updated_at
  `) as Row[];

  return {
    outcome: "updated",
    rule: view(updated[0]!),
    previous: view(current)
  };
}
