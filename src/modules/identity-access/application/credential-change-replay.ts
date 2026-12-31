/**
 * Repeats a change of a password or second factor against a restored database
 * (ADR-0209, Issue #2437), inside the caller's transaction. The new value is not
 * known, so the old one is taken away and the person sets it up again. After a
 * change of the second factor the person is also marked: no session is issued
 * until a new factor is active, and grants issued before the mark are refused.
 * A pending tenant selection is dropped for either change.
 *
 * `principalId` is global: the person loses the old password in every tenant.
 */
import { generateUnusablePasswordHash } from "../../../lib/auth/password";
import type { CredentialChangeKind } from "../../../lib/retention/erasure-list";
import {
  deleteRecoveryCodesForPrincipal,
  disableLiveFactors
} from "./principal-mfa-store";
import {
  clearPrincipalSelectionToken,
  lockPrincipalById,
  requirePrincipalMfaReenrollment,
  setPrincipalCredential
} from "./principal-store";

export async function replayCredentialChange(
  tx: Bun.SQL,
  tenantId: string,
  kind: CredentialChangeKind,
  principalId: string,
  now: Date
): Promise<"revoked" | "missing"> {
  if (!(await lockPrincipalById(tx, principalId))) return "missing";

  if (kind === "mfa_changed") {
    await disableLiveFactors(tx, principalId, now, tenantId);
    await deleteRecoveryCodesForPrincipal(tx, principalId);
    await requirePrincipalMfaReenrollment(tx, principalId);
  }

  await clearPrincipalSelectionToken(tx, principalId);

  // Never NULL: sign-in would then accept the restored hash of the identity. It
  // also ends the sessions of the person. After an MFA change too, because the
  // password alone would otherwise be enough (owner decision, #2437).
  await setPrincipalCredential(tx, principalId, generateUnusablePasswordHash());

  return "revoked";
}
