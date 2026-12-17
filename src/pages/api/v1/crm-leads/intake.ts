import { fail } from "../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import { createLead } from "../../../../modules/crm-leads/application/lead-directory";
import {
  leadScopeActorFor,
  leadVisible,
  pipelineVisible
} from "../../../../modules/crm-leads/application/lead-scope";
import {
  auditCrmLeads,
  emitContext,
  machineIntakeRateLimit,
  machineIntakeRefusal,
  prepareMutation,
  requireRings,
  runIdempotent,
  tenantDisabledResponse
} from "../../../../modules/crm-leads/application/route-support";
import {
  CRM_LEADS_GUARDS,
  MACHINE_INTAKE_REQUEST_SCOPE
} from "../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  validateMachineIntake,
  type MachineIntakeInput
} from "../../../../modules/crm-leads/domain/crm-leads-validation";

/**
 * `POST /api/v1/crm-leads/intake` (Issue #1685, ADR-0153 section 4) — lead
 * intake by an INTEGRATION: a machine credential and no person. The ONE
 * `crm_leads` write a machine credential may reach; every other mutation
 * refuses one (`mutationRefusal`, pinned for the whole route tree by
 * `tests/crm-leads-machine-intake.test.ts`).
 *
 * What makes it narrower than `POST /leads`:
 *
 *  - machine credentials ONLY (`MACHINE_CREDENTIAL_REQUIRED` for a session);
 *  - the source kind is `api`, fixed by the route (the body cannot name one),
 *    `source.externalEventId` is required (a machine retries), and there is no
 *    `ownerTenantUserId` (an integration does not assign a colleague);
 *  - its own idempotency scope and a per-credential request budget (`429`);
 *  - the answer carries only `{id, duplicate}`: no display name, no contact
 *    point, not even a masked one (the credential holds `leads.create`, which is
 *    not a right to read).
 *
 * The credential's authority is the intersection of its service account's grants
 * and its own allow-list, as for every machine credential (ADR-0049), and as a
 * WRITE credential it must also name `create`, a CIDR allow-list and a lifetime
 * of at most 30 days (ADR-0092). The service account may be confined to a
 * business scope: the pipeline's scope must then be covered (ADR-0181), decided
 * BEFORE the idempotent runner and with the very answer an unknown pipeline gets.
 */
export const POST = defineTenantRoute<{
  idempotencyKey: string;
  input: MachineIntakeInput;
}>({
  workClass: "interactive",
  machineWrite: {
    admit:
      "the one route a machine credential is meant to write: lead intake for integrations (Issue #1685, ADR-0092)"
  },
  prepare: ({ request }) =>
    prepareMutation(request, (raw) => validateMachineIntake(raw)),
  authorize: CRM_LEADS_GUARDS.createLeads,
  handler: async (context) => {
    const refused = machineIntakeRefusal(context.auth);

    if (refused) return refused;

    const { tx, tenantId, auth, prepared } = context;
    const limited = await machineIntakeRateLimit(tenantId, context.tokenHash);

    if (limited) return limited;

    const tenantOff = await tenantDisabledResponse(tx, tenantId);

    if (tenantOff) return tenantOff;

    const rings = requireRings();

    if (rings instanceof Response) return rings;

    const actor = auth.context.tenantUserId;
    const scopeActor = leadScopeActorFor(context);
    // The source key is namespaced by the RECORDING service account: the body
    // names no channel account, so one integration can neither pre-claim nor
    // collide with another's event ids (Issue #1685, audit MEDIUM-1).
    const input: MachineIntakeInput = {
      ...prepared.input,
      source: { ...prepared.input.source, channelAccountId: actor }
    };

    // The pipeline's scope must be covered by the service account (ADR-0181
    // section 4), decided BEFORE the idempotent runner and answered like an
    // unknown pipeline, so neither a refusal nor a replay says that it exists.
    if (
      !(await pipelineVisible(
        scopeActor,
        CRM_LEADS_GUARDS.createLeads,
        input.pipelineId
      ))
    ) {
      return fail(422, "PIPELINE_NOT_FOUND", "Pipeline not found.");
    }

    return runIdempotent(
      tx,
      tenantId,
      MACHINE_INTAKE_REQUEST_SCOPE,
      prepared.idempotencyKey,
      actor,
      input,
      async () => {
        const result = await createLead(
          tx,
          tenantId,
          actor,
          input,
          rings,
          emitContext(context, prepared.idempotencyKey),
          // No owner is ever named by an intake, so this is never asked.
          async () => false
        );

        switch (result.outcome) {
          case "pipeline_not_found":
            return fail(422, "PIPELINE_NOT_FOUND", "Pipeline not found.");
          case "pipeline_archived":
            return fail(409, "PIPELINE_ARCHIVED", "The pipeline is archived.");
          case "owner_not_found":
            // Unreachable (no owner is accepted); refused like an unknown owner.
            return fail(
              422,
              "OWNER_NOT_FOUND",
              "The owner is not an active user of this tenant."
            );
          case "duplicate":
            // The residual signal "this source event key exists" is accepted
            // (ADR-0181 section 4). A lead the service account may not reach is
            // ONE uniform `409` with no id and no lead data.
            if (
              !(await leadVisible(
                scopeActor,
                CRM_LEADS_GUARDS.createLeads,
                result.leadId
              ))
            ) {
              return fail(
                409,
                "SOURCE_EVENT_ALREADY_RECORDED",
                "This source event was already recorded."
              );
            }

            return {
              status: 200,
              body: { id: result.leadId, duplicate: true }
            };
          case "created":
            break;
        }

        await auditCrmLeads(context, {
          action: "crm_leads.lead.create",
          resourceType: "crm_leads_lead",
          resourceId: result.lead.id,
          severity: "info",
          message: "Lead created by a machine credential.",
          attributes: {
            pipelineId: result.lead.pipelineId,
            stageKey: result.lead.stageKey,
            sourceKind: "api",
            contactPointCount: result.lead.contactPoints.length,
            // Not named "credential": the audit redactor masks such a key. The
            // credential itself is in the decision log (`machine_credential_id`).
            intake: "machine",
            // The credential that acted (the audit redactor masks any key that
            // contains the word credential, so it is named by what it is).
            integrationId: context.auth.context.machineCredentialId ?? null
          }
        });

        return { status: 201, body: { id: result.lead.id, duplicate: false } };
      }
    );
  }
});
