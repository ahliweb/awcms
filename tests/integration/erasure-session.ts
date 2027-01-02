/**
 * What an anonymising erasure needs from its caller since Issue #1868:
 * `crm_leads.leads.anonymize` declares `requiresMfaEnrolment` (ADR-0141), so
 * the chokepoint refuses a holder with no ACTIVE MFA factor, and the route
 * still asks an enrolled holder for a FRESH step-up (Issue #1761).
 *
 * `invoke` calls `prepareErasureSession` for `POST .../leads/{id}/anonymize`
 * so the many suites that merely USE the erasure (to prove what it erases)
 * need not each learn that. A suite that tests the REFUSAL itself opts out with
 * the `x-test-raw-session` header and arranges the session by hand.
 */
import { hashSessionToken } from "../../src/lib/auth/session-token";
import { linkIdentityToPrincipal } from "../../src/modules/identity-access/application/principal-store";
import { getHandlerAdminSql } from "./harness";

export const RAW_SESSION_HEADER = "x-test-raw-session";

// The erasure (Issue #1868) and the data subject's access export of one lead
// (Issue #1684) are both gated by `requiresMfaEnrolment` and a fresh step-up.
const ANONYMIZE_PATH =
  /^\/api\/v1\/crm-leads\/leads\/[0-9a-f-]{36}\/(anonymize|subject-export)$/i;

export function isAnonymizeRequest(method: string, pathname: string): boolean {
  return method === "POST" && ANONYMIZE_PATH.test(pathname);
}

/** Gives the session's person an active TOTP factor and makes the session `aal2`, fresh. */
export async function prepareErasureSession(token: string): Promise<void> {
  const sql = getHandlerAdminSql();
  const hash = hashSessionToken(token);
  const rows = (await sql`
    SELECT s.identity_id, i.login_identifier
    FROM awcms_sessions s
    JOIN awcms_identities i ON i.id = s.identity_id
    WHERE s.token_hash = ${hash}
  `) as { identity_id: string; login_identifier: string }[];

  // A token with no session (an unauthenticated or machine call) is left
  // exactly as it is: the refusal under test is then the real one.
  if (rows.length === 0) return;

  const principalId = await linkIdentityToPrincipal(
    sql,
    rows[0]!.identity_id,
    rows[0]!.login_identifier
  );
  const existing = (await sql`
    SELECT 1 FROM awcms_principal_mfa_factors
    WHERE principal_id = ${principalId} AND status = 'active'
  `) as unknown[];

  if (existing.length === 0) {
    await sql`
      INSERT INTO awcms_principal_mfa_factors
        (principal_id, factor_type, secret_ciphertext, status, last_used_step,
         activated_at)
      VALUES (${principalId}, 'totp', 'ciphertext-not-read', 'active', -1, now())
    `;
  }

  await sql`
    UPDATE awcms_sessions
    SET assurance_level = 'aal2', stepped_up_at = now(), stepped_up_method = 'totp'
    WHERE token_hash = ${hash}
  `;
}

/** Runs `fn` with the MFA feature on (enrolment is only satisfiable then), restoring the prior value. */
export async function withMfaFeature<T>(fn: () => Promise<T>): Promise<T> {
  const prior = process.env.AUTH_MFA_ENABLED;

  process.env.AUTH_MFA_ENABLED = "true";

  try {
    return await fn();
  } finally {
    if (prior === undefined) delete process.env.AUTH_MFA_ENABLED;
    else process.env.AUTH_MFA_ENABLED = prior;
  }
}

/**
 * Runs `fn` while the session's person holds an active factor, then removes it.
 * For suites whose fixture caller merely USES an action that requires an
 * enrolled factor (`hr_workforce.employments.assign`, ADR-0141 section 9):
 * leaving the factor behind would also turn on every CONDITIONAL step-up the
 * same caller passes elsewhere in the suite. The factor is removed only when
 * this call created it. The identity-to-principal link made on the way is
 * PERMANENT: it stays after `fn`.
 */
export async function withTemporaryFactor<T>(
  token: string,
  fn: () => Promise<T>
): Promise<T> {
  const sql = getHandlerAdminSql();
  const rows = (await sql`
    SELECT s.identity_id, i.login_identifier
    FROM awcms_sessions s
    JOIN awcms_identities i ON i.id = s.identity_id
    WHERE s.token_hash = ${hashSessionToken(token)}
  `) as { identity_id: string; login_identifier: string }[];

  if (rows.length === 0) return fn();

  const principalId = await linkIdentityToPrincipal(
    sql,
    rows[0]!.identity_id,
    rows[0]!.login_identifier
  );
  const created = (await sql`
    INSERT INTO awcms_principal_mfa_factors
      (principal_id, factor_type, secret_ciphertext, status, last_used_step,
       activated_at)
    SELECT ${principalId}, 'totp', 'ciphertext-not-read', 'active', -1, now()
    WHERE NOT EXISTS (
      SELECT 1 FROM awcms_principal_mfa_factors
      WHERE principal_id = ${principalId} AND status = 'active'
    )
    RETURNING id
  `) as { id: string }[];

  try {
    return await fn();
  } finally {
    if (created[0]) {
      await sql`DELETE FROM awcms_principal_mfa_factors WHERE id = ${created[0].id}`;
    }
  }
}
