/**
 * Legal hold creation and retention sweeps are serialized per tenant (Issue
 * #1938, finding L4 of the PR #1936 audit) against a real PostgreSQL, with TWO
 * sessions in flight at once.
 *
 * The race: a sweep asks the legal hold guard and then runs its DELETE/UPDATE
 * as a separate statement under READ COMMITTED, so a hold that commits in
 * between is missed for that batch, and a deletion or anonymization cannot be
 * undone. The fix is one advisory lock per tenant: every sweep takes the SHARED
 * form for the transaction that checks AND mutates, and `createLegalHold` takes
 * the EXCLUSIVE form (`src/lib/database/tenant-retention-lock.ts`).
 *
 * How the interleavings are forced (no sleeps, no timing luck): a guard wrapper
 * pauses the sweep AFTER the real guard answered and BEFORE the mutating
 * statement, which is precisely the window of the race, and the test observes
 * the other session WAITING through `pg_locks` before it lets the first one go.
 *
 *   1. Sweep first: the hold creator must wait until the batch commits; the
 *      batch (which began before the hold existed) runs; the NEXT batch sees the
 *      hold and deletes nothing.
 *   2. Hold first (paused before COMMIT): the sweep must wait, and when the hold
 *      commits the sweep skips the tenant. Nothing held is deleted.
 *   3. Control: the same pause with a guard that reads the holds WITHOUT the lock
 *      deletes a row although a hold had committed. That is the bug, reproduced,
 *      and it is what proves 1 and 2 are not passing by accident.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  getAdminSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  reassertRuntimeRoleLogins,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  TENANT_RETENTION_LOCK_NAMESPACE,
  lockTenantRetentionExclusive
} from "../../src/lib/database/tenant-retention-lock";
import type { LegalHoldGuardPort } from "../../src/modules/_shared/ports/legal-hold-guard-port";
import { anonymizeAgedComments } from "../../src/modules/comments/application/comment-retention";
import { COMMENTS_CONTENT_LIFECYCLE_KEY } from "../../src/modules/comments/module";
import { legalHoldGuardPortAdapter } from "../../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import {
  LegalHoldLockTimeoutError,
  createLegalHold,
  fetchActiveLegalHoldsForPlanning,
  releaseLegalHold
} from "../../src/modules/data-lifecycle/application/legal-hold-service";
import { evaluateLegalHoldForDescriptor } from "../../src/modules/data-lifecycle/domain/legal-hold";
import { purgeExpiredExportRuns } from "../../src/modules/reporting/application/export-retention-purge";
import { REPORTING_EXPORT_RUNS_LIFECYCLE_KEY } from "../../src/modules/reporting/module";
import { purgeSyncInbox } from "../../src/modules/sync-storage/application/sync-retention-purge";
import {
  SYNC_CONFLICTS_LIFECYCLE_KEY,
  SYNC_INBOX_LIFECYCLE_KEY
} from "../../src/modules/sync-storage/module";

const TENANT_A = "a1938a00-0000-4000-8000-00000000000a";
const TENANT_B = "a1938a00-0000-4000-8000-00000000000b";
const ACTOR = "a1938a00-0000-4000-8000-0000000000cc";
const HOURS_PER_DAY = 24;
const days = (n: number): number => n * HOURS_PER_DAY;
const POLL_MS = 20;
const WAIT_BUDGET_MS = 15_000;

type Deferred = { promise: Promise<void>; resolve: () => void };

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

/** Resolves once `settled` flips; used to ASSERT a promise is still pending without awaiting it. */
function track<T>(promise: Promise<T>): { settled: () => boolean } {
  let done = false;

  void promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    }
  );

  return { settled: () => done };
}

/**
 * Polls `pg_locks` until a request for the tenant retention lock is WAITING in
 * `mode`, i.e. the other session is provably blocked on it. `classid` is the
 * first int4 of the key (the namespace).
 */
