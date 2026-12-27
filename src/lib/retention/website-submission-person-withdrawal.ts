/**
 * The withdrawal of a form submission by a PERSON (Issue #2355), as its route
 * calls it. The legal-hold guard is bound here, so the route cannot forget it
 * or replace it.
 *
 * Why this lives in `src/lib`: see `manual-purge-legal-hold.ts`.
 */
import { legalHoldGuardPortAdapter } from "../../modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import {
  withdrawSubmission,
  type WithdrawResult
} from "../../modules/website-engagement/application/submission-directory";

type WithdrawArguments = Parameters<typeof withdrawSubmission>;

export function withdrawSubmissionAsPerson(
  tx: WithdrawArguments[0],
  tenantId: string,
  actor: string,
  submissionId: string,
  reason: WithdrawArguments[4],
  correlationId: string | undefined
): Promise<WithdrawResult> {
  return withdrawSubmission(
    tx,
    tenantId,
    actor,
    submissionId,
    reason,
    correlationId,
    legalHoldGuardPortAdapter
  );
}
