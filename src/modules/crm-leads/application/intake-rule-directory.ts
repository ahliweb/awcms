/**
 * The tenant's intake rules (Issue #1674, O8, sql/720 and sql/945): which
 * pipeline a source's events become leads in, which kinds, under which legal
 * basis, and whether the rule is ON (it is OFF by default). A source is a website
 * source (`website_form`, submission kinds `lead` / `contact`) or a customer
 * Telegram bot (`inbound_message`, the kind `message`). The database functions
 * `awcms_crm_lead_website_intake` and `awcms_crm_lead_inbound_intake` read the
 * same rows; this module is the only writer.
 *
 * A rule is switched off, never deleted. Changing an existing one needs its
 * `expectedVersion` (optimistic concurrency); a new one must not carry one.
 */
import type { TelegramBotSourcePort } from "../../_shared/ports/telegram-bot-source-port";
import type { WebsiteSourcePort } from "../../_shared/ports/website-source-port";
import type {
  IntakeRuleSourceKind,
  LegalBasis
} from "../domain/crm-leads-constants";
import type { UpsertIntakeRuleInput } from "../domain/crm-leads-validation";
import { fetchPipeline } from "./pipeline-directory";

type Sql = Bun.SQL;

export type IntakeRuleView = {
  id: string;
  sourceKind: IntakeRuleSourceKind;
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
  source_kind: IntakeRuleSourceKind;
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

/** At most 200: one rule per source (website source or Telegram bot) of a tenant. */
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
  | { outcome: "source_not_found" }
  | { outcome: "mfa_required"; trigger: IntakeRuleMfaTrigger }
  | { outcome: "version_conflict"; currentVersion: number | null };

/** Why a write needed an enrolled MFA factor (Issue #1943). */
export type IntakeRuleMfaTrigger = "enable" | "legal_basis_change";

/**
 * Whether this write needs the caller to hold an enrolled MFA factor (Issue
 * #1943, owner decision 2026-12-10): turning a rule ON (it starts creating
 * leads from personal data) or changing the legal basis it states. Every other
 * edit (kinds, pipeline, switching OFF, a no-op) does not. `previous` is `null`
 * for a new rule, which counts as "was off, basis not stated".
 *
 * Pure, so the rule is testable without a database.
 */
export function intakeRuleMfaTrigger(
  previous: Pick<IntakeRuleView, "enabled" | "legalBasis"> | null,
  next: Pick<UpsertIntakeRuleInput, "enabled" | "legalBasis">
): IntakeRuleMfaTrigger | null {
  if (next.enabled && !(previous?.enabled ?? false)) return "enable";

  if (previous && previous.legalBasis !== next.legalBasis) {
    return "legal_basis_change";
  }

  // A brand-new rule that states a basis while OFF changes nothing in force;
  // it has to be enabled (and so pass the gate) before it creates a lead.
  return null;
}

/**
 * What the writer needs besides the database (Issues #1943 and #1674): the
 * source ports and the caller's MFA verdict, computed by the route (`null` =
 * satisfied; otherwise the refusal to answer when the write needs the factor).
 */
export type UpsertIntakeRuleDeps = {
  /**
   * `null` when `website_engagement` is unavailable for the tenant (the
   * capability is optional: the lead module works without it). Fails closed:
   * with no port, no source can be shown to exist.
   */
  websiteSources: WebsiteSourcePort | null;
  /**
   * The same for an `inbound_message` rule and `telegram_engagement`. Absent or
   * `null` fails closed exactly like `websiteSources`.
   */
  telegramBots?: TelegramBotSourcePort | null;
  mfaRefused: boolean;
};

/** Fail closed: an absent port (website_engagement unavailable) verifies nothing. */
export async function websiteSourceVerified(
  port: WebsiteSourcePort | null,
  tx: Sql,
  tenantId: string,
  sourceId: string
): Promise<boolean> {
  if (port === null) return false;

  return port.websiteSourceExists(tx, { tenantId, sourceId });
}

/** Fail closed: an absent port (telegram_engagement unavailable) verifies nothing. */
export async function telegramBotVerified(
  port: TelegramBotSourcePort | null | undefined,
  tx: Sql,
  tenantId: string,
  accountId: string
): Promise<boolean> {
  if (!port) return false;

  return port.telegramBotExists(tx, { tenantId, accountId });
}

export async function upsertIntakeRule(
  tx: Sql,
  tenantId: string,
  actor: string,
  input: UpsertIntakeRuleInput,
  deps: UpsertIntakeRuleDeps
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

  // The MFA gate is decided here, under the row lock, from the row as it
  // stands, so a concurrent change cannot slip a basis change past the check
  // the route made before it read anything.
  const requireMfa = (previous: IntakeRuleView | null) => {
    const trigger = intakeRuleMfaTrigger(previous, input);

    return trigger !== null && deps.mfaRefused ? trigger : null;
  };

  // A source that is not (or no longer) this tenant's cannot be switched ON,
  // and a rule cannot be created for it; switching an existing rule OFF stays
  // possible so a rule left behind by a deleted source can always be cleaned.
  // Which port answers depends on the kind of the source.
  const sourceMustExist = existing.length === 0 || input.enabled;

  if (
    sourceMustExist &&
    !(input.sourceKind === "inbound_message"
      ? await telegramBotVerified(
          deps.telegramBots,
          tx,
          tenantId,
          input.sourceRef
        )
      : await websiteSourceVerified(
          deps.websiteSources,
          tx,
          tenantId,
          input.sourceRef
        ))
  ) {
    return { outcome: "source_not_found" };
  }

  if (existing.length === 0) {
    if (input.expectedVersion !== null) {
      return { outcome: "version_conflict", currentVersion: null };
    }

    const createTrigger = requireMfa(null);

    if (createTrigger) {
      return { outcome: "mfa_required", trigger: createTrigger };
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

  const updateTrigger = requireMfa(view(current));

  if (updateTrigger) {
    return { outcome: "mfa_required", trigger: updateTrigger };
  }

  // `enabled_at` restarts in the database trigger (sql/1000) when the legal
  // basis, the kinds or the pipeline of an ENABLED rule change, so a pending
  // submission is never turned into a lead under values it was not received
  // under.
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
