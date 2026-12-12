/**
 * Retention of `awcms_sync_inbox` and `awcms_sync_conflicts` (Issue #1695,
 * epic #1397; owner decisions of 6 and 10 December 2026, class
 * "Antrean/arsip") against a real PostgreSQL:
 *
 *   - inbox rows go 90 days after `received_at`, processed or not;
 *   - conflicts go 90 days after `resolved_at`, only when `resolved`; an OPEN
 *     conflict is never deleted, at any age.
 *
 * Every age is written with the DATABASE clock (`now() - make_interval(...)`),
 * never a JS `Date`: the purge and the `sql/990` floors both compare with the
 * database's `now()`. Boundaries are probed an hour either side of the window.
 *
 * The scheduled path is run AS `awcms_worker` (a real login, not `SET ROLE` from
 * a superuser), because the point of `sql/990` is what that role cannot do:
 *   - it can read four columns per table and DELETE, nothing else;
 *   - its DELETE is bounded per row by a RESTRICTIVE policy, so even an
 *     unconditional `DELETE FROM ...` removes only rows past the window.
 * `awcms_app` (every request path) cannot delete (`sql/991`) and cannot back-date
 * the clocks the floors rest on (`sql/997`, `sql/998`; audit M-1 of PR #1951).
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
  assertRejected,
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
import type { LegalHoldGuardPort } from "../../src/modules/_shared/ports/legal-hold-guard-port";
import { legalHoldGuardPortAdapter } from "../../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import { createLegalHold } from "../../src/modules/data-lifecycle/application/legal-hold-service";
import {
  SYNC_RETENTION_FLOOR_POLICIES,
  pinPolicyExpression
} from "../../scripts/security-readiness";
import {
  assertSyncRetentionWorkerRole,
  runSyncRetentionPurge
} from "../../scripts/sync-retention-purge";
import {
  previewSyncRetention,
  purgeSyncConflicts,
  purgeSyncInbox
} from "../../src/modules/sync-storage/application/sync-retention-purge";
import {
  SYNC_CONFLICTS_LIFECYCLE_KEY,
  SYNC_INBOX_LIFECYCLE_KEY
} from "../../src/modules/sync-storage/module";

const TENANT_A = "a1695a00-0000-4000-8000-00000000000a";
const TENANT_B = "a1695a00-0000-4000-8000-00000000000b";
/** Not `active`: the job must reach them all. */
const TENANT_SUSPENDED = "a1695a00-0000-4000-8000-00000000000c";
const TENANT_INACTIVE = "a1695a00-0000-4000-8000-00000000000d";
const ACTOR = "a1695a00-0000-4000-8000-0000000000cc";
const noHold: LegalHoldGuardPort = { isDescriptorHeld: async () => false };

const HOURS_PER_DAY = 24;
const days = (n: number): number => n * HOURS_PER_DAY;

const NODES = new Map<string, string>();

async function expectRefused(
  promise: Promise<unknown>,
  what: string,
  code: string
): Promise<void> {
  let error: Error & { errno?: unknown };

  try {
    error = (await assertRejected(promise, what)) as typeof error;
  } finally {
    resetDatabaseCircuitBreakerForTests();
  }

  expect(String(error.errno), `${what}: ${error.message}`).toBe(code);
}

async function seedTenants(): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES
      (${TENANT_A}, 'tenant-a-1695', 'Tenant A', 'active'),
      (${TENANT_B}, 'tenant-b-1695', 'Tenant B', 'active'),
      (${TENANT_SUSPENDED}, 'tenant-s-1695', 'Tenant S', 'suspended'),
      (${TENANT_INACTIVE}, 'tenant-i-1695', 'Tenant I', 'inactive')
    ON CONFLICT (id) DO NOTHING
  `;

  for (const tenantId of [
    TENANT_A,
    TENANT_B,
    TENANT_SUSPENDED,
    TENANT_INACTIVE
  ]) {
    const rows = (await admin`
      INSERT INTO awcms_sync_nodes (tenant_id, node_code, node_name)
      VALUES (${tenantId}, 'node-1695', 'Node')
      ON CONFLICT (tenant_id, node_code) DO UPDATE SET node_name = 'Node'
      RETURNING id
    `) as { id: string }[];

    NODES.set(tenantId, rows[0]!.id);
  }
}

type SeedInbox = {
  tenantId?: string;
  /** Age since `received_at`, in hours, on the DATABASE clock. */
  ageHours: number;
  status?: "received" | "applied" | "rejected";
};

/** Seeded by the superuser: it bypasses RLS, so the row lands where it is told. */
async function seedInbox(input: SeedInbox): Promise<string> {
  const tenantId = input.tenantId ?? TENANT_A;
  const rows = (await getAdminSql()`
    INSERT INTO awcms_sync_inbox
      (tenant_id, node_id, batch_id, event_type, aggregate_type, aggregate_id,
       payload_json, status, received_at)
    VALUES
      (${tenantId}, ${NODES.get(tenantId)!}, ${crypto.randomUUID()},
       'created', 'example', ${crypto.randomUUID()},
       ${JSON.stringify({ note: "synthetic" })}::jsonb,
       ${input.status ?? "received"},
       now() - make_interval(hours => ${input.ageHours}::int))
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

