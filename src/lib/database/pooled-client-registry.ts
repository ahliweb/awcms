/**
 * What `client.ts` knows about a `Bun.SQL` pool and PgBouncer transaction
 * pooling (Issue #1973): that the pool is behind it, or how to find out.
 *
 * Deliberately a leaf module with NO imports and NO environment reads, and no
 * module-level mutable state (both live on the pool object itself):
 * `client.ts` (which resolves the connection strings) sets them, and
 * `worker-pooler-guard.ts` (imported by every `runJob` job) reads them, so the
 * jobs never have to import `client.ts` just to ask "is this pool pooled?"
 * (importing it would widen every job's env-variable closure, see
 * `scripts/jobs-env-allowlist.ts`).
 */
const POOLED_MARK = Symbol.for("awcms.database.pooledClient");
const DIRECT_PROBE = Symbol.for("awcms.database.directProbe");

/** Marks a pool as reached through PgBouncer transaction pooling. */
export function markClientPooled(client: object): void {
  (client as Record<symbol, unknown>)[POOLED_MARK] = true;
}

/** `true` when {@link markClientPooled} was called for this pool. */
export function isClientPooled(client: object): boolean {
  return (client as Record<symbol, unknown>)[POOLED_MARK] === true;
}

/** Records how to connect once to this pool's address the way a direct deployment does. */
export function setDirectProbe(client: object, open: () => Bun.SQL): void {
  (client as Record<symbol, unknown>)[DIRECT_PROBE] = open;
}

/** What {@link setDirectProbe} recorded for this pool, if anything. */
export function directProbeOf(client: object): (() => Bun.SQL) | undefined {
  return (client as Record<symbol, (() => Bun.SQL) | undefined>)[DIRECT_PROBE];
}
