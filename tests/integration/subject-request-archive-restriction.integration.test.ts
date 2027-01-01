/**
 * Data-subject request records and a processing restriction (Issue #2463,
 * ADR-0203 section 7 point 8), against a real PostgreSQL, on the role the job
 * runs as in production (`awcms_worker`) and with two tenants.
 *
 * The table is archived before it is purged. Each row carries its own archive
 * mark (`sql/1320`), so a held row is skipped by itself.
 *
 * MUTATION PROOFS (not run locally; CI only):
 *
 * - Resume the archive after the last archived point again -> "go once the
 *   restriction ends" goes RED.
 * - Restore the barrier for a marked table -> "holds back no other" goes RED.
 * - Drop the mark condition of the purge -> "never purged unarchived" goes RED.
 * - Mark before the artifact is written -> "a failed write" goes RED.
 * - Fire the proposal guard on every column -> "a retention proposal" goes RED.
 * - Mark outside the manifest transaction -> "a failed mark" goes RED.
 * - Return 0 when nothing was marked -> "no row marked" goes RED.
 * - Drop the mark guard -> "the application role" goes RED.
 * - Drop the age from the DELETE floor -> "a young marked record" goes RED.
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
  appRoleActivated,
  assertRejected,
  getAdminSql,
  getAppRoleSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { listModules } from "../../src/modules";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  runGenericArchivePass,
  runGenericPurgePass
} from "../../src/modules/data-lifecycle/application/archive-purge-job";
import { planLifecycleDryRun } from "../../src/modules/data-lifecycle/application/dry-run-planner";
import type { ArchivePort } from "../../src/modules/data-lifecycle/domain/archive-port";

const T1 = "b2463800-0000-4000-8000-00000000000a";
const T2 = "b2463800-0000-4000-8000-00000000000b";

/** Past the retention period of the table (2555 days). */
const OLD_DAYS = 4000;

type Person = { userId: string; profileId: string };

let counter = 0;
const staff = new Map<string, [string, string]>();

let written: string[] = [];
let failWrite = false;
const memoryArchive = {
  kind: "local_offline",
  write: async (input: { rows: Record<string, unknown>[] }) => {
    if (failWrite) throw new Error("the archive is not reachable");

    written.push(...input.rows.map((row) => String(row.id)));

    return {
      artifactLocation: "memory",
      rowCount: input.rows.length,
      checksumHex: "0".repeat(64),
      restoreProcedureRef: "test"
    };
  },
  // The engine marks rows only when the artifact verifies (Issue #1397).
  verify: async () => true
} as unknown as ArchivePort;

function workerReady(): boolean {
  if (workerRoleActivated) return true;

  if (process.env.CI) {
    throw new Error("awcms_worker is not activated, so nothing was tested.");
  }

  return false;
}

async function insertedId(rows: unknown): Promise<string> {
  return (rows as { id: string }[])[0]!.id;
}

function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

async function person(tenant: string): Promise<Person> {
  counter += 1;

  const admin = getAdminSql();
  const profileId = await insertedId(
    await admin`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${tenant}, 'person', ${`Person ${counter}`}) RETURNING id
    `
  );
  const identityId = await insertedId(
    await admin`
      INSERT INTO awcms_identities
        (tenant_id, profile_id, login_identifier, password_hash)
      VALUES (${tenant}, ${profileId}, ${`p-${counter}@example.test`}, 'hash')
      RETURNING id
    `
  );
  const userId = await insertedId(
    await admin`
      INSERT INTO awcms_tenant_users (tenant_id, identity_id)
      VALUES (${tenant}, ${identityId}) RETURNING id
    `
  );

  return { userId, profileId };
}

/** An old record about a person. Requested and decided by two other people. */
async function record(
  tenant: string,
  about: Person,
  options: {
    status?: "disclosed" | "rejected" | "pending_approval";
    ageDays?: number;
  } = {}
): Promise<string> {
  const status = options.status ?? "disclosed";
  const at = daysAgo(options.ageDays ?? OLD_DAYS);
  const [maker, checker] = staff.get(tenant)!;
  const decided = status === "rejected";

  return insertedId(
    await getAdminSql()`
      INSERT INTO awcms_subject_requests
        (tenant_id, subject_tenant_user_id, request_type, status, reason,
         requested_by, decided_by, decided_at, requested_at, created_at)
      VALUES (${tenant}, ${about.userId},
              ${status === "disclosed" ? "export" : "erasure"}, ${status},
              'test', ${maker}, ${decided ? checker : null},
              ${decided ? at : null}, ${at}, ${at})
      RETURNING id
    `
  );
}

