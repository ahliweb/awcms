import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { resolveModuleAvailability } from "../../../../../modules/identity-access/application/auth-context";
import { requiredEntitlementForModule } from "../../../../../modules/identity-access/domain/entitlement";
import { permissionKey } from "../../../../../modules/identity-access/domain/access-control";
import { checkMfaEnrolmentRequirement } from "../../../../../modules/identity-access/application/mfa-enrolment-gate";
import { MFA_ENROLMENT_REQUIRED_CODE } from "../../../../../modules/identity-access/domain/mfa-enrolment-refusal";
import { telegramBotSourcePortAdapter } from "../../../../../modules/telegram-engagement/application/telegram-bot-source-port-adapter";
import { websiteSourcePortAdapter } from "../../../../../modules/website-engagement/application/website-source-port-adapter";
import {
  listIntakeRules,
  upsertIntakeRule
} from "../../../../../modules/crm-leads/application/intake-rule-directory";
import {
  leadScopeActorFor,
  refuseUnlessTenantWide
} from "../../../../../modules/crm-leads/application/lead-scope";
import {
  auditCrmLeads,
  disabledResponse,
  mutationRefusal,
  prepareMutation,
  runIdempotent,
  versionConflict
} from "../../../../../modules/crm-leads/application/route-support";
import { CRM_LEADS_GUARDS } from "../../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  validateUpsertIntakeRule,
  type UpsertIntakeRuleInput
} from "../../../../../modules/crm-leads/domain/crm-leads-validation";

/**
 * `GET /api/v1/crm-leads/intake-rules` (Issue #1674, O8) — the tenant's intake
 * rules (at most 200, one per website source or Telegram bot). Configuration like the
 * pipeline catalogue: it holds no lead, so it needs `leads.read` and is not
 * narrowed by business scope (ADR-0181 section 8).
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: CRM_LEADS_GUARDS.readLeads,
  handler: async (context) => {
    const disabled = disabledResponse();

    if (disabled) return disabled;

    return ok({ items: await listIntakeRules(context.tx, context.tenantId) });
  }
});

/**
 * `PUT /api/v1/crm-leads/intake-rules` — create or change the rule of ONE
 * source: a website source (`website_form`: the kinds `lead`, `contact`; never
 * `interaction`) or a customer Telegram bot (`inbound_message`: the kind
 * `message` only). The pipeline its events become leads in, the legal basis the
 * controller states, and whether it is ON. A new rule is OFF unless it says otherwise, and an enabled
 * rule must state a basis other than `not_stated` (`400`; the database CHECKs it
 * too). Changing an existing rule needs its `expectedVersion` (`409
 * VERSION_CONFLICT`). High-risk (`pipelines.configure`): `Idempotency-Key`,
 * audited at `warning`, a person only, and TENANT-WIDE callers only (a caller
 * confined by business scope is `403 ACCESS_DENIED`, before anything is read and
 * before the runner, like every configuration write).
 */
