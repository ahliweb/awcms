/**
 * Seed one erasure request that waits for a decision, for
 * `/admin/subject-requests` (Issue #2280).
 *
 * The screen renders its tables only when the tenant has a request, and the
 * fresh database of the CI `e2e-smoke` job has none. So the width sweep passed
 * on a screen that was 494px wider than a phone as soon as one request existed.
 *
 * ## Why this row is safe for every other spec
 *
 * Nothing acts on a waiting request by itself: it needs a decision by a person
 * who holds `data_lifecycle.subject_erasure.approve`, and never by the one who
 * asked. The owner of the tenant is the person who asked, so the owner cannot
 * decide it, and no spec sends a decision. The row is written directly, because
 * a read-wave spec may not change the tenant through the app (`e2e-waves.ts`).
 */
export const SEEDED_ERASURE_REQUEST_ID = "e2e02280-0000-4000-8000-000000000001";

const REASON =
  "Seeded by the width sweep so that the tables of this screen have a row. " +
  "Nobody decides it.";

/**
 * Insert the request if it is not there already. The id is fixed, so a second
 * worker, a retry or a local re-run finds it. `loginIdentifier` names the
 * person who asked, who is also the subject.
 */
export async function seedErasureRequest(
  databaseUrl: string,
  tenantId: string,
  loginIdentifier: string
): Promise<void> {
  const sql = new Bun.SQL(databaseUrl, { max: 1 });

  try {
    await sql.begin(async (tx: Bun.SQL) => {
      await tx.unsafe(`SET LOCAL app.current_tenant_id = '${tenantId}'`);

      await tx`
        INSERT INTO awcms_subject_requests
          (id, tenant_id, subject_tenant_user_id, request_type, status, reason,
           requested_by)
        SELECT ${SEEDED_ERASURE_REQUEST_ID}, tu.tenant_id, tu.id, 'erasure',
               'pending_approval', ${REASON}, tu.id
        FROM awcms_tenant_users tu
        JOIN awcms_identities i ON i.id = tu.identity_id
        WHERE tu.tenant_id = ${tenantId}
          AND i.login_identifier = ${loginIdentifier}
        ON CONFLICT (id) DO NOTHING
      `;
    });
  } finally {
    await sql.end();
  }
}
