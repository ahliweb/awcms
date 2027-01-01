/** What the routes that retire a pay rule set share (Issue #960). */
import { fail } from "../../_shared/api-response";
import {
  validatePayRuleRetirementStep,
  type PayRuleRetirementStepInput
} from "../domain/hr-payroll-pay-rule-validation";
import {
  asUuid,
  badId,
  readIdempotencyKey,
  readValidatedBody
} from "./hr-payroll-route-support";
import type { RetirementRefusal } from "./hr-payroll-pay-calculation-store";

export type RetirementStepPrepared = {
  setId: string;
  idempotencyKey: string;
  input: PayRuleRetirementStepInput;
};

/** `prepare` of confirm and withdraw: the set, an `Idempotency-Key` and the proposal. */
export async function prepareRetirementStep(context: {
  request: Request;
  params: Record<string, string | undefined>;
}): Promise<RetirementStepPrepared | Response> {
  const setId = asUuid(context.params.id);

  if (!setId) return badId();

  const idempotencyKey = readIdempotencyKey(context.request);

  if (idempotencyKey instanceof Response) return idempotencyKey;

  const input = await readValidatedBody(
    context.request,
    validatePayRuleRetirementStep
  );

  return input instanceof Response ? input : { setId, idempotencyKey, input };
}

/** One spelling per refusal. */
export function retirementRefusal(refusal: RetirementRefusal): Response {
  switch (refusal.outcome) {
    case "not_found":
      return fail(
        404,
        "RESOURCE_NOT_FOUND",
        "Pay rule set or retirement not found."
      );
    case "already_retiring":
      return fail(
        409,
        "PAY_RULE_SET_RETIREMENT_EXISTS",
        "This set already has an open or confirmed retirement."
      );
    case "limit_reached":
      return fail(
        409,
        "PAY_RULE_LIMIT_REACHED",
        "You proposed the retirement of this set 5 times in 24 hours. Try later, or another holder of the permission proposes it."
      );
    case "invalid_state":
      return fail(
        409,
        "PAY_RULE_SET_RETIREMENT_INVALID_STATE",
        `This retirement is already ${refusal.status}.`
      );
    case "own_proposal":
      return fail(
        403,
        "RETIRE_OWN_PROPOSAL_FORBIDDEN",
        "The person who proposed a retirement cannot confirm it."
      );
    case "used_by_finalized_run":
      return fail(
        409,
        "PAY_RULE_SET_USED_AFTER_DATE",
        "A finalized or paid run from this date on used the set. Choose a later date."
      );
  }
}
