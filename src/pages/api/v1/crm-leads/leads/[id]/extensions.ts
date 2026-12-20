import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  listLeadExtensions,
  setLeadExtensions
} from "../../../../../../modules/crm-leads/application/extension-directory";
import {
  fetchLeadScope,
  leadScopeActorFor,
  refuseUnlessLeadVisible
} from "../../../../../../modules/crm-leads/application/lead-scope";
import {
  asUuid,
  auditCrmLeads,
  badId,
  disabledResponse,
  leadWriteRefusalResponse,
  mutationRefusal,
  notFound,
  prepareMutation,
  runIdempotent,
  tenantDisabledResponse
} from "../../../../../../modules/crm-leads/application/route-support";
import { CRM_LEADS_GUARDS } from "../../../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  validateSetExtensionValues,
  type SetExtensionValuesInput
} from "../../../../../../modules/crm-leads/domain/crm-leads-validation";

/**
 * `GET /api/v1/crm-leads/leads/{id}/extensions` (Issue #1679) — the typed
 * extension values set on one lead, by key (a cleared value is absent). Needs
 * `leads.read`. A lead outside the caller's business scope is the same uniform
 * `404` as a lead that does not exist (ADR-0181).
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: CRM_LEADS_GUARDS.readLeads,
  handler: async (context) => {
    const disabled = disabledResponse();

    if (disabled) return disabled;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    const scopeRefusal = await refuseUnlessLeadVisible(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.readLeads,
      id
    );

    if (scopeRefusal) return scopeRefusal;

    const lead = await fetchLeadScope(context.tx, context.tenantId, id);

    if (!lead.found) return notFound("Lead");

    return ok({
      items: await listLeadExtensions(context.tx, context.tenantId, id)
    });
  }
});

/**
 * `PUT /api/v1/crm-leads/leads/{id}/extensions` — set (or, with `null`, clear)
 * values by field key, all or nothing. Every key must name an ACTIVE declaration
 * (`422 EXTENSION_FIELD_NOT_FOUND`) and every value must fit it
 * (`422 EXTENSION_VALUE_INVALID`, naming the key and a closed reason, never the
 * value). Needs an open lead, the tenant switch on, `leads.update` and an
 * `Idempotency-Key`. The business scope is decided BEFORE the idempotent runner,
 * so a replay of a caller who lost the scope answers the `404`. The answer and
 * the audit row carry field keys and a count, never a value.
 */
export const PUT = defineTenantRoute<{
  idempotencyKey: string;
  input: SetExtensionValuesInput;
}>({
  workClass: "interactive",
  machineWrite: {
    admit:
      "the handler refuses machine credentials with INTERACTIVE_SESSION_REQUIRED (mutationRefusal, documented in OpenAPI); a guard-level refuse would change that code (owner decision, #2184)"
  },
  prepare: ({ request }) =>
    prepareMutation(request, validateSetExtensionValues),
  authorize: CRM_LEADS_GUARDS.updateLeads,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    const scopeRefusal = await refuseUnlessLeadVisible(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.updateLeads,
      id
    );

    if (scopeRefusal) return scopeRefusal;

    const { tx, tenantId, auth, prepared } = context;
    const tenantOff = await tenantDisabledResponse(tx, tenantId);

    if (tenantOff) return tenantOff;

    const actor = auth.context.tenantUserId;

    return runIdempotent(
      tx,
      tenantId,
      "crm_leads_lead_extensions_set",
      prepared.idempotencyKey,
      actor,
      { id, ...prepared.input },
      async () => {
        const result = await setLeadExtensions(
          tx,
          tenantId,
          actor,
          id,
          prepared.input.values
        );

        switch (result.outcome) {
          case "field_not_found":
            return fail(
              422,
              "EXTENSION_FIELD_NOT_FOUND",
              "A key does not name an active extension field of this tenant."
            );
          case "value_invalid":
            return fail(
              422,
              "EXTENSION_VALUE_INVALID",
              "A value does not fit its extension field.",
              {},
              { key: result.key, reason: result.reason }
            );
          case "set":
            break;
          default:
            return leadWriteRefusalResponse(result)!;
        }

        await auditCrmLeads(context, {
          action: "crm_leads.lead_extensions.set",
          resourceType: "crm_leads_lead",
          resourceId: id,
          severity: "info",
          message: "Typed extension values set on a lead.",
          attributes: { keys: result.keys, cleared: result.cleared }
        });

        return {
          status: 200,
          body: { leadId: id, keys: result.keys, cleared: result.cleared }
        };
      }
    );
  }
});
