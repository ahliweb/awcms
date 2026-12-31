/**
 * Retention of `awcms_module_health_checks` (Issue #1397, owner decision of
 * 31 December 2026: purged after 90 days).
 *
 * The table is instance-wide (no tenant, no RLS), so the tenant-by-tenant
 * generic engine cannot purge it and a tenant's legal hold has nothing to name.
 */
export const HEALTH_CHECK_RETENTION_DAYS = 90;
export const HEALTH_CHECK_PURGE_BATCH_LIMIT = 5000;

export async function countExpiredHealthChecks(sql: Bun.SQL): Promise<number> {
  const rows = (await sql`
    SELECT count(*)::int AS count FROM awcms_module_health_checks
    WHERE checked_at < now() - make_interval(days => ${HEALTH_CHECK_RETENTION_DAYS}::int)
  `) as { count: number }[];

  return rows[0]?.count ?? 0;
}

/** One bounded batch; the caller repeats until it returns 0. */
export async function purgeExpiredHealthChecks(
  sql: Bun.SQL,
  batchLimit: number = HEALTH_CHECK_PURGE_BATCH_LIMIT
): Promise<number> {
  const rows = (await sql`
    DELETE FROM awcms_module_health_checks
    WHERE id IN (
      SELECT id FROM awcms_module_health_checks
      WHERE checked_at < now() - make_interval(days => ${HEALTH_CHECK_RETENTION_DAYS}::int)
      ORDER BY checked_at
      LIMIT ${batchLimit}
    )
    RETURNING id
  `) as { id: string }[];

  return rows.length;
}