type SeedConflict = {
  tenantId?: string;
  status: "open" | "resolved";
  /** Hours since `resolved_at`; `null` leaves it NULL. */
  resolvedAgeHours: number | null;
  /** Hours since `created_at`; defaults to the resolution age plus a day. */
  createdAgeHours?: number;
};

async function seedConflict(input: SeedConflict): Promise<string> {
  const tenantId = input.tenantId ?? TENANT_A;
  const createdAge =
    input.createdAgeHours ?? (input.resolvedAgeHours ?? 0) + days(1);
  const rows = (await getAdminSql()`
    INSERT INTO awcms_sync_conflicts
      (tenant_id, node_id, batch_id, aggregate_type, aggregate_id,
       conflict_type, payload_json, status, resolution, resolution_note,
       resolved_by, resolved_at, created_at)
    VALUES
      (${tenantId}, ${NODES.get(tenantId)!}, ${crypto.randomUUID()},
       'example', ${crypto.randomUUID()}, 'version_mismatch',
       ${JSON.stringify({ note: "synthetic" })}::jsonb,
       ${input.status},
       ${input.status === "resolved" ? "keep_existing" : null},
       ${input.status === "resolved" ? "synthetic note" : null},
       ${input.status === "resolved" ? ACTOR : null},
       now() - make_interval(hours => ${input.resolvedAgeHours}::int),
       now() - make_interval(hours => ${createdAge}::int))
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function ids(
  table: "awcms_sync_inbox" | "awcms_sync_conflicts",
  tenantId = TENANT_A
): Promise<Set<string>> {
  const rows = (await getAdminSql().unsafe(
    `SELECT id FROM ${table} WHERE tenant_id = $1`,
    [tenantId]
  )) as { id: string }[];

  return new Set(rows.map((row) => row.id));
}

async function holdOn(
  tenantId: string,
  descriptorKey: string | null
): Promise<void> {
  await withTenantOrThrow(getRuntimeSql(), tenantId, (tx) =>
    createLegalHold(tx, tenantId, ACTOR, {
      descriptorKey,
      scopeDescription: "Preserve data for an ongoing legal matter.",
      reason: "Litigation hold opened 2026-12 - do not purge.",
      authorityReference: "Court order 2026-12-CV-001",
      endsAt: null
    })
  );
}

const suite = integrationEnabled ? describe : describe.skip;

suite("sync_storage retention (integration, Issue #1695)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });
  afterAll(async () => {
    await teardownIntegrationDatabase();
  });
  beforeEach(async () => {
    await resetDatabase();
    await reassertRuntimeRoleLogins();
    await seedTenants();
  });

  const asWorker = (): Bun.SQL => getWorkerRoleSql();
  const asApp = (): Bun.SQL => getRuntimeSql();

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

  describe("the inbox: 90 days after received_at, processed or not", () => {
    workerTest(
      "boundary: 90 days minus an hour is kept, 90 days plus an hour is deleted, whatever the status",
      async () => {
        const young = await seedInbox({ ageHours: days(90) - 1 });
        const youngApplied = await seedInbox({
          ageHours: days(89),
          status: "applied"
        });
        const oldReceived = await seedInbox({
          ageHours: days(90) + 1,
          status: "received"
        });
        const oldApplied = await seedInbox({
          ageHours: days(120),
          status: "applied"
        });
        const oldRejected = await seedInbox({
          ageHours: days(400),
          status: "rejected"
        });

        const result = await purgeSyncInbox(asWorker(), TENANT_A, noHold);

        expect(result).toEqual({ purgedRows: 3, skippedForLegalHold: false });
        expect(await ids("awcms_sync_inbox")).toEqual(
          new Set([young, youngApplied])
        );
        expect(oldReceived).not.toBe(oldApplied);
        expect(oldRejected).not.toBe(oldApplied);
      }
    );

    workerTest(
      "is bounded per batch and finishes over several passes",
      async () => {
        for (let i = 0; i < 5; i += 1) await seedInbox({ ageHours: days(100) });

        const first = await purgeSyncInbox(asWorker(), TENANT_A, noHold, {
          batchLimit: 2
        });

        expect(first.purgedRows).toBe(2);
        expect((await ids("awcms_sync_inbox")).size).toBe(3);

        const second = await purgeSyncInbox(asWorker(), TENANT_A, noHold, {
          batchLimit: 2
        });
        const third = await purgeSyncInbox(asWorker(), TENANT_A, noHold, {
          batchLimit: 2
        });
        const fourth = await purgeSyncInbox(asWorker(), TENANT_A, noHold, {
          batchLimit: 2
        });

        expect([
          second.purgedRows,
          third.purgedRows,
          fourth.purgedRows
        ]).toEqual([2, 1, 0]);
      }
    );

    workerTest(
      "writes one audit event with counts only, never a payload",
      async () => {
        await seedInbox({ ageHours: days(100) });
        await purgeSyncInbox(asWorker(), TENANT_A, noHold, {
          correlationId: "corr-1695"
        });

        const events = (await getAdminSql()`
        SELECT resource_type, message, attributes::text AS attributes
        FROM awcms_audit_events
        WHERE tenant_id = ${TENANT_A} AND module_key = 'sync_storage'
          AND action = 'purge'
      `) as { resource_type: string; message: string; attributes: string }[];

        expect(events).toHaveLength(1);
        expect(events[0]!.resource_type).toBe("sync_inbox");
        expect(events[0]!.attributes).toContain('"purgedRows": 1');
        expect(events[0]!.attributes).not.toContain("synthetic");
      }
    );
  });

  describe("the conflicts: 90 days after resolved_at, ONLY when resolved", () => {
    workerTest(
      "an open conflict is never deleted, at any age, and a resolved one only past the window",
      async () => {
        const openYoung = await seedConflict({
          status: "open",
          resolvedAgeHours: null,
          createdAgeHours: days(1)
        });
        const openOld = await seedConflict({
          status: "open",
          resolvedAgeHours: null,
          createdAgeHours: days(2000)
        });
        // Not producible by the resolve endpoint, which writes both columns
        // together; it is what a forged or corrupted row would look like, and
        // the status predicate (twice: purge and floor) must still hold.
        const openWithOldStamp = await seedConflict({
          status: "open",
          resolvedAgeHours: days(500),
          createdAgeHours: days(600)
        });
        const resolvedYoung = await seedConflict({
          status: "resolved",
          resolvedAgeHours: days(90) - 1
        });
        const resolvedOld = await seedConflict({
          status: "resolved",
          resolvedAgeHours: days(90) + 1
        });
        const resolvedAncient = await seedConflict({
          status: "resolved",
          resolvedAgeHours: days(900)
        });
        const resolvedWithoutStamp = await seedConflict({
          status: "resolved",
          resolvedAgeHours: null,
          createdAgeHours: days(900)
        });

        const result = await purgeSyncConflicts(asWorker(), TENANT_A, noHold);

        expect(result).toEqual({ purgedRows: 2, skippedForLegalHold: false });
        expect(await ids("awcms_sync_conflicts")).toEqual(
          new Set([
            openYoung,
            openOld,
            openWithOldStamp,
            resolvedYoung,
            resolvedWithoutStamp
          ])
        );
        expect(resolvedOld).not.toBe(resolvedAncient);
      }
    );

    workerTest(
      "the dry-run count equals what the purge then deletes",
      async () => {
        await seedInbox({ ageHours: days(100) });
        await seedInbox({ ageHours: days(10) });
        await seedConflict({ status: "open", resolvedAgeHours: null });
        await seedConflict({ status: "resolved", resolvedAgeHours: days(100) });
        await seedConflict({ status: "resolved", resolvedAgeHours: days(10) });

        const preview = await previewSyncRetention(
          asWorker(),
          TENANT_A,
          noHold
        );

        expect(preview).toEqual({
          inboxRows: 1,
          conflictRows: 1,
          inboxSkippedForLegalHold: false,
          conflictsSkippedForLegalHold: false
        });
        // The preview changed nothing.
        expect((await ids("awcms_sync_inbox")).size).toBe(2);
        expect((await ids("awcms_sync_conflicts")).size).toBe(3);

        const inbox = await purgeSyncInbox(asWorker(), TENANT_A, noHold);
        const conflicts = await purgeSyncConflicts(
          asWorker(),
          TENANT_A,
          noHold
        );

        expect(inbox.purgedRows).toBe(preview.inboxRows);
        expect(conflicts.purgedRows).toBe(preview.conflictRows);
      }
    );
  });

  describe("tenant isolation", () => {
    workerTest("another tenant's rows are untouched", async () => {
      const aOld = await seedInbox({ ageHours: days(100) });
      const bOldInbox = await seedInbox({
        tenantId: TENANT_B,
        ageHours: days(100)
      });
      const bOldConflict = await seedConflict({
        tenantId: TENANT_B,
        status: "resolved",
        resolvedAgeHours: days(100)
      });

      await purgeSyncInbox(asWorker(), TENANT_A, noHold);
      await purgeSyncConflicts(asWorker(), TENANT_A, noHold);

      expect(await ids("awcms_sync_inbox")).toEqual(new Set());
      expect(aOld).not.toBe(bOldInbox);
      expect(await ids("awcms_sync_inbox", TENANT_B)).toEqual(
        new Set([bOldInbox])
      );
      expect(await ids("awcms_sync_conflicts", TENANT_B)).toEqual(
        new Set([bOldConflict])
      );
    });

    workerTest(
      "even an unconditional DELETE in tenant A's context cannot reach tenant B",
      async () => {
        await seedInbox({ ageHours: days(100) });
        const bOld = await seedInbox({
          tenantId: TENANT_B,
          ageHours: days(100)
        });

        await withTenantOrThrow(
          asWorker(),
          TENANT_A,
          (tx) => tx`DELETE FROM awcms_sync_inbox`
        );

        expect(await ids("awcms_sync_inbox", TENANT_B)).toEqual(
          new Set([bOld])
        );
      }
    );
  });

  describe("the floor holds WITHOUT the application (awcms_worker, real login)", () => {
    workerTest(
      "an unconditional DELETE removes only the inbox rows past 90 days",
      async () => {
        const young = await seedInbox({ ageHours: days(10) });
        const justInside = await seedInbox({ ageHours: days(90) - 1 });
        await seedInbox({ ageHours: days(90) + 1, status: "applied" });

        const deleted = (await withTenantOrThrow(
          asWorker(),
          TENANT_A,
          (tx) => tx`DELETE FROM awcms_sync_inbox RETURNING id`
        )) as { id: string }[];

        expect(deleted).toHaveLength(1);
        expect(await ids("awcms_sync_inbox")).toEqual(
          new Set([young, justInside])
        );
      }
    );

    workerTest(
      "an unconditional DELETE removes only RESOLVED conflicts past 90 days, never an open one",
      async () => {
        const open = await seedConflict({
          status: "open",
          resolvedAgeHours: null,
          createdAgeHours: days(3000)
        });
        const openStamped = await seedConflict({
          status: "open",
          resolvedAgeHours: days(900)
        });
        const young = await seedConflict({
          status: "resolved",
          resolvedAgeHours: days(90) - 1
        });
        const old = await seedConflict({
          status: "resolved",
          resolvedAgeHours: days(90) + 1
        });

        const deleted = (await withTenantOrThrow(
          asWorker(),
          TENANT_A,
          (tx) => tx`DELETE FROM awcms_sync_conflicts RETURNING id`
        )) as { id: string }[];

        expect(deleted.map((row) => row.id)).toEqual([old]);
        expect(await ids("awcms_sync_conflicts")).toEqual(
          new Set([open, openStamped, young])
        );
      }
    );

    workerTest(
      "the worker cannot back-date a clock: it holds no UPDATE and no INSERT on either table",
      async () => {
        const inbox = await seedInbox({ ageHours: days(1) });
        const conflict = await seedConflict({
          status: "open",
          resolvedAgeHours: null
        });
        const node = NODES.get(TENANT_A)!;

        const attempts: [string, (tx: Bun.SQL) => Promise<unknown>][] = [
          [
            "back-dating received_at",
            (tx) =>
              tx`UPDATE awcms_sync_inbox
                 SET received_at = now() - interval '999 days' WHERE id = ${inbox}`
          ],
          [
            "resolving a conflict",
            (tx) =>
              tx`UPDATE awcms_sync_conflicts
                 SET status = 'resolved', resolved_at = now() - interval '999 days'
                 WHERE id = ${conflict}`
          ],
          [
            "inserting an inbox row",
            (tx) =>
              tx`INSERT INTO awcms_sync_inbox
                   (tenant_id, node_id, batch_id, event_type, aggregate_type, payload_json)
                 VALUES (${TENANT_A}, ${node}, 'b', 'e', 'a', '{}'::jsonb)`
          ],
          [
            "inserting a conflict",
            (tx) =>
              tx`INSERT INTO awcms_sync_conflicts
                   (tenant_id, node_id, batch_id, aggregate_type, aggregate_id,
                    conflict_type, payload_json)
                 VALUES (${TENANT_A}, ${node}, 'b', 'a', ${crypto.randomUUID()},
                    'version_mismatch', '{}'::jsonb)`
          ]
        ];

        for (const [what, statement] of attempts) {
          await expectRefused(
            withTenantOrThrow(asWorker(), TENANT_A, statement),
            `the worker ${what}`,
            "42501"
          );
        }
      }
    );

    workerTest(
      "the worker cannot read the held columns (payload_json, resolution_note)",
      async () => {
        await seedInbox({ ageHours: days(1) });
        await seedConflict({ status: "resolved", resolvedAgeHours: days(1) });

        for (const statement of [
          (tx: Bun.SQL) => tx`SELECT payload_json FROM awcms_sync_inbox`,
          (tx: Bun.SQL) => tx`SELECT payload_json FROM awcms_sync_conflicts`,
          (tx: Bun.SQL) => tx`SELECT resolution_note FROM awcms_sync_conflicts`,
          (tx: Bun.SQL) => tx`SELECT * FROM awcms_sync_inbox`
        ]) {
          await expectRefused(
            withTenantOrThrow(asWorker(), TENANT_A, statement),
            "the worker reading a held column",
            "42501"
          );
        }
      }
    );
  });

  describe("awcms_app (every request path) still cannot delete", () => {
    test("DELETE is refused on both tables, even for a row past the window", async () => {
      await seedInbox({ ageHours: days(400) });
      await seedConflict({ status: "resolved", resolvedAgeHours: days(400) });

      await expectRefused(
        withTenantOrThrow(
          asApp(),
          TENANT_A,
          (tx) => tx`DELETE FROM awcms_sync_inbox`
        ),
        "the app role deleting inbox rows",
        "42501"
      );
      await expectRefused(
        withTenantOrThrow(
          asApp(),
          TENANT_A,
          (tx) => tx`DELETE FROM awcms_sync_conflicts`
        ),
        "the app role deleting conflicts",
        "42501"
      );
      expect((await ids("awcms_sync_inbox")).size).toBe(1);
      expect((await ids("awcms_sync_conflicts")).size).toBe(1);
    });
  });

  describe("awcms_app cannot back-date the clocks the floors rest on (audit M-1 of PR #1951)", () => {
    const BACKDATE = days(100);

    /** The two UPDATE attacks the audit ran, as the real `awcms_app` login. */
    test("attack 1: an OPEN conflict cannot be marked resolved with a back-dated stamp", async () => {
      const open = await seedConflict({
        status: "open",
        resolvedAgeHours: null,
        createdAgeHours: days(1)
      });

      await expectRefused(
        withTenantOrThrow(
          asApp(),
          TENANT_A,
          (tx) => tx`UPDATE awcms_sync_conflicts
                     SET status = 'resolved',
                         resolved_at = now() - make_interval(hours => ${BACKDATE}::int)
                     WHERE id = ${open}`
        ),
        "the app role back-dating the resolution of an open conflict",
        "23514"
      );

      const rows = (await getAdminSql()`
        SELECT status, resolved_at FROM awcms_sync_conflicts WHERE id = ${open}
      `) as { status: string; resolved_at: Date | null }[];

      expect(rows[0]).toEqual({ status: "open", resolved_at: null });
    });

    test("attack 2: a young inbox row cannot have received_at moved into the past (no UPDATE privilege)", async () => {
      const young = await seedInbox({ ageHours: 1 });

      await expectRefused(
        withTenantOrThrow(
          asApp(),
          TENANT_A,
          (tx) => tx`UPDATE awcms_sync_inbox
                     SET received_at = now() - make_interval(hours => ${BACKDATE}::int)
                     WHERE id = ${young}`
        ),
        "the app role back-dating an inbox row",
        "42501"
      );

      const rows = (await getAdminSql()`
        SELECT received_at > now() - interval '1 day' AS young
        FROM awcms_sync_inbox WHERE id = ${young}
      `) as { young: boolean }[];

      expect(rows[0]!.young).toBe(true);
    });

    test("the app role holds no UPDATE on the inbox, at table or column level, and keeps it on conflicts", async () => {
      const rows = (await getAdminSql()`
        SELECT has_table_privilege('awcms_app', 'awcms_sync_inbox', 'UPDATE') AS inbox_table,
               has_any_column_privilege('awcms_app', 'awcms_sync_inbox', 'UPDATE') AS inbox_column,
               has_table_privilege('awcms_app', 'awcms_sync_conflicts', 'UPDATE') AS conflicts_table
      `) as {
        inbox_table: boolean;
        inbox_column: boolean;
        conflicts_table: boolean;
      }[];

      expect(rows[0]).toEqual({
        inbox_table: false,
        inbox_column: false,
        conflicts_table: true
      });
    });

    test("a FUTURE resolved_at is refused as well: the stamp is the transaction clock", async () => {
      const open = await seedConflict({
        status: "open",
        resolvedAgeHours: null,
        createdAgeHours: days(1)
      });

      await expectRefused(
        withTenantOrThrow(
          asApp(),
          TENANT_A,
          (tx) => tx`UPDATE awcms_sync_conflicts
                     SET status = 'resolved', resolved_at = now() + interval '1 day'
                     WHERE id = ${open}`
        ),
        "the app role resolving at a future clock",
        "23514"
      );
      await expectRefused(
        withTenantOrThrow(
          asApp(),
          TENANT_A,
          (tx) => tx`UPDATE awcms_sync_conflicts
                     SET status = 'resolved', resolved_at = NULL
                     WHERE id = ${open}`
        ),
        "the app role resolving with no clock",
        "23514"
      );
    });

    test("the legitimate resolution (what the resolve endpoint writes) still succeeds, and stamps the database clock", async () => {
      const open = await seedConflict({
        status: "open",
        resolvedAgeHours: null,
        createdAgeHours: days(1)
      });

      await withTenantOrThrow(
        asApp(),
        TENANT_A,
        (tx) => tx`UPDATE awcms_sync_conflicts
                   SET status = 'resolved', resolution = 'keep_existing',
                       resolution_note = 'synthetic', resolved_by = ${ACTOR},
                       resolved_at = now()
                   WHERE id = ${open}`
      );

      const rows = (await getAdminSql()`
        SELECT status, resolved_at > now() - interval '1 minute' AS fresh
        FROM awcms_sync_conflicts WHERE id = ${open}
      `) as { status: string; fresh: boolean }[];

      expect(rows[0]).toEqual({ status: "resolved", fresh: true });
    });

    test("a RESOLVED conflict is final: no UPDATE of any column, no reopening, no moving the clock", async () => {
      const resolved = await seedConflict({
        status: "resolved",
        resolvedAgeHours: days(1)
      });

      for (const [what, statement] of [
        [
          "moving resolved_at back",
          (tx: Bun.SQL) => tx`UPDATE awcms_sync_conflicts
              SET resolved_at = now() - make_interval(hours => ${BACKDATE}::int)
              WHERE id = ${resolved}`
        ],
        [
          "reopening it",
          (tx: Bun.SQL) => tx`UPDATE awcms_sync_conflicts
              SET status = 'open', resolved_at = NULL WHERE id = ${resolved}`
        ],
        [
          "re-resolving it at now()",
          (tx: Bun.SQL) => tx`UPDATE awcms_sync_conflicts
              SET status = 'resolved', resolved_at = now() WHERE id = ${resolved}`
        ],
        [
          "editing its note",
          (tx: Bun.SQL) => tx`UPDATE awcms_sync_conflicts
              SET resolution_note = 'rewritten' WHERE id = ${resolved}`
        ]
      ] as const) {
        await expectRefused(
          withTenantOrThrow(asApp(), TENANT_A, statement),
          `the app role ${what}`,
          "23514"
        );
      }
    });

    workerTest(
      "after both refused attacks, the nightly worker pass deletes neither row",
      async () => {
        const open = await seedConflict({
          status: "open",
          resolvedAgeHours: null,
          createdAgeHours: days(1)
        });
        const young = await seedInbox({ ageHours: 1 });

        await withTenantOrThrow(
          asApp(),
          TENANT_A,
          (tx) => tx`UPDATE awcms_sync_conflicts
                     SET status = 'resolved',
                         resolved_at = now() - make_interval(hours => ${BACKDATE}::int)
                     WHERE id = ${open}`
        ).catch(() => undefined);
        resetDatabaseCircuitBreakerForTests();
        await withTenantOrThrow(
          asApp(),
          TENANT_A,
          (tx) => tx`UPDATE awcms_sync_inbox
                     SET received_at = now() - make_interval(hours => ${BACKDATE}::int)
                     WHERE id = ${young}`
        ).catch(() => undefined);
        resetDatabaseCircuitBreakerForTests();

        await runSyncRetentionPurge(asWorker(), {
          correlationId: "m1-1695",
          dryRun: false
        } as never);

        expect((await ids("awcms_sync_conflicts")).has(open)).toBe(true);
        expect((await ids("awcms_sync_inbox")).has(young)).toBe(true);
      }
    );

    test("the guard does not bind a superuser or the owner (the documented boundary)", async () => {
      const resolved = await seedConflict({
        status: "resolved",
        resolvedAgeHours: days(1)
      });

      await getAdminSql()`
        UPDATE awcms_sync_conflicts SET resolution_note = 'repaired by an operator'
        WHERE id = ${resolved}
      `;

      const rows = (await getAdminSql()`
        SELECT resolution_note FROM awcms_sync_conflicts WHERE id = ${resolved}
      `) as { resolution_note: string }[];

      expect(rows[0]!.resolution_note).toBe("repaired by an operator");
    });
  });

  describe("the job refuses to start on any role but awcms_worker (audit L-1 of PR #1951)", () => {
    workerTest("awcms_worker passes the start-up check", async () => {
      await assertSyncRetentionWorkerRole(asWorker());
    });

    test("awcms_app (what the worker client falls back to) is refused, naming roles and the env var only", async () => {
      const error = (await assertRejected(
        assertSyncRetentionWorkerRole(asApp()),
        "the job started as awcms_app"
      )) as Error;

      expect(error.message).toContain("awcms_worker");
      expect(error.message).toContain("WORKER_DATABASE_URL");
      expect(error.message).not.toMatch(/postgres(ql)?:\/\//);
    });

    test("a superuser or owner connection is refused (the RESTRICTIVE floor would not bind it)", async () => {
      const error = (await assertRejected(
        assertSyncRetentionWorkerRole(getAdminSql()),
        "the job started as a superuser"
      )) as Error;

      expect(error.message).toContain("awcms_worker");
    });
  });

  describe("a legal hold stops the purge", () => {
    workerTest(
      "a tenant-wide hold skips both tables; releasing nothing else changes",
      async () => {
        const inbox = await seedInbox({ ageHours: days(400) });
        const conflict = await seedConflict({
          status: "resolved",
          resolvedAgeHours: days(400)
        });

        await holdOn(TENANT_A, null);

        expect(
          await purgeSyncInbox(asWorker(), TENANT_A, legalHoldGuardPortAdapter)
        ).toEqual({ purgedRows: 0, skippedForLegalHold: true });
        expect(
          await purgeSyncConflicts(
            asWorker(),
            TENANT_A,
            legalHoldGuardPortAdapter
          )
        ).toEqual({ purgedRows: 0, skippedForLegalHold: true });
        expect(await ids("awcms_sync_inbox")).toEqual(new Set([inbox]));
        expect(await ids("awcms_sync_conflicts")).toEqual(new Set([conflict]));
      }
    );

    workerTest(
      "a hold on one descriptor stops that table only, and only for that tenant",
      async () => {
        const inboxA = await seedInbox({ ageHours: days(400) });
        await seedConflict({ status: "resolved", resolvedAgeHours: days(400) });
        const inboxB = await seedInbox({
          tenantId: TENANT_B,
          ageHours: days(400)
        });

        await holdOn(TENANT_A, SYNC_INBOX_LIFECYCLE_KEY);

        const inbox = await purgeSyncInbox(
          asWorker(),
          TENANT_A,
          legalHoldGuardPortAdapter
        );
        const conflicts = await purgeSyncConflicts(
          asWorker(),
          TENANT_A,
          legalHoldGuardPortAdapter
        );
        const otherTenant = await purgeSyncInbox(
          asWorker(),
          TENANT_B,
          legalHoldGuardPortAdapter
        );

        expect(inbox.skippedForLegalHold).toBe(true);
        expect(await ids("awcms_sync_inbox")).toEqual(new Set([inboxA]));
        expect(conflicts).toEqual({
          purgedRows: 1,
          skippedForLegalHold: false
        });
        expect(otherTenant.purgedRows).toBe(1);
        expect((await ids("awcms_sync_inbox", TENANT_B)).has(inboxB)).toBe(
          false
        );
      }
    );

    workerTest(
      "the dry run reports a held table as held, not as rows it would delete",
      async () => {
        await seedConflict({ status: "resolved", resolvedAgeHours: days(400) });
        await holdOn(TENANT_A, SYNC_CONFLICTS_LIFECYCLE_KEY);

        const preview = await previewSyncRetention(
          asWorker(),
          TENANT_A,
          legalHoldGuardPortAdapter
        );

        expect(preview.conflictRows).toBe(0);
        expect(preview.conflictsSkippedForLegalHold).toBe(true);
      }
    );
  });

  describe("the job (runSyncRetentionPurge) visits EVERY tenant", () => {
    workerTest(
      "a suspended and an inactive tenant's expired rows are purged like an active one's",
      async () => {
        const kept: string[] = [];

        for (const tenantId of [TENANT_A, TENANT_SUSPENDED, TENANT_INACTIVE]) {
          await seedInbox({ tenantId, ageHours: days(100) });
          await seedConflict({
            tenantId,
            status: "resolved",
            resolvedAgeHours: days(100)
          });
          await seedConflict({
            tenantId,
            status: "open",
            resolvedAgeHours: null,
            createdAgeHours: days(500)
          });
          kept.push(
            await seedInbox({ tenantId, ageHours: days(5) }),
            await seedConflict({
              tenantId,
              status: "resolved",
              resolvedAgeHours: days(5)
            })
          );
        }

        const result = await runSyncRetentionPurge(
          asWorker(),
          { dryRun: false, correlationId: "corr-all-tenants" },
          {}
        );

        expect(result.failed).toEqual([]);
        expect(result.tenantsChecked).toBe(4);
        expect(result.inboxRowsDeleted).toBe(3);
        expect(result.conflictRowsDeleted).toBe(3);

        for (const tenantId of [TENANT_A, TENANT_SUSPENDED, TENANT_INACTIVE]) {
          expect((await ids("awcms_sync_inbox", tenantId)).size).toBe(1);
          // The young resolved one and the open one stay.
          expect((await ids("awcms_sync_conflicts", tenantId)).size).toBe(2);
        }
      }
    );

    workerTest(
      "--dry-run counts across every tenant and deletes nothing",
      async () => {
        await seedInbox({ tenantId: TENANT_SUSPENDED, ageHours: days(100) });
        await seedConflict({
          tenantId: TENANT_INACTIVE,
          status: "resolved",
          resolvedAgeHours: days(100)
        });

        const result = await runSyncRetentionPurge(
          asWorker(),
          { dryRun: true, correlationId: "corr-dry" },
          {}
        );

        expect(result.inboxRowsDeleted).toBe(1);
        expect(result.conflictRowsDeleted).toBe(1);
        expect((await ids("awcms_sync_inbox", TENANT_SUSPENDED)).size).toBe(1);
        expect((await ids("awcms_sync_conflicts", TENANT_INACTIVE)).size).toBe(
          1
        );
      }
    );

    workerTest(
      "a tenant held by a legal hold is skipped and named; the others are purged",
      async () => {
        await seedInbox({ tenantId: TENANT_A, ageHours: days(100) });
        await seedInbox({ tenantId: TENANT_SUSPENDED, ageHours: days(100) });
        await holdOn(TENANT_SUSPENDED, null);

        const result = await runSyncRetentionPurge(
          asWorker(),
          { dryRun: false, correlationId: "corr-hold" },
          {}
        );

        expect(result.inboxTenantsHeld).toEqual([TENANT_SUSPENDED]);
        expect(result.inboxRowsDeleted).toBe(1);
        expect((await ids("awcms_sync_inbox", TENANT_SUSPENDED)).size).toBe(1);
      }
    );

    workerTest(
      "one tenant's failure does not stop the others, and the other table still runs for it",
      async () => {
        await seedInbox({ tenantId: TENANT_A, ageHours: days(100) });
        await seedInbox({ tenantId: TENANT_B, ageHours: days(100) });
        await seedConflict({
          tenantId: TENANT_B,
          status: "resolved",
          resolvedAgeHours: days(100)
        });
        await seedInbox({ tenantId: TENANT_SUSPENDED, ageHours: days(100) });

        // Fails only for tenant B's INBOX pass.
        const flaky: LegalHoldGuardPort = {
          isDescriptorHeld: async (_tx, tenantId, key) => {
            if (tenantId === TENANT_B && key === SYNC_INBOX_LIFECYCLE_KEY) {
              throw new Error("synthetic guard failure");
            }

            return false;
          }
        };

        const result = await runSyncRetentionPurge(
          asWorker(),
          { dryRun: false, correlationId: "corr-flaky" },
          { legalHoldGuard: flaky }
        );

        // Named, with the table: this is what turns the run `partial` (non-zero exit).
        expect(result.failed).toHaveLength(1);
        expect(result.failed[0]).toMatchObject({
          tenantId: TENANT_B,
          table: "inbox"
        });
        // The failed tenant's inbox is still held past retention...
        expect((await ids("awcms_sync_inbox", TENANT_B)).size).toBe(1);
        // ...but the tenants after it, and its own conflicts, were purged.
        expect((await ids("awcms_sync_inbox", TENANT_A)).size).toBe(0);
        expect((await ids("awcms_sync_inbox", TENANT_SUSPENDED)).size).toBe(0);
        expect((await ids("awcms_sync_conflicts", TENANT_B)).size).toBe(0);
      }
    );

    workerTest(
      "a tenant that hits the pass cap is named as backlog",
      async () => {
        for (let i = 0; i < 3; i += 1) {
          await seedInbox({ tenantId: TENANT_A, ageHours: days(100) });
        }

        const result = await runSyncRetentionPurge(
          asWorker(),
          { dryRun: false, correlationId: "corr-backlog" },
          { batchLimit: 1, maxPasses: 2 }
        );

        expect(result.tenantsWithBacklog).toEqual([
          { tenantId: TENANT_A, table: "inbox" }
        ]);
        expect((await ids("awcms_sync_inbox", TENANT_A)).size).toBe(1);
      }
    );
  });

  describe("security:readiness pins", () => {
    const pins = async (statements: string[]): Promise<string[]> => {
      const admin = getAdminSql();

      try {
        await admin.begin(async (tx) => {
          for (const statement of statements) await tx.unsafe(statement);

          const found: string[] = [];

          for (const pin of SYNC_RETENTION_FLOOR_POLICIES) {
            const finding = await pinPolicyExpression(
              tx as unknown as Bun.SQL,
              pin
            );

            if (finding) found.push(finding);
          }

          throw Object.assign(new Error("rollback"), { found });
        });
      } catch (error) {
        return (error as { found?: string[] }).found ?? [String(error)];
      }

      return [];
    };

    test("the migrated floors satisfy the pins exactly", async () => {
      expect(await pins([])).toEqual([]);
    });

    test("a dropped status predicate, a widened window, a true-OR and a missing policy turn the pins red", async () => {
      const recreate = (table: string, using: string) => [
        `DROP POLICY ${table}_worker_retention_floor ON ${table}`,
        `CREATE POLICY ${table}_worker_retention_floor ON ${table} AS RESTRICTIVE FOR DELETE TO awcms_worker USING (${using})`
      ];

      for (const statements of [
        // The status predicate dropped: an open conflict becomes deletable.
        recreate(
          "awcms_sync_conflicts",
          "resolved_at < now() - interval '90 days'"
        ),
        // Window widened.
        recreate(
          "awcms_sync_conflicts",
          "status = 'resolved' AND resolved_at < now() - interval '30 days'"
        ),
        recreate("awcms_sync_inbox", "received_at < now() - interval '1 day'"),
        recreate(
          "awcms_sync_inbox",
          "true OR received_at < now() - interval '90 days'"
        ),
        // Floor gone.
        [
          "DROP POLICY awcms_sync_conflicts_worker_retention_floor ON awcms_sync_conflicts"
        ],
        [
          "DROP POLICY awcms_sync_inbox_worker_retention_floor ON awcms_sync_inbox"
        ]
      ]) {
        expect((await pins(statements)).length).toBeGreaterThan(0);
      }
    });
  });
});