/** The records left, with whether each carries the archive mark. */
async function records(tenant: string): Promise<Map<string, boolean>> {
  const rows = (await getAdminSql()`
    SELECT id, archived_at IS NOT NULL AS marked
    FROM awcms_subject_requests WHERE tenant_id = ${tenant}
  `) as { id: string; marked: boolean }[];

  return new Map(rows.map((row) => [row.id, row.marked]));
}

async function restrict(tenant: string, profileId: string): Promise<string> {
  return insertedId(
    await getAdminSql()`
      INSERT INTO awcms_processing_restrictions
        (tenant_id, profile_id, received_at, request_note, recorded_by)
      VALUES (${tenant}, ${profileId}, now(), 'Asked by letter.',
              ${staff.get(tenant)![0]})
      RETURNING id
    `
  );
}

async function lift(id: string): Promise<void> {
  await getAdminSql()`
    UPDATE awcms_processing_restrictions
    SET status = 'applied', decided_by = recorded_by, decided_at = now(),
        decision_reason = 'The request is complete.'
    WHERE id = ${id}
  `;
  await getAdminSql()`
    UPDATE awcms_processing_restrictions
    SET status = 'lifted', lifted_by = recorded_by, lifted_at = now(),
        lift_cause = 'person_ended', lift_reason = 'Ended by letter.'
    WHERE id = ${id}
  `;
}

function descriptor(batchLimit?: number) {
  const found = listModules()
    .flatMap((module) => module.dataLifecycle ?? [])
    .find((entry) => entry.key === "data_lifecycle.subject_requests")!;

  return { ...found, batchLimit: batchLimit ?? found.batchLimit };
}

const cutoff = (): Date => daysAgo(descriptor().defaultRetentionDays);

async function archive(tenant: string, batchLimit?: number): Promise<number> {
  const result = await runGenericArchivePass(
    getWorkerRoleSql(),
    descriptor(batchLimit),
    tenant,
    cutoff(),
    memoryArchive,
    "test-2463"
  );

  return result.count;
}

async function purge(tenant: string, batchLimit?: number): Promise<number> {
  const result = await runGenericPurgePass(
    getWorkerRoleSql(),
    descriptor(batchLimit),
    tenant,
    cutoff(),
    "test-2463"
  );

  return result.count;
}

async function run(tenant: string): Promise<void> {
  await archive(tenant);
  await purge(tenant);
}

const plan = (tenant: string) =>
  withTenantOrThrow(getWorkerRoleSql(), tenant, (tx) =>
    planLifecycleDryRun(tx, descriptor(), tenant, [], new Date())
  );

const suite = integrationEnabled ? describe : describe.skip;

