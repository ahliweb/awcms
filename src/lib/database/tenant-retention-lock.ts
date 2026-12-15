/**
 * Per-tenant retention lock (Issue #1938, security audit finding L4 of PR #1936):
 * serializes "a legal hold is created" against "a retention sweep checks for a
 * hold and then deletes or anonymizes".
 *
 * ## The race this closes
 *
 * Every retention sweep asks the legal-hold guard ("is this descriptor held for
 * this tenant?") and then runs its DELETE or UPDATE. Under READ COMMITTED those
 * are separate statements with separate snapshots, so a hold that COMMITS
 * between the two is missed for that batch, and a purge or an anonymization
 * cannot be undone. The window is milliseconds wide, which is exactly why it is
 * worth closing rather than arguing about: the hold exists to stop an
 * irreversible act, and it must stop every act that starts after the hold is
 * committed.
 *
 * ## The protocol
 *
 * One transaction-scoped advisory lock per tenant, in two modes:
 *
 * - **Shared** (`lockTenantRetentionShared`) — taken by a sweep at the START of
 *   the transaction that performs the hold check AND the mutating statement.
 *   Sweeps of different jobs (and of different descriptors) never block each
 *   other. It is taken inside the legal-hold guard adapter and inside the SQL
 *   function callers whose check lives in the database, so a sweep that consults
 *   the guard cannot forget it.
 * - **Exclusive** (`lockTenantRetentionExclusive`) — taken by `createLegalHold`
 *   before the INSERT. It waits for every in-flight sweep batch of THAT tenant
 *   to commit or roll back, and blocks any sweep batch that starts after it
 *   until the hold commits. From then on every new batch reads the hold.
 *
 * The ordering argument, in both directions. The lock statement is its own
 * statement, so the statement that follows it (the hold read, then the DELETE)
 * takes a fresh READ COMMITTED snapshot AFTER the lock was granted:
 *
 * 1. Sweep first: the hold creator waits until the sweep batch commits. The
 *    batch saw no hold, the hold did not exist yet, and nothing held is touched
 *    after the hold commits.
 * 2. Hold first: the sweep waits until the hold commits, then its guard read
 *    sees the hold and skips the tenant.
 *
 * ## What needs no lock
 *
 * Releasing a hold (`releaseLegalHold`) and the natural expiry of one only
 * ALLOW more deletion, so a sweep that still sees the hold merely skips a batch
 * it could have run; the next batch sees the release. There is no hold-widening
 * operation (a hold is created once and released once), so creation is the only
 * writer that must take the exclusive mode. Dry runs are read-only and do not
 * need the lock for correctness (the guard adapter still takes it, which is
 * harmless: shared locks do not conflict with each other).
 *
 * ## Worst-case wait
 *
 * A hold creator waits for the longest in-flight sweep transaction of its
 * tenant. A sweep transaction is ONE bounded batch (every sweep caps its batch
 * with a `LIMIT`, and `withTenant`/`withTenantOrThrow` bound every statement by
 * `SET LOCAL statement_timeout`, default 15 s), so the wait is a few seconds in
 * practice and is bounded by the statement timeout of the lock statement itself:
 * a creator that cannot get the lock inside the timeout fails with SQLSTATE
 * 57014 and the operator retries (the hold is NOT created, so the failure is
 * visible rather than silent). PostgreSQL queues lock requests, so once a
 * creator is waiting, new sweep batches queue behind it instead of starving it:
 * a creator is never held up by more than the batches that were already running
 * when it asked. A sweep batch that has to wait behind a creator is bounded the
 * same way and fails closed (nothing deleted; the next scheduled run retries).
 *
 * ## Key design
 *
 * Postgres advisory locks take either one `bigint` or two `int4` values, and the
 * two forms are DIFFERENT key spaces. This module uses the two-`int4` form:
 * a fixed namespace constant plus `hashtext(<tenant uuid>)`.
 *
 * - `scripts/db-migrate.ts` uses ONE `bigint` key (no collision possible).
 * - `src/lib/jobs/advisory-lock.ts` uses two `int4` with `JOB_LOCK_NAMESPACE`
 *   (890_417_233); this module's namespace is a DIFFERENT constant, so a job
 *   lock and a tenant retention lock can never be the same lock.
 * - The many `hashtextextended(<name>, 0)` locks in the modules are one-`bigint`
 *   keys: another key space.
 *
 * The tenant id is canonicalized through `::uuid::text` before hashing, so an
 * upper-case id and a lower-case id name the SAME lock (a hold creator and a
 * sweep that spell the id differently must still meet). Two different tenants
 * whose hashes collide merely serialize with each other, which is harmless.
 */

/**
 * The first `int4` of every tenant retention lock. Distinct from
 * `JOB_LOCK_NAMESPACE` (890_417_233, `src/lib/jobs/advisory-lock.ts`); the
 * structural test pins that, and that no two namespaces in this repo repeat.
 */
export const TENANT_RETENTION_LOCK_NAMESPACE = 890_417_234;

/**
 * Takes the SHARED tenant retention lock for the rest of the current
 * transaction (`pg_advisory_xact_lock_shared`: released at COMMIT or ROLLBACK,
 * never earlier). Call it at the start of the transaction that runs the legal
 * hold check AND the mutating statement, and keep both in that one transaction.
 *
 * Idempotent within a transaction (a session that already holds the lock is
 * granted it again without queueing), so a sweep that consults the guard
 * several times pays nothing extra.
 */
export async function lockTenantRetentionShared(
  tx: Bun.SQL,
  tenantId: string
): Promise<void> {
  await tx`
    SELECT pg_advisory_xact_lock_shared(
      ${TENANT_RETENTION_LOCK_NAMESPACE}::int4,
      hashtext(${tenantId}::uuid::text)
    )
  `;
}

/**
 * Takes the EXCLUSIVE tenant retention lock for the rest of the current
 * transaction. Used by legal hold creation: it waits for in-flight sweep
 * batches of the tenant, and blocks new ones until this transaction commits.
 * Make it the first write of the transaction, before the hold row is inserted.
 */
export async function lockTenantRetentionExclusive(
  tx: Bun.SQL,
  tenantId: string
): Promise<void> {
  await tx`
    SELECT pg_advisory_xact_lock(
      ${TENANT_RETENTION_LOCK_NAMESPACE}::int4,
      hashtext(${tenantId}::uuid::text)
    )
  `;
}
