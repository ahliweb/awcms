/**
 * One spelling per refusal for the payout account routes (Issue #959), and the key
 * rings they need.
 */
import { log } from "../../../lib/logging/logger";
import type { IdentifierRings } from "../../../lib/security/identifier-protection";
import { resolvePayoutAccountRings } from "../../../lib/security/payout-account-rings";
import { fail } from "../../_shared/api-response";
import { getMfaStatus } from "../../identity-access/application/mfa";
import { requireStepUp } from "../../identity-access/application/mfa-session-assurance";
import type { PayoutAccountRefusal } from "./hr-payroll-payout-store";

/** Both rings, or a 503: without keys nothing is stored and nothing is opened. */
export function requirePayoutRings(): IdentifierRings | Response {
  const resolved = resolvePayoutAccountRings();

  if (resolved.ok) return resolved.rings;

  // Names a variable and what is wrong with it, never a key.
  log("error", "hr_payroll.payout_rings_unavailable", {
    reason: resolved.reason
  });

  return fail(
    503,
    "PAYOUT_ENCRYPTION_UNAVAILABLE",
    "Payout account keys are not configured on this deployment. Nothing was stored or shown.",
    {},
    undefined,
    { "cache-control": "no-store" }
  );
}

export function payoutAccountRefusal(refusal: PayoutAccountRefusal): Response {
  switch (refusal.outcome) {
    case "not_found":
      return fail(404, "RESOURCE_NOT_FOUND", "Payout account not found.");
    case "employment_not_found":
      return fail(404, "EMPLOYMENT_NOT_FOUND", "Employment not found.");
    case "employment_deleted":
      return fail(409, "EMPLOYMENT_NOT_ELIGIBLE", "The employment is deleted.");
    case "own_account":
      return fail(
        403,
        "OWN_PAYOUT_ACCOUNT_FORBIDDEN",
        "The person who is paid cannot add, approve or retire the account, and an account they added cannot be approved."
      );
    case "own_proposal":
      return fail(
        403,
        "APPROVE_OWN_PROPOSAL_FORBIDDEN",
        "The person who added an account cannot approve it."
      );
    case "revealed_by_approver":
      return fail(
        403,
        "PAYOUT_ACCOUNT_REVEALED_BY_APPROVER",
        "You have revealed this account number, under this login or another one of yours, so another person has to approve it.",
        {},
        undefined,
        { "cache-control": "no-store" }
      );
    case "not_independent":
      // Does not say whether the proposer or the approver has the account.
      return fail(
        403,
        "PAYOUT_ACCOUNT_NOT_INDEPENDENT",
        "This proposal needs other people. Ask another approver; if it is refused again, withdraw it and have another person add it.",
        {},
        undefined,
        { "cache-control": "no-store" }
      );
    case "number_mismatch":
      return fail(
        409,
        "PAYOUT_ACCOUNT_NUMBER_MISMATCH",
        "The account number typed does not match this proposal. Check it against the source document.",
        {},
        undefined,
        { "cache-control": "no-store" }
      );
    case "unreadable":
      return fail(
        500,
        "DECRYPTION_FAILED",
        "The account number could not be read.",
        {},
        undefined,
        { "cache-control": "no-store" }
      );
    case "shared_account":
      return fail(
        409,
        "PAYOUT_ACCOUNT_SHARED_UNCONFIRMED",
        "Another employee has or had this account. Check that this is intended, then approve again with acknowledgeSharedAccount set to true.",
        {},
        undefined,
        { "cache-control": "no-store" }
      );
    case "invalid_state":
      return fail(
        409,
        "PAYOUT_ACCOUNT_INVALID_STATE",
        `This account is already ${refusal.status}.`
      );
  }
}

export type PayoutStepUp = "verified" | "not_enrolled";

/**
 * The step-up of ADR-0137 section 4 and ADR-0141 section 4: a caller with a second
 * factor proved it recently, or gets `403 STEP_UP_REQUIRED`. Both permissions that
 * use it are refused before this point to a caller without one; if that ever
 * changes, the audit row says so instead of claiming a step-up.
 */
export async function requirePayoutStepUp(context: {
  tx: Bun.SQL;
  tenantId: string;
  identityId: string;
  tokenHash: string;
  now: Date;
}): Promise<PayoutStepUp | Response> {
  const { tx, tenantId } = context;
  const mfa = await getMfaStatus(tx, tenantId, context.identityId);

  if (!mfa.enabled) return "not_enrolled";

  const stepUp = await requireStepUp(
    tx,
    tenantId,
    context.tokenHash,
    context.now
  );

  return stepUp.ok ? "verified" : stepUp.denied;
}
