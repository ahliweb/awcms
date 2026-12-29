import { fail } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { processingRestrictionPortAdapter } from "../../../../../../modules/data-lifecycle/application/processing-restriction-port-adapter";
import {
  commissionCaller,
  refuseUnlessEmploymentCovered
} from "../../../../../../modules/hr-commission/application/commission-scope";
import { restrictionRefusal } from "../../../../../../modules/hr-commission/application/hr-commission-accrual-route-support";
import {
  decideRestrictionHold,
  employmentOfRestrictionHold,
  type DecideRestrictionHoldInput
} from "../../../../../../modules/hr-commission/application/hr-commission-restriction";
import {
  asUuid,
  badId,
  readIdempotencyKey,
  readValidatedBody,
  runIdempotent
} from "../../../../../../modules/hr-commission/application/hr-commission-route-support";
import { HR_COMMISSION_GUARDS } from "../../../../../../modules/hr-commission/domain/hr-commission-permissions";
import { validateRestrictionDecision } from "../../../../../../modules/hr-commission/domain/hr-commission-restriction";

type Prepared = {
  id: string;
  idempotencyKey: string;
  input: DecideRestrictionHoldInput;
};

const SCOPE = "hr_commission_restriction_decide";

const notFound = () =>
  fail(404, "RESOURCE_NOT_FOUND", "Waiting commission step not found.");

/**
 * `POST /api/v1/hr-commission/restriction-holds/{id}/decide` — an approver lets
 * one waiting step go on (`proceed`) or leaves it (`leave`), with a reason and a
 * legal ground (Issue #2462, ADR-0203). It takes no step itself and never lifts
 * the restriction. Nobody decides a step of their own commission. High-risk,
 * audited with ids and the legal ground, idempotent.
 */
export const POST = defineTenantRoute<Prepared>({
  workClass: "interactive",
  prepare: async ({ request, params }) => {
    const id = asUuid(params.id);

    if (!id) {
      return badId();
    }

    const idempotencyKey = readIdempotencyKey(request);

    if (idempotencyKey instanceof Response) {
      return idempotencyKey;
    }

    const input = await readValidatedBody(request, validateRestrictionDecision);

    return input instanceof Response ? input : { id, idempotencyKey, input };
  },
  authorize: HR_COMMISSION_GUARDS.accruals.approve,
  handler: async (context) => {
    const { tx, tenantId, auth, prepared, locals } = context;
    const employmentId = await employmentOfRestrictionHold(
      tx,
      tenantId,
      prepared.id
    );

    if (employmentId === null) return notFound();

    // Another office is the answer of a missing one.
    const refused = await refuseUnlessEmploymentCovered(
      commissionCaller(context),
      HR_COMMISSION_GUARDS.accruals.approve,
      employmentId
    );

    if (refused) return notFound();

    return runIdempotent(
      tx,
      tenantId,
      SCOPE,
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      { id: prepared.id, ...prepared.input },
      async () => {
        const result = await decideRestrictionHold(
          tx,
          tenantId,
          prepared.id,
          auth.context.tenantUserId,
          prepared.input,
          processingRestrictionPortAdapter,
          locals.correlationId
        );

        switch (result.outcome) {
          case "not_found":
            return notFound();
          case "already_decided":
            return fail(
              409,
              "RESTRICTION_HOLD_DECIDED",
              "This step was already decided."
            );
          case "nothing_waits":
            return fail(
              409,
              "RESTRICTION_HOLD_CLOSED",
              "Nothing waits here any more: the step was taken or the restriction ended."
            );
          case "own_commission":
            return fail(
              403,
              "DECIDE_OWN_COMMISSION_FORBIDDEN",
              "Nobody decides a step of their own commission; a second person must."
            );
          case "restriction_unknown":
            return restrictionRefusal(result);
          case "ok":
            return {
              status: 200,
              body: {
                id: result.holdId,
                step: result.step,
                decision: result.decision
              }
            };
        }
      }
    );
  }
});