async function waitForLockWaiter(
  mode: "ShareLock" | "ExclusiveLock",
  tenantId: string
): Promise<void> {
  const admin = getAdminSql();
  const deadline = Date.now() + WAIT_BUDGET_MS;

  while (Date.now() < deadline) {
    const rows = (await admin`
      SELECT count(*)::int AS waiting
      FROM pg_locks
      WHERE locktype = 'advisory'
        AND NOT granted
        AND mode = ${mode}
        AND classid::bigint = ${TENANT_RETENTION_LOCK_NAMESPACE}
        AND objid::bigint = hashtext(${tenantId}::uuid::text)::bigint & 4294967295
    `) as { waiting: number }[];

    if ((rows[0]?.waiting ?? 0) > 0) {
      return;
    }

    await Bun.sleep(POLL_MS);
  }

  throw new Error(`no ${mode} waiter appeared on the retention lock`);
}

async function seedTenants(): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES
      (${TENANT_A}, 'tenant-a-1938', 'Tenant A', 'active'),
      (${TENANT_B}, 'tenant-b-1938', 'Tenant B', 'active')
    ON CONFLICT (id) DO NOTHING
  `;
}

const NODES = new Map<string, string>();

async function seedNodes(): Promise<void> {
  const admin = getAdminSql();

  for (const tenantId of [TENANT_A, TENANT_B]) {
    const rows = (await admin`
      INSERT INTO awcms_sync_nodes (tenant_id, node_code, node_name)
      VALUES (${tenantId}, 'node-1938', 'Node')
      ON CONFLICT (tenant_id, node_code) DO UPDATE SET node_name = 'Node'
      RETURNING id
    `) as { id: string }[];

    NODES.set(tenantId, rows[0]!.id);
  }
}

/** A sync inbox row past the 90-day window (due for deletion), seeded by the superuser. */
async function seedOldInbox(tenantId = TENANT_A): Promise<string> {
  const rows = (await getAdminSql()`
    INSERT INTO awcms_sync_inbox
      (tenant_id, node_id, batch_id, event_type, aggregate_type, aggregate_id,
       payload_json, status, received_at)
    VALUES
      (${tenantId}, ${NODES.get(tenantId)!}, ${crypto.randomUUID()},
       'created', 'example', ${crypto.randomUUID()},
       ${JSON.stringify({ note: "synthetic" })}::jsonb, 'received',
       now() - make_interval(hours => ${days(120)}::int))
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function inboxIds(tenantId = TENANT_A): Promise<Set<string>> {
  const rows = (await getAdminSql()`
    SELECT id FROM awcms_sync_inbox WHERE tenant_id = ${tenantId}
  `) as { id: string }[];

  return new Set(rows.map((row) => row.id));
}

/** One comment older than the retention window, carrying author identity. */
async function seedOldComment(tenantId = TENANT_A): Promise<string> {
  const admin = getAdminSql();
  const thread = (await admin`
    INSERT INTO awcms_comments_threads
      (tenant_id, resource_type, resource_id, locale, url, comment_count)
    VALUES (${tenantId}, 'blog_post', ${crypto.randomUUID()}, 'en', '/blog/x/post', 1)
    RETURNING id
  `) as { id: string }[];
  const comment = (await admin`
    INSERT INTO awcms_comments_comments
      (tenant_id, thread_id, body_text, author_display_name, author_email_hash,
       author_ip_hash, created_at)
    VALUES (${tenantId}, ${thread[0]!.id}, 'a comment', 'Ada Lovelace',
            'sha256:email', 'sha256:ip',
            now() - make_interval(hours => ${days(400)}::int))
    RETURNING id
  `) as { id: string }[];

  return comment[0]!.id;
}

async function commentIdentity(
  id: string
): Promise<{ name: string | null; emailHash: string | null }> {
  const rows = (await getAdminSql()`
    SELECT author_display_name AS name, author_email_hash AS "emailHash"
    FROM awcms_comments_comments WHERE id = ${id}
  `) as { name: string | null; emailHash: string | null }[];

  return rows[0]!;
}

