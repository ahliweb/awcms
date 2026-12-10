/**
 * What the operator screens add to a provider authorisation for its TOKEN status
 * (ADR-0174 section 4, slice S4, Issue #1473): how many refresh attempts have
 * failed since the last success. Read for the connections of one page in ONE
 * statement.
 *
 * It is the screen's own read, not part of `ConnectionView`: that shape is the
 * API's response (`GET /connections`), and nothing about the token job's
 * bookkeeping belongs in a contract a client depends on. The count is a bare
 * integer of the grant's own row: no code, no provider text, no credential, no
 * reference. The LAST failure code is deliberately not here: it exists only in
 * the audit trail, and reading it from a screen of another permission is an
 * open decision recorded in the module README.
 *
 * Only a connection the caller already sees is asked about (the caller passes
 * the ids of the connections `filterVisibleConnections` kept), so this adds a
 * column to rows the caller may see and never widens the set.
 */
import { ACCOUNT_SUMMARY_MAX_ACCOUNTS } from "./account-summary";

/** `connection id -> failed refresh attempts since the last success`; a connection with none is absent. */
export async function listConnectionRefreshFailures(
  tx: Bun.SQL,
  tenantId: string,
  connectionIds: readonly string[]
): Promise<Map<string, number>> {
  const failures = new Map<string, number>();

  if (connectionIds.length === 0) return failures;

  if (connectionIds.length > ACCOUNT_SUMMARY_MAX_ACCOUNTS) {
    throw new RangeError(
      `listConnectionRefreshFailures takes at most ${ACCOUNT_SUMMARY_MAX_ACCOUNTS} connections, got ${connectionIds.length}.`
    );
  }

  const rows = (await tx`
    SELECT id, refresh_failure_count
    FROM awcms_channel_provider_connections
    WHERE tenant_id = ${tenantId}
      AND id = ANY(${tx.array([...connectionIds], "uuid")})
      AND refresh_failure_count > 0
  `) as { id: string; refresh_failure_count: number }[];

  for (const row of rows) failures.set(row.id, row.refresh_failure_count);

  return failures;
}
