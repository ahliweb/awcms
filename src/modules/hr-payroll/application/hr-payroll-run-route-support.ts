/** What the routes that write a payroll run share (Issue #960): input and refusals. */
import { fail } from "../../_shared/api-response";
import { validateRunStep } from "../domain/hr-payroll-validation";
import {
  asUuid,
  badId,
  readIdempotencyKey,
  readValidatedBody
} from "./hr-payroll-route-support";
import type {
  RunRefusal,
  RunRefusalReason
} from "./hr-payroll-run-lifecycle-store";

export type RunStepPrepared = {
  id: string;
  idempotencyKey: string;
  calculationRevision: number;
};

/** `prepare` of approve, finalize and pay: an id, an `Idempotency-Key` and a revision. */
export async function prepareRunStep(context: {
  request: Request;
  params: Record<string, string | undefined>;
}): Promise<RunStepPrepared | Response> {
  const id = asUuid(context.params.id);

  if (!id) return badId();

  const idempotencyKey = readIdempotencyKey(context.request);

  if (idempotencyKey instanceof Response) return idempotencyKey;

  const input = await readValidatedBody(context.request, validateRunStep);

  return input instanceof Response ? input : { id, idempotencyKey, ...input };
}

const REFUSALS: Record<RunRefusalReason, [403 | 404 | 409, string, string]> = {
  period_not_found: [404, "PERIOD_NOT_FOUND", "Payroll period not found."],
  period_not_open: [
    409,
    "PERIOD_NOT_OPEN",
    "This period is locked or voided. Use an open period, or create the next one first."
  ],
  period_before_original: [
    409,
    "PERIOD_BEFORE_ORIGINAL",
    "A reversal belongs to the period of the original run or to a later one."
  ],
  own_pay: [
    403,
    "OWN_PAY_FORBIDDEN",
    "Nobody calculates, approves, finalizes, pays or reverses a run that pays them, or cancels its reversal."
  ],
  preparer: [
    403,
    "RUN_PREPARER_FORBIDDEN",
    "The person who calculated this run or wrote or removed one of its lines cannot take this step."
  ],
  reversal_requester: [
    403,
    "REVERSAL_REQUESTER_FORBIDDEN",
    "The person who asked for a reversal cannot calculate or approve it."
  ],
  original_payer: [
    403,
    "ORIGINAL_PAYER_FORBIDDEN",
    "The person who paid a run cannot ask for, approve or cancel its reversal."
  ],
  approver_pays: [
    403,
    "RUN_APPROVER_FORBIDDEN",
    "The person who approved a run cannot pay it."
  ],
  finalizer_pays: [
    403,
    "RUN_FINALIZER_FORBIDDEN",
    "The person who finalized a run cannot pay it in strict mode."
  ],
  stale_revision: [
    409,
    "RUN_REVISION_STALE",
    "The run was calculated again after it was read. Read it again."
  ],
  changed_after_calculation: [
    409,
    "RUN_CHANGED_AFTER_CALCULATION",
    "The lines are no longer the ones that were calculated. Calculate the run again."
  ],
  payout_account_changed: [
    409,
    "RUN_PAYOUT_ACCOUNT_CHANGED",
    "A payout account of an employee this run pays changed after the approval. Only if no money was sent: cancel an approved run or reverse a finalized one, then calculate and approve a new run. If money was already sent, do neither, or it is paid twice."
  ],
  deduction_type_withdrawn: [
    409,
    "DEDUCTION_TYPE_WITHDRAWN",
    "A line uses a deduction type that was withdrawn."
  ],
  recovery_problem: [
    409,
    "RUN_DEDUCTIONS_NOT_ALLOWED",
    "The deductions or the recovery of an overpayment in this run break a limit. Correct the lines and calculate the run again."
  ],
  reversal_open: [
    409,
    "RUN_REVERSAL_OPEN",
    "A reversal of this run was already requested."
  ],
  reversal_canceler: [
    403,
    "REVERSAL_CANCELER_FORBIDDEN",
    "The person who canceled a reversal of a run cannot record its payment."
  ],
  calculation_not_available: [
    409,
    "RUN_CALCULATION_NOT_AVAILABLE",
    "Only a regular run and a reversal are calculated. An off-cycle run is not."
  ],
  other_regular_run: [
    409,
    "RUN_OTHER_REGULAR_RUN",
    "Another regular run of this period is calculated or further. Cancel it, or do not calculate this one."
  ],
  replacement_not_built: [
    409,
    "RUN_REPLACEMENT_NOT_BUILT",
    "A paid run of this period was reversed. The replacement run that sets its claims off is not built yet."
  ],
  calculation_limit: [
    409,
    "RUN_CALCULATION_LIMIT",
    "This run was calculated as often as a run may be. Cancel it and create a new one."
  ],
  run_too_large: [
    409,
    "RUN_TOO_LARGE",
    "This run is larger than one calculation can hold."
  ],
  restriction_unknown: [
    409,
    "PROCESSING_RESTRICTION_UNKNOWN",
    "Whether the processing of a person in this run is restricted could not be answered. Try again."
  ],
  processing_restricted: [
    409,
    "RUN_PROCESSING_RESTRICTED",
    "The processing of a person in this run is restricted now. Calculate a draft or calculated run again; cancel an approved one."
  ],
  processing_restricted_payment: [
    409,
    "RUN_PROCESSING_RESTRICTED",
    "The processing of a person in this run is restricted now, so the payment is not recorded. If the money was already sent, do not reverse the run to get past this: a reversal can lead to paying twice. Leave it finalized and take the restriction to whoever decides it."
  ],
  calculation_record_missing: [
    409,
    "RUN_CALCULATION_RECORD_MISSING",
    "This run has no record of its current calculation. Calculate a calculated run again; cancel an approved one."
  ],
  period_not_one_month: [
    409,
    "RUN_PERIOD_NOT_ONE_MONTH",
    "A regular run needs a period of exactly one month. Void this period while it has no run, and create it again."
  ],
  inputs_changed: [
    409,
    "RUN_INPUTS_CHANGED",
    "People, dates, terms, compensation or pay settings changed after the calculation. Calculate a calculated run again; cancel an approved one."
  ],
  open_findings: [
    409,
    "RUN_FINDINGS_OPEN",
    "The calculation of this run has open findings. Resolve them and calculate it again."
  ],
  rules_changed: [
    409,
    "RUN_RULES_CHANGED",
    "The pay rules changed after the calculation. Calculate a calculated run again; cancel an approved one."
  ],
  reversal_not_paid: [
    409,
    "RUN_INVALID_STATE",
    "A reversal moves no money, so it ends when it is finalized."
  ]
};

/** One spelling per refusal, for every route that writes a run. */
export function runRefusal(refusal: RunRefusal): Response {
  switch (refusal.outcome) {
    case "not_found":
      return fail(404, "RESOURCE_NOT_FOUND", "Payroll run not found.");
    case "invalid_state":
      return fail(
        409,
        "RUN_INVALID_STATE",
        `This step is not possible for this run: it is ${refusal.status}.`
      );
    case "refused":
      return fail(...REFUSALS[refusal.reason]);
  }
}