let exportRoot = "";

/** An export run past its one-day grace, with its artifact file on disk, seeded by the superuser. */
async function seedExpiredExport(
  tenantId = TENANT_A
): Promise<{ id: string; path: string }> {
  const dir = join(exportRoot, tenantId, "reporting", "access_audit_summary");

  mkdirSync(dir, { recursive: true });

  const path = join(dir, `${crypto.randomUUID()}.csv`);

  writeFileSync(path, "metricKey,label,value\n");

  const rows = (await getAdminSql()`
    INSERT INTO awcms_reporting_export_runs
      (tenant_id, projection_key, format, status, storage_path, expires_at)
    VALUES
      (${tenantId}, 'reporting.access_audit_summary', 'csv', 'completed', ${path},
       now() - make_interval(hours => ${days(5)}::int))
    RETURNING id
  `) as { id: string }[];

  return { id: rows[0]!.id, path };
}

async function exportRunIds(tenantId = TENANT_A): Promise<Set<string>> {
  const rows = (await getAdminSql()`
    SELECT id FROM awcms_reporting_export_runs WHERE tenant_id = ${tenantId}
  `) as { id: string }[];

  return new Set(rows.map((row) => row.id));
}

function holdInput(descriptorKey: string | null) {
  return {
    descriptorKey,
    scopeDescription: "Preserve data for an ongoing legal matter.",
    reason: "Litigation hold opened 2026-12 - do not purge.",
    authorityReference: "Court order 2026-12-CV-001",
    endsAt: null
  };
}

function createHold(tenantId: string, descriptorKey: string | null) {
  return withTenantOrThrow(getRuntimeSql(), tenantId, (tx) =>
    createLegalHold(tx, tenantId, ACTOR, holdInput(descriptorKey))
  );
}

/**
 * Wraps the real guard: it answers first (and so, with the fix, already holds
 * the tenant's SHARED retention lock), then PAUSES before returning, which is
 * the window between the check and the sweep's mutating statement.
 */
function pausingGuard(inner: LegalHoldGuardPort): {
  guard: LegalHoldGuardPort;
  reached: Deferred;
  proceed: Deferred;
} {
  const reached = deferred();
  const proceed = deferred();
  const guard: LegalHoldGuardPort = {
    async isDescriptorHeld(tx, tenantId, descriptorKey) {
      const held = await inner.isDescriptorHeld(tx, tenantId, descriptorKey);

      reached.resolve();
      await proceed.promise;

      return held;
    }
  };

  return { guard, reached, proceed };
}

/** The guard as it was BEFORE Issue #1938: reads the holds with no retention lock. */
const lockFreeGuard: LegalHoldGuardPort = {
  async isDescriptorHeld(tx, tenantId, descriptorKey) {
    const holds = await fetchActiveLegalHoldsForPlanning(tx, tenantId);

    return evaluateLegalHoldForDescriptor(holds, descriptorKey).held;
  }
};

const suite = integrationEnabled ? describe : describe.skip;

