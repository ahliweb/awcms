import { fail, ok } from "../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import {
  leadScopeActorFor,
  refuseUnlessTenantWide
} from "../../../../modules/crm-leads/application/lead-scope";
import {
  auditCrmLeads,
  disabledResponse,
  mutationRefusal,
  prepareMutation,
  runIdempotent
} from "../../../../modules/crm-leads/application/route-support";
import {
  fetchSettings,
  updateSettings
} from "../../../../modules/crm-leads/application/settings-directory";
import { checkMfaEnrolmentRequirement } from "../../../../modules/identity-access/application/mfa-enrolment-gate";
import { permissionKey } from "../../../../modules/identity-access/domain/access-control";
import { MFA_ENROLMENT_REQUIRED_CODE } from "../../../../modules/identity-access/domain/mfa-enrolment-refusal";
import { CRM_LEADS_GUARDS } from "../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  validateSettingsPatch,
  type SettingsPatch
} from "../../../../modules/crm-leads/domain/crm-leads-validation";

/**
 * `GET /api/v1/crm-leads/settings` (Issue #1166) — the tenant switch and the
 * merge-undo window. A tenant that never set them is OFF.
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: CRM_LEADS_GUARDS.readLeads,
  handler: async (context) => {
    const disabled = disabledResponse();

    if (disabled) return disabled;

    return ok(await fetchSettings(context.tx, context.tenantId));
  }
});

/**
 * `PATCH /api/v1/crm-leads/settings` — switch the module on or off for this
 * tenant and set the merge-undo window (1-720 hours). High-risk (`configure`):
 * `Idempotency-Key`, audited at `warning` with the previous and new values.
 *
 * `retentionConvertedIdentityMonths` (Issue #2338) makes the daily sweep erase
 * the names of customers for the WHOLE tenant, so it is refused to a caller
 * confined to a part of it, and switching it on or shortening it needs an
 * enrolled MFA factor (the conditional check of the intake rules, Issue #1943).
 */
export const PATCH = defineTenantRoute<{
  idempotencyKey: string;
  input: SettingsPatch;
}>({
  workClass: "interactive",
  prepare: ({ request }) => prepareMutation(request, validateSettingsPatch),
  authorize: CRM_LEADS_GUARDS.configurePipelines,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    const { tx, tenantId, auth, prepared } = context;
    const actor = auth.context.tenantUserId;

    if (prepared.input.retentionConvertedIdentityMonths !== undefined) {
      const confined = await refuseUnlessTenantWide(
        leadScopeActorFor(context),
        CRM_LEADS_GUARDS.configurePipelines
      );

      if (confined) return confined;
    }

    return runIdempotent(
      tx,
      tenantId,
      "crm_leads_settings_patch",
      prepared.idempotencyKey,
      actor,
      prepared.input,
      async () => {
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
        const result = await updateSettings(
          tx,
          tenantId,
          actor,
          prepared.input,
          mfaRefusal !== null
        );

        if (result.outcome === "mfa_required") {
          await auditCrmLeads(context, {
            action: "crm_leads.settings.mfa_refused",
            resourceType: "crm_leads_settings",
            resourceId: null,
            severity: "warning",
            message:
              "Retention change refused: an enrolled MFA factor is required.",
            attributes: {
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

        const { previous, current } = result;

        await auditCrmLeads(context, {
          action: "crm_leads.settings.configure",
          resourceType: "crm_leads_settings",
          resourceId: null,
          severity: "warning",
          message: "Lead pipeline settings changed.",
          attributes: {
            previousEnabled: previous.enabled,
            enabled: current.enabled,
            previousMergeUndoHours: previous.mergeUndoHours,
            mergeUndoHours: current.mergeUndoHours,
            previousRetentionConvertedIdentityMonths:
              previous.retentionConvertedIdentityMonths,
            retentionConvertedIdentityMonths:
              current.retentionConvertedIdentityMonths
          }
        });

        return { status: 200, body: current };
      }
    );
  }
});