export const PUT = defineTenantRoute<{
  idempotencyKey: string;
  input: UpsertIntakeRuleInput;
}>({
  workClass: "interactive",
  prepare: ({ request }) =>
    prepareMutation(request, (raw) => validateUpsertIntakeRule(raw)),
  authorize: CRM_LEADS_GUARDS.configurePipelines,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    const confined = await refuseUnlessTenantWide(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.configurePipelines
    );

    if (confined) return confined;

    const { tx, tenantId, auth, prepared } = context;
    const actor = auth.context.tenantUserId;

    return runIdempotent(
      tx,
      tenantId,
      "crm_leads_intake_rule_upsert",
      prepared.idempotencyKey,
      actor,
      prepared.input,
      async () => {
        // Issue #1943 (owner decision 2026-12-10): turning a rule ON, or
        // changing its legal basis, needs an enrolled MFA factor, the mechanism
        // `anonymize` uses (`checkMfaEnrolmentRequirement`, the chokepoint's own
        // decision) applied CONDITIONALLY: the permission itself is not flagged,
        // because every other edit stays available. The key is forced into the
        // required set for this one check, so the refusal text, the machine
        // credential rule and the "enrolment unavailable" fail-closed case are
        // exactly the chokepoint's. Whether THIS write needs it is decided in
        // the writer, under the row lock.
        const guard = CRM_LEADS_GUARDS.configurePipelines;
        const key = permissionKey(
          guard.moduleKey,
          guard.activityCode,
          guard.action
        );
        const mfaRefusal = await checkMfaEnrolmentRequirement(
          tx,
          tenantId,
          auth.context,
          key,
          {
            requiredKeys: new Set([key]),
            viaMachineCredential: auth.context.viaMachineCredential === true
          }
        );
        // The `website_source` capability is optional (ADR-0153 L12): with
        // website_engagement off or unentitled for this tenant no source can
        // be verified, so creating or enabling a rule is refused (fail closed,
        // `422 WEBSITE_SOURCE_NOT_FOUND`); switching a rule OFF still works.
        const { listModules } = await import("../../../../../modules/index");
        const sourceModule = await resolveModuleAvailability(
          tx,
          tenantId,
          "website_engagement",
          requiredEntitlementForModule("website_engagement", listModules()),
          new Date()
        );
        const websiteSourcesAvailable =
          sourceModule.enabled && sourceModule.entitlementHeld;
        // Issue #1674: the same for an `inbound_message` rule and the
        // `telegram_bot_source` capability of telegram_engagement (optional,
        // fail closed, `422 TELEGRAM_BOT_NOT_FOUND`).
        const telegramModule = await resolveModuleAvailability(
          tx,
          tenantId,
          "telegram_engagement",
          requiredEntitlementForModule("telegram_engagement", listModules()),
          new Date()
        );
        const telegramBotsAvailable =
          telegramModule.enabled && telegramModule.entitlementHeld;
        const result = await upsertIntakeRule(
          tx,
          tenantId,
          actor,
          prepared.input,
          {
            websiteSources: websiteSourcesAvailable
              ? websiteSourcePortAdapter
              : null,
            telegramBots: telegramBotsAvailable
              ? telegramBotSourcePortAdapter
              : null,
            mfaRefused: mfaRefusal !== null
          }
        );

        switch (result.outcome) {
          case "source_not_found":
            return prepared.input.sourceKind === "inbound_message"
              ? fail(422, "TELEGRAM_BOT_NOT_FOUND", "Telegram bot not found.")
              : fail(
                  422,
                  "WEBSITE_SOURCE_NOT_FOUND",
                  "Website source not found."
                );
          case "mfa_required": {
            // The refusal is a security event of its own: the audit row names
            // the source and why the factor was needed, never a value.
            await auditCrmLeads(context, {
              action: "crm_leads.intake_rule.mfa_refused",
              resourceType: "crm_leads_intake_rule",
              resourceId: null,
              severity: "warning",
              message:
                "Intake rule change refused: an enrolled MFA factor is required.",
              attributes: {
                sourceKind: prepared.input.sourceKind,
                sourceRef: prepared.input.sourceRef,
                trigger: result.trigger,
                reason: mfaRefusal?.reason ?? null
              }
            });

            return fail(
              403,
              MFA_ENROLMENT_REQUIRED_CODE,
              mfaRefusal?.message ??
                "This action requires an enrolled multi-factor authentication factor.",
              {},
              { reason: mfaRefusal?.reason ?? "not_enrolled" }
            );
          }
          case "pipeline_not_found":
            return fail(422, "PIPELINE_NOT_FOUND", "Pipeline not found.");
          case "pipeline_archived":
            return fail(409, "PIPELINE_ARCHIVED", "The pipeline is archived.");
          case "version_conflict":
            return result.currentVersion === null
              ? fail(
                  409,
                  "VERSION_CONFLICT",
                  "The resource changed since it was read; re-read it and retry."
                )
              : versionConflict(result.currentVersion);
          default:
            break;
        }

        await auditCrmLeads(context, {
          action: "crm_leads.intake_rule.upsert",
          resourceType: "crm_leads_intake_rule",
          resourceId: result.rule.id,
          severity: "warning",
          message:
            result.outcome === "created"
              ? "Intake rule created."
              : "Intake rule changed.",
          attributes: {
            sourceKind: result.rule.sourceKind,
            sourceRef: result.rule.sourceRef,
            pipelineId: result.rule.pipelineId,
            kinds: result.rule.kinds,
            legalBasis: result.rule.legalBasis,
            enabled: result.rule.enabled,
            wasEnabled: result.previous?.enabled ?? false,
            version: result.rule.version
          }
        });

        return {
          status: result.outcome === "created" ? 201 : 200,
          body: { ...result.rule }
        };
      }
    );
  }
});
