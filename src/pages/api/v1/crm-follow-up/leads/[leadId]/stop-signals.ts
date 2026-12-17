import { ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  asUuid,
  auditCrmFollowUp,
  badId,
  disabledResponse,
  mutationRefusal,
  notFound,
  prepareMutation,
  runIdempotent,
  tenantDisabledResponse
} from "../../../../../../modules/crm-follow-up/application/route-support";
import { createCrmLeadScopePort } from "../../../../../../modules/crm-leads/application/crm-lead-scope-port-adapter";
import { refuseUnlessLeadStopVisible } from "../../../../../../modules/crm-follow-up/application/follow-up-scope";
import { createCrmLeadPortAdapter } from "../../../../../../modules/crm-leads/application/crm-lead-port-adapter";
import { listStopSignals } from "../../../../../../modules/crm-follow-up/application/task-directory";
import { recordStopSignal } from "../../../../../../modules/crm-follow-up/application/task-engine";
import { CRM_FOLLOW_UP_GUARDS } from "../../../../../../modules/crm-follow-up/domain/crm-follow-up-constants";
import {
  validateStopSignal,
  type StopSignalInput
} from "../../../../../../modules/crm-follow-up/domain/crm-follow-up-validation";

/**
 * `GET /api/v1/crm-follow-up/leads/{leadId}/stop-signals` (Issue #1165) — the
 * lead's stop signals, oldest first. A TENANT-WIDE caller keeps the original
 * contract: an unknown lead id answers an empty list (this module holds no
 * lead copy, so it cannot tell "no such lead" from "no stop", and the stop
 * signals of a purged lead stay readable by those who may see everything).
 * A CONFINED caller (ADR-0183 sections 3 and 4, Owner decision 5) must cover the
 * lead's pipeline: a lead that is uncovered, of a tenant-wide pipeline or
 * missing answers the SAME `404`, so a non-empty list can never prove that a
 * lead of another brand exists or tell why it stopped; a covered lead without a
 * signal answers `200` with an empty list.
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: CRM_FOLLOW_UP_GUARDS.readTasks,
  handler: async (context) => {
    const disabled = disabledResponse();

    if (disabled) return disabled;

    const leadId = asUuid(context.params.leadId);

    if (!leadId) return badId("leadId");

    const refusedScope = await refuseUnlessLeadStopVisible(
      createCrmLeadScopePort(context),
      CRM_FOLLOW_UP_GUARDS.readTasks,
      leadId
    );

    if (refusedScope) return refusedScope;

    return ok({
      items: await listStopSignals(context.tx, context.tenantId, leadId)
    });
  }
});

/**
 * `POST /api/v1/crm-follow-up/leads/{leadId}/stop-signals` (Issue #1165,
 * ADR-0159 section 5) — record that follow-up must STOP for this lead
 * (`reply_received`, `consent_withdrawn`, `sender_blocked`, `manual`; the
 * `converted`, `lost` and `merged` kinds come from lead events only). Cancels
 * every open or escalated task of the lead and their pending notices, and no
 * task is created for the lead afterwards. The answer reports how many notices
 * had ALREADY been handed to the e-mail outbox (never claimed to be recalled).
 * The lead must exist in this tenant (`404`), and a CONFINED caller must cover
 * its pipeline (ADR-0183 section 4): an uncovered lead answers the same `404` as
 * a missing one BEFORE anything is written, so a stranger can no longer cancel
 * another brand's open tasks and pending notices. A kind already recorded for the
 * lead adds nothing (`replayed: true`). High-risk: `Idempotency-Key`, audited
 * at warning.
 */
export const POST = defineTenantRoute<{
  idempotencyKey: string;
  input: StopSignalInput;
}>({
  workClass: "interactive",
  machineWrite: {
    admit:
      "the handler refuses machine credentials with INTERACTIVE_SESSION_REQUIRED (mutationRefusal, documented in OpenAPI); a guard-level refuse would change that code (owner decision, #2184)"
  },
  prepare: ({ request }) => prepareMutation(request, validateStopSignal),
  authorize: CRM_FOLLOW_UP_GUARDS.createStopSignals,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    const leadId = asUuid(context.params.leadId);

    if (!leadId) return badId("leadId");

    const { tx, tenantId, auth, prepared } = context;
    const tenantOff = await tenantDisabledResponse(tx, tenantId);

    if (tenantOff) return tenantOff;

    // The scope decision comes first, for every caller, and before the
    // idempotent runner below (ADR-0183 section 4).
    const refusedScope = await refuseUnlessLeadStopVisible(
      createCrmLeadScopePort(context),
      CRM_FOLLOW_UP_GUARDS.createStopSignals,
      leadId
    );

    if (refusedScope) return refusedScope;

    // The lead must exist in THIS tenant (audit of PR #1266, LOW-4); an id
    // from another tenant or no lead at all answers the same uniform 404.
    // Read through crm_leads' own port (ids and a status only, no PII).
    if (
      !(await createCrmLeadPortAdapter().readLeadState(tx, tenantId, leadId))
    ) {
      return notFound("Lead");
    }

    const actor = auth.context.tenantUserId;

    return runIdempotent(
      tx,
      tenantId,
      "crm_follow_up_stop_signal",
      prepared.idempotencyKey,
      actor,
      {
        leadId,
        kind: prepared.input.kind,
        occurredAt: prepared.input.occurredAt?.toISOString() ?? null
      },
      async () => {
        const result = await recordStopSignal(tx, tenantId, {
          leadId,
          kind: prepared.input.kind,
          source: "staff",
          sourceEventId: null,
          recordedBy: actor,
          occurredAt: prepared.input.occurredAt ?? context.now
        });

        await auditCrmFollowUp(context, {
          action: "crm_follow_up.stop_signal.create",
          resourceType: "crm_follow_up_lead",
          resourceId: leadId,
          severity: "warning",
          message: "Follow-up stop signal recorded.",
          attributes: {
            kind: prepared.input.kind,
            cancelledTasks: result.cancelledTaskIds.length,
            cancelledNotifications: result.cancelledNotifications,
            alreadyEnqueuedNotifications: result.alreadyEnqueuedNotifications
          }
        });

        return {
          status: 201,
          body: {
            signalId: result.signalId,
            replayed: result.replayed,
            leadId,
            kind: prepared.input.kind,
            cancelledTaskIds: result.cancelledTaskIds,
            cancelledNotifications: result.cancelledNotifications,
            alreadyEnqueuedNotifications: result.alreadyEnqueuedNotifications
          }
        };
      }
    );
  }
});