suite("subject request records and a restriction", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    written = [];
    failWrite = false;
    await resetDatabase();

    for (const [tenant, code] of [
      [T1, "sr2463-a"],
      [T2, "sr2463-b"]
    ] as const) {
      await getAdminSql()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenant}, ${code}, ${code})
      `;
      staff.set(tenant, [
        (await person(tenant)).userId,
        (await person(tenant)).userId
      ]);
    }
  });

  test("a held record holds back no other, and goes once the restriction ends", async () => {
    if (!workerReady()) return;

    const held = await person(T1);
    const other = await person(T1);
    const abroad = await person(T2);
    // The held one is the oldest, so it would have been first in line.
    const heldId = await record(T1, held, { ageDays: OLD_DAYS + 100 });
    const otherId = await record(T1, other);
    const abroadId = await record(T2, abroad);
    const request = await restrict(T1, held.profileId);

    await run(T1);
    await run(T2);

    expect(written.sort()).toEqual([otherId, abroadId].sort());
    expect(await records(T1)).toEqual(new Map([[heldId, false]]));
    expect(await records(T2)).toEqual(new Map());

    await lift(request);
    written = [];
    await run(T1);

    // Older than everything already archived, and still archived first.
    expect(written).toEqual([heldId]);
    expect(await records(T1)).toEqual(new Map());
  });

  test("a held or undecided record takes no place in a batch", async () => {
    if (!workerReady()) return;

    const held = await person(T1);
    const other = await person(T1);
    const heldId = await record(T1, held, { ageDays: OLD_DAYS + 200 });
    const openId = await record(T1, other, {
      status: "pending_approval",
      ageDays: OLD_DAYS + 100
    });
    const ids = [
      await record(T1, other, { status: "rejected" }),
      await record(T1, other, { ageDays: OLD_DAYS - 100 })
    ];

    await restrict(T1, held.profileId);

    for (let row = 0; row < ids.length; row += 1) {
      expect(await archive(T1, 1)).toBe(1);
    }
    expect(await archive(T1, 1)).toBe(0);
    expect(written).toEqual(ids);

    for (let row = 0; row < ids.length; row += 1) {
      expect(await purge(T1, 1)).toBe(1);
    }
    expect(await purge(T1, 1)).toBe(0);
    expect([...(await records(T1)).keys()].sort()).toEqual(
      [heldId, openId].sort()
    );
  });

  test("a row is never purged unarchived, and a restriction after the archive still holds it", async () => {
    if (!workerReady()) return;

    const held = await person(T1);
    const other = await person(T1);
    const heldId = await record(T1, held);

    expect(await archive(T1)).toBe(1);

    const request = await restrict(T1, held.profileId);
    // Written after the archive pass, and older than what it wrote.
    const lateId = await record(T1, other, { ageDays: OLD_DAYS + 100 });

    expect(await purge(T1)).toBe(0);
    expect(await records(T1)).toEqual(
      new Map([
        [heldId, true],
        [lateId, false]
      ])
    );

    await lift(request);

    expect(await purge(T1)).toBe(1);
    expect([...(await records(T1)).keys()]).toEqual([lateId]);
  });

  test("a failed write marks nothing, so nothing is purged", async () => {
    if (!workerReady()) return;

    const who = await person(T1);
    const id = await record(T1, who);

    failWrite = true;
    await assertRejected(archive(T1), "the archive write");
    expect(await purge(T1)).toBe(0);
    expect(await records(T1)).toEqual(new Map([[id, false]]));

    failWrite = false;
    await run(T1);
    expect(written).toEqual([id]);
    expect(await records(T1)).toEqual(new Map());
  });

  async function manifests(): Promise<number> {
    const rows = (await getAdminSql()`
      SELECT count(*)::int AS n FROM awcms_data_lifecycle_archive_manifests
      WHERE tenant_id = ${T1}
    `) as { n: number }[];

    return rows[0]!.n;
  }

  test("a failed mark leaves no manifest, and the rows are written again", async () => {
    if (!workerReady()) return;

    const who = await person(T1);
    const id = await record(T1, who);

    await getAdminSql()`
      REVOKE UPDATE (archived_at) ON awcms_subject_requests FROM awcms_worker
    `;

    try {
      // The write succeeds; the transaction after it fails.
      await assertRejected(archive(T1), "the mark");
      resetDatabaseCircuitBreakerForTests();
    } finally {
      await getAdminSql()`
        GRANT UPDATE (archived_at) ON awcms_subject_requests TO awcms_worker
      `;
    }

    expect(written).toEqual([id]);
    expect(await records(T1)).toEqual(new Map([[id, false]]));
    expect(await manifests()).toBe(0);
    expect(await purge(T1)).toBe(0);

    await run(T1);
    expect(written).toEqual([id, id]);
    expect(await records(T1)).toEqual(new Map());
  });

  test("no row marked after a write is an error, not an empty pass", async () => {
    if (!workerReady()) return;

    const who = await person(T1);
    const id = await record(T1, who);
    const admin = getAdminSql();

    // Stands for anything that makes the update change no row.
    await admin.unsafe(`
      CREATE FUNCTION test_2463_skip() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RETURN NULL; END $$
    `);
    await admin.unsafe(`
      CREATE TRIGGER test_2463_skip BEFORE UPDATE ON awcms_subject_requests
      FOR EACH ROW EXECUTE FUNCTION test_2463_skip()
    `);

    try {
      await assertRejected(archive(T1), "a pass that marked nothing");
      resetDatabaseCircuitBreakerForTests();
    } finally {
      await admin.unsafe(
        "DROP TRIGGER test_2463_skip ON awcms_subject_requests"
      );
      await admin.unsafe("DROP FUNCTION test_2463_skip()");
    }

    expect(await records(T1)).toEqual(new Map([[id, false]]));
    expect(await manifests()).toBe(0);
  });

  test("the application role cannot set the mark", async () => {
    if (!workerReady()) return;

    if (!appRoleActivated) {
      if (process.env.CI) throw new Error("awcms_app is not activated.");

      return;
    }

    const who = await person(T1);
    const id = await record(T1, who);

    const refused = (error: Error): void => {
      expect(String((error as { errno?: unknown }).errno)).toBe("42501");
      expect(error.message).toContain("only the archive job marks");
    };

    const update = await assertRejected(
      withTenantOrThrow(getAppRoleSql(), T1, async (tx) => {
        await tx`
          UPDATE awcms_subject_requests SET archived_at = now() WHERE id = ${id}
        `;
      }),
      "a mark set by the application"
    );
    refused(update);
    resetDatabaseCircuitBreakerForTests();
    const insert = await assertRejected(
      withTenantOrThrow(getAppRoleSql(), T1, async (tx) => {
        await tx`
          INSERT INTO awcms_subject_requests
            (tenant_id, subject_tenant_user_id, request_type, status, reason,
             requested_by, archived_at)
          VALUES (${T1}, ${who.userId}, 'erasure', 'pending_approval', 'test',
                  ${staff.get(T1)![0]}, now())
        `;
      }),
      "a new record that claims to be archived"
    );
    refused(insert);
    resetDatabaseCircuitBreakerForTests();
    expect(await records(T1)).toEqual(new Map([[id, false]]));

    // The other columns stay writable.
    await withTenantOrThrow(getAppRoleSql(), T1, async (tx) => {
      await tx`
        UPDATE awcms_subject_requests SET reason = 'changed' WHERE id = ${id}
      `;
    });
  });

  test("a young marked record is not deleted by the worker", async () => {
    if (!workerReady()) return;

    const who = await person(T1);
    const young = await record(T1, who, { ageDays: 700 });
    const old = await record(T1, who, { ageDays: 760 });

    await getAdminSql()`
      UPDATE awcms_subject_requests SET archived_at = now()
      WHERE tenant_id = ${T1}
    `;
    await withTenantOrThrow(getWorkerRoleSql(), T1, async (tx) => {
      await tx`DELETE FROM awcms_subject_requests WHERE tenant_id = ${T1}`;
    });

    expect([...(await records(T1)).keys()]).toEqual([young]);
    expect(old).not.toBe(young);
  });

  test("the dry run counts what may go, and writes nothing", async () => {
    if (!workerReady()) return;

    const held = await person(T1);
    const other = await person(T1);
    const heldId = await record(T1, held);
    const otherId = await record(T1, other);

    await restrict(T1, held.profileId);

    expect(await plan(T1)).toMatchObject({
      eligibleCount: 1,
      purgeableCount: 0,
      blockedCount: 1
    });
    expect(await records(T1)).toEqual(
      new Map([
        [heldId, false],
        [otherId, false]
      ])
    );

    await archive(T1);

    expect(await plan(T1)).toMatchObject({
      eligibleCount: 1,
      archivedCount: 1,
      purgeableCount: 1,
      blockedCount: 0
    });
  });

  test("nothing is archived or deleted when the question cannot be answered", async () => {
    if (!workerReady()) return;

    const who = await person(T1);
    const marked = await record(T1, who);

    await archive(T1);

    const unmarked = await record(T1, who);

    written = [];
    await getAdminSql()`
      REVOKE SELECT (tenant_id, profile_id, status)
      ON awcms_processing_restrictions FROM awcms_worker
    `;

    try {
      await assertRejected(archive(T1), "the archive pass");
      resetDatabaseCircuitBreakerForTests();
      await assertRejected(purge(T1), "the purge pass");
      resetDatabaseCircuitBreakerForTests();
    } finally {
      await getAdminSql()`
        GRANT SELECT (tenant_id, profile_id, status)
        ON awcms_processing_restrictions TO awcms_worker
      `;
    }

    expect(written).toEqual([]);
    expect(await records(T1)).toEqual(
      new Map([
        [marked, true],
        [unmarked, false]
      ])
    );
  });

  test("the database refuses the worker an unarchived delete, and any change but the mark", async () => {
    if (!workerReady()) return;

    const who = await person(T1);
    const id = await record(T1, who);

    await withTenantOrThrow(getWorkerRoleSql(), T1, async (tx) => {
      await tx`DELETE FROM awcms_subject_requests WHERE id = ${id}`;
    });
    expect(await records(T1)).toEqual(new Map([[id, false]]));

    await assertRejected(
      withTenantOrThrow(getWorkerRoleSql(), T1, async (tx) => {
        await tx`
          UPDATE awcms_subject_requests SET reason = 'changed' WHERE id = ${id}
        `;
      }),
      "an update of another column by the worker"
    );
  });

  test("a retention proposal that was rejected is archived and purged by the worker", async () => {
    if (!workerReady()) return;

    const who = await person(T1);
    const at = daysAgo(OLD_DAYS);
    const id = await insertedId(
      await getAdminSql().begin(async (tx) => {
        // A proposal can only be opened pending; this one is already decided.
        await tx`SET LOCAL session_replication_role = replica`;

        return tx`
          INSERT INTO awcms_subject_requests
            (tenant_id, subject_tenant_user_id, request_type, status, reason,
             origin, scope, decided_by, decided_at, requested_at, created_at)
          VALUES (${T1}, ${who.userId}, 'erasure', 'rejected', 'test',
                  'retention_sweep', 'account_class', ${staff.get(T1)![1]},
                  ${at}, ${at}, ${at})
          RETURNING id
        `;
      })
    );

    await run(T1);

    expect(written).toEqual([id]);
    expect(await records(T1)).toEqual(new Map());
  });
});