suite(
  "legal hold / retention sweep serialization (integration, Issue #1938)",
  () => {
    beforeAll(async () => {
      await setupIntegrationDatabase();
      exportRoot = mkdtempSync(join(tmpdir(), "awcms-hold-serialization-"));
    });
    afterAll(async () => {
      rmSync(exportRoot, { recursive: true, force: true });
      await teardownIntegrationDatabase();
    });
    beforeEach(async () => {
      await resetDatabase();
      await reassertRuntimeRoleLogins();
      await seedTenants();
      await seedNodes();
    });

    const asWorker = (): Bun.SQL => getWorkerRoleSql();

    /** The scheduled path needs the real worker login; skip, loudly, where the cluster has none. */
    function workerTest(name: string, body: () => Promise<void>): void {
      test(name, async () => {
        if (!workerRoleActivated) {
          console.warn(`SKIPPED (awcms_worker is not activated): ${name}`);

          return;
        }

        await body();
      });
    }

    describe("a sweep batch is in flight when a hold is requested", () => {
      workerTest(
        "the hold waits for the batch; the batch that began first runs; the next batch skips the tenant",
        async () => {
          const first = await seedOldInbox();
          const { guard, reached, proceed } = pausingGuard(
            legalHoldGuardPortAdapter
          );

          const sweep = purgeSyncInbox(asWorker(), TENANT_A, guard);

          await reached.promise;

          const hold = createHold(TENANT_A, SYNC_INBOX_LIFECYCLE_KEY);
          const holdState = track(hold);

          await waitForLockWaiter("ExclusiveLock", TENANT_A);
          expect(holdState.settled()).toBe(false);

          // The batch is still paused between its check and its DELETE: nothing
          // has been deleted, and the hold has NOT committed.
          expect(await inboxIds()).toEqual(new Set([first]));

          proceed.resolve();

          // The batch began before the hold existed, so it is allowed to finish.
          expect(await sweep).toEqual({
            purgedRows: 1,
            skippedForLegalHold: false
          });

          const created = await hold;

          expect(created.ok).toBe(true);

          // Every batch that starts after the hold committed sees it.
          const second = await seedOldInbox();
          const after = await purgeSyncInbox(
            asWorker(),
            TENANT_A,
            legalHoldGuardPortAdapter
          );

          expect(after).toEqual({ purgedRows: 0, skippedForLegalHold: true });
          expect(await inboxIds()).toEqual(new Set([second]));
        }
      );

      workerTest(
        "comment anonymization behaves the same: the hold waits, then protects every later batch",
        async () => {
          const first = await seedOldComment();
          const { guard, reached, proceed } = pausingGuard(
            legalHoldGuardPortAdapter
          );

          const sweep = withTenantOrThrow(asWorker(), TENANT_A, (tx) =>
            anonymizeAgedComments(tx, TENANT_A, guard, { retentionDays: 30 })
          );

          await reached.promise;

          const hold = createHold(TENANT_A, COMMENTS_CONTENT_LIFECYCLE_KEY);
          const holdState = track(hold);

          await waitForLockWaiter("ExclusiveLock", TENANT_A);
          expect(holdState.settled()).toBe(false);
          expect((await commentIdentity(first)).name).toBe("Ada Lovelace");

          proceed.resolve();

          expect((await sweep).anonymizedCount).toBe(1);
          expect((await hold).ok).toBe(true);

          // A comment that ages in after the hold committed is never anonymized.
          const second = await seedOldComment();
          const after = await withTenantOrThrow(asWorker(), TENANT_A, (tx) =>
            anonymizeAgedComments(tx, TENANT_A, legalHoldGuardPortAdapter, {
              retentionDays: 30
            })
          );

          expect(after.skippedForLegalHold).toBe(true);
          expect(after.anonymizedCount).toBe(0);
          expect(await commentIdentity(second)).toEqual({
            name: "Ada Lovelace",
            emailHash: "sha256:email"
          });
        }
      );
    });

    describe("a hold is committing when a sweep batch starts", () => {
      workerTest(
        "the sweep waits for the hold and then skips the tenant: nothing held is deleted",
        async () => {
          const row = await seedOldInbox();
          const holdWritten = deferred();
          const commitHold = deferred();

          // A hold created but NOT yet committed: the INSERT has happened, the
          // exclusive lock is held, and the transaction is paused before COMMIT.
          const hold = withTenantOrThrow(
            getRuntimeSql(),
            TENANT_A,
            async (tx) => {
              const created = await createLegalHold(
                tx,
                TENANT_A,
                ACTOR,
                holdInput(SYNC_INBOX_LIFECYCLE_KEY)
              );

              holdWritten.resolve();
              await commitHold.promise;

              return created;
            }
          );

          await holdWritten.promise;

          const sweep = purgeSyncInbox(
            asWorker(),
            TENANT_A,
            legalHoldGuardPortAdapter
          );
          const sweepState = track(sweep);

          await waitForLockWaiter("ShareLock", TENANT_A);
          expect(sweepState.settled()).toBe(false);
          expect(await inboxIds()).toEqual(new Set([row]));

          commitHold.resolve();

          expect((await hold).ok).toBe(true);
          expect(await sweep).toEqual({
            purgedRows: 0,
            skippedForLegalHold: true
          });
          expect(await inboxIds()).toEqual(new Set([row]));
        }
      );

      workerTest(
        "comment anonymization waits for the hold and leaves the author identity intact",
        async () => {
          const comment = await seedOldComment();
          const holdWritten = deferred();
          const commitHold = deferred();
          const hold = withTenantOrThrow(
            getRuntimeSql(),
            TENANT_A,
            async (tx) => {
              await createLegalHold(
                tx,
                TENANT_A,
                ACTOR,
                holdInput(COMMENTS_CONTENT_LIFECYCLE_KEY)
              );
              holdWritten.resolve();
              await commitHold.promise;
            }
          );

          await holdWritten.promise;

          const sweep = withTenantOrThrow(asWorker(), TENANT_A, (tx) =>
            anonymizeAgedComments(tx, TENANT_A, legalHoldGuardPortAdapter, {
              retentionDays: 30
            })
          );

          await waitForLockWaiter("ShareLock", TENANT_A);
          commitHold.resolve();
          await hold;

          const result = await sweep;

          expect(result.skippedForLegalHold).toBe(true);
          expect(await commentIdentity(comment)).toEqual({
            name: "Ada Lovelace",
            emailHash: "sha256:email"
          });
        }
      );
    });

    describe("control: the same interleaving WITHOUT the lock loses the hold", () => {
      workerTest(
        "a guard that reads the holds lock-free deletes a row although a hold had already committed",
        async () => {
          const row = await seedOldInbox();
          const { guard, reached, proceed } = pausingGuard(lockFreeGuard);

          const sweep = purgeSyncInbox(asWorker(), TENANT_A, guard);

          await reached.promise;

          // The sweep holds no retention lock, so the hold sails through and
          // COMMITS while the batch is paused between its check and its DELETE.
          const created = await createHold(TENANT_A, SYNC_INBOX_LIFECYCLE_KEY);

          expect(created.ok).toBe(true);

          proceed.resolve();

          // The row is deleted although a committed hold covers it: L4,
          // reproduced. The two tests above fail if the lock stops doing this.
          expect(await sweep).toEqual({
            purgedRows: 1,
            skippedForLegalHold: false
          });
          expect(await inboxIds()).toEqual(new Set());
          expect(row).toBeTruthy();
        }
      );
    });

    describe("export artifact purge: files are irreversible, so the hold must be certain first", () => {
      workerTest(
        "a hold requested mid-batch waits; the batch that began first finishes; the next batch removes no file and no row",
        async () => {
          const first = await seedExpiredExport();
          const { guard, reached, proceed } = pausingGuard(
            legalHoldGuardPortAdapter
          );

          const sweep = purgeExpiredExportRuns(asWorker(), TENANT_A, guard, {
            rootPath: exportRoot
          });

          await reached.promise;

          const hold = createHold(
            TENANT_A,
            REPORTING_EXPORT_RUNS_LIFECYCLE_KEY
          );
          const holdState = track(hold);

          await waitForLockWaiter("ExclusiveLock", TENANT_A);
          expect(holdState.settled()).toBe(false);

          // Paused between the check and the file removal: nothing is gone yet.
          expect(existsSync(first.path)).toBe(true);
          expect(await exportRunIds()).toEqual(new Set([first.id]));

          proceed.resolve();

          const result = await sweep;

          expect(result.purgedRows).toBe(1);
          expect(existsSync(first.path)).toBe(false);
          expect((await hold).ok).toBe(true);

          // A run that expires after the hold committed keeps its file AND its row.
          const second = await seedExpiredExport();
          const after = await purgeExpiredExportRuns(
            asWorker(),
            TENANT_A,
            legalHoldGuardPortAdapter,
            { rootPath: exportRoot }
          );

          expect(after.skippedForLegalHold).toBe(true);
          expect(existsSync(second.path)).toBe(true);
          expect(await exportRunIds()).toEqual(new Set([second.id]));
        }
      );

      workerTest(
        "a hold still committing when the batch starts: the batch waits, then removes no file and no row",
        async () => {
          const run = await seedExpiredExport();
          const holdWritten = deferred();
          const commitHold = deferred();
          const hold = withTenantOrThrow(
            getRuntimeSql(),
            TENANT_A,
            async (tx) => {
              await createLegalHold(
                tx,
                TENANT_A,
                ACTOR,
                holdInput(REPORTING_EXPORT_RUNS_LIFECYCLE_KEY)
              );
              holdWritten.resolve();
              await commitHold.promise;
            }
          );

          await holdWritten.promise;

          const sweep = purgeExpiredExportRuns(
            asWorker(),
            TENANT_A,
            legalHoldGuardPortAdapter,
            { rootPath: exportRoot }
          );

          await waitForLockWaiter("ShareLock", TENANT_A);
          expect(existsSync(run.path)).toBe(true);
          commitHold.resolve();
          await hold;

          expect((await sweep).skippedForLegalHold).toBe(true);
          expect(existsSync(run.path)).toBe(true);
          expect(await exportRunIds()).toEqual(new Set([run.id]));
        }
      );

      workerTest(
        "a batch that dies after removing a file rolls back; the row survives and the next pass finishes it (ENOENT is removed)",
        async () => {
          const run = await seedExpiredExport();

          // The file is removed inside the batch's transaction, then the
          // connection is killed before COMMIT: the real crash this edge is about.
          await expect(
            purgeExpiredExportRuns(
              asWorker(),
              TENANT_A,
              legalHoldGuardPortAdapter,
              {
                rootPath: exportRoot,
                removeArtifact: async (_tenant, path) => {
                  rmSync(path);
                  await getAdminSql()`
                    SELECT pg_terminate_backend(pid)
                    FROM pg_stat_activity
                    WHERE usename = 'awcms_worker'
                      AND pid <> pg_backend_pid()
                      AND state = 'idle in transaction'
                  `;

                  return "removed";
                }
              }
            )
          ).rejects.toThrow();
          resetDatabaseCircuitBreakerForTests();

          // Rolled back: the row survives, pointing at a file that is gone.
          expect(existsSync(run.path)).toBe(false);
          expect(await exportRunIds()).toEqual(new Set([run.id]));

          const next = await purgeExpiredExportRuns(
            asWorker(),
            TENANT_A,
            legalHoldGuardPortAdapter,
            { rootPath: exportRoot }
          );

          expect(next.purgedRows).toBe(1);
          expect(next.artifactFailures).toBe(0);
          expect(await exportRunIds()).toEqual(new Set());
        }
      );
    });

    describe("hold creation that cannot get the lock in time", () => {
      workerTest(
        "a creator whose wait outlasts its statement timeout is refused with LegalHoldLockTimeoutError and no hold exists",
        async () => {
          await seedOldInbox();

          const { guard, reached, proceed } = pausingGuard(
            legalHoldGuardPortAdapter
          );
          const sweep = purgeSyncInbox(asWorker(), TENANT_A, guard);

          await reached.promise;

          const refused = withTenantOrThrow(
            getRuntimeSql(),
            TENANT_A,
            async (tx) => {
              await tx`SET LOCAL statement_timeout = 300`;

              return createLegalHold(
                tx,
                TENANT_A,
                ACTOR,
                holdInput(SYNC_INBOX_LIFECYCLE_KEY)
              );
            }
          );

          await expect(refused).rejects.toBeInstanceOf(
            LegalHoldLockTimeoutError
          );

          proceed.resolve();
          await sweep;

          const holds = (await getAdminSql()`
          SELECT count(*)::int AS n FROM awcms_data_lifecycle_legal_holds
          WHERE tenant_id = ${TENANT_A}
        `) as { n: number }[];

          expect(holds[0]!.n).toBe(0);
        }
      );
    });

    describe("scope of the lock", () => {
      workerTest(
        "another tenant's sweep and its hold creation never wait for each other",
        async () => {
          await seedOldInbox(TENANT_A);

          const { guard, reached, proceed } = pausingGuard(
            legalHoldGuardPortAdapter
          );
          const sweep = purgeSyncInbox(asWorker(), TENANT_A, guard);

          await reached.promise;

          // Tenant A's batch holds its shared lock; tenant B is unaffected.
          const other = await createHold(TENANT_B, null);

          expect(other.ok).toBe(true);

          proceed.resolve();
          await sweep;
        }
      );

      workerTest(
        "two sweeps of the same tenant do not block each other (shared mode)",
        async () => {
          await seedOldInbox();

          const { guard, reached, proceed } = pausingGuard(
            legalHoldGuardPortAdapter
          );
          const slow = purgeSyncInbox(asWorker(), TENANT_A, guard);

          await reached.promise;

          // While the first batch holds the shared lock, a second sweep of the
          // same tenant (another descriptor, so another job's batch) completes.
          const concurrent = await withTenantOrThrow(
            getRuntimeSql(),
            TENANT_A,
            async (tx) =>
              legalHoldGuardPortAdapter.isDescriptorHeld(
                tx,
                TENANT_A,
                SYNC_CONFLICTS_LIFECYCLE_KEY
              )
          );

          expect(concurrent).toBe(false);

          proceed.resolve();
          await slow;
        }
      );

      workerTest(
        "releasing a hold takes no lock: it completes while a sweep batch is in flight",
        async () => {
          await seedOldInbox();

          // A hold on ANOTHER descriptor, so the inbox sweep is not held.
          const created = await createHold(
            TENANT_A,
            SYNC_CONFLICTS_LIFECYCLE_KEY
          );

          expect(created.ok).toBe(true);

          const holdId = created.ok ? created.hold.id : "";
          const { guard, reached, proceed } = pausingGuard(
            legalHoldGuardPortAdapter
          );
          const sweep = purgeSyncInbox(asWorker(), TENANT_A, guard);

          await reached.promise;

          const released = await withTenantOrThrow(
            getRuntimeSql(),
            TENANT_A,
            (tx) =>
              releaseLegalHold(tx, TENANT_A, ACTOR, holdId, {
                releaseReason: "The matter was settled; release approved."
              })
          );

          expect(released.ok).toBe(true);

          proceed.resolve();
          await sweep;
        }
      );

      test("an upper-case tenant id names the same lock as the lower-case one", async () => {
        const first = deferred();
        const release = deferred();
        const holder = withTenantOrThrow(
          getRuntimeSql(),
          TENANT_A,
          async (tx) => {
            await lockTenantRetentionExclusive(tx, TENANT_A.toUpperCase());
            first.resolve();
            await release.promise;
          }
        );

        await first.promise;

        const probe = (await withTenantOrThrow(
          getRuntimeSql(),
          TENANT_A,
          (tx) => tx`
          SELECT pg_try_advisory_xact_lock(
            ${TENANT_RETENTION_LOCK_NAMESPACE}::int4,
            hashtext(${TENANT_A.toLowerCase()}::uuid::text)
          ) AS acquired
        `
        )) as { acquired: boolean }[];

        expect(probe[0]!.acquired).toBe(false);

        release.resolve();
        await holder;
      });

      test("the lock is released at COMMIT: a hold created afterwards is not blocked", async () => {
        const created = await createHold(TENANT_A, null);

        expect(created.ok).toBe(true);

        const again = await createHold(TENANT_A, SYNC_INBOX_LIFECYCLE_KEY);

        expect(again.ok).toBe(true);
      });
    });
  }
);
