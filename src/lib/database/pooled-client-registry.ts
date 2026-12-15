/**
 * Marker for `Bun.SQL` pools that are known to sit behind PgBouncer
 * transaction pooling (Issue #1973).
 *
 * Deliberately a leaf module with NO imports and NO environment reads, and no
 * module-level mutable state (the mark lives on the pool object itself):
 * `client.ts` (which resolves the connection strings) sets it, and
 * `worker-pooler-guard.ts` (imported by every `runJob` job) reads it, so the
 * jobs never have to import `client.ts` just to ask "is this pool pooled?"
 * (importing it would widen every job's env-variable closure, see
 * `scripts/jobs-env-allowlist.ts`).
 */
const POOLED_MARK = Symbol.for("awcms.database.pooledClient");

/** Marks a pool as reached through PgBouncer transaction pooling. */
export function markClientPooled(client: object): void {
  (client as Record<symbol, unknown>)[POOLED_MARK] = true;
}

/** `true` when {@link markClientPooled} was called for this pool. */
export function isClientPooled(client: object): boolean {
  return (client as Record<symbol, unknown>)[POOLED_MARK] === true;
}
