/**
 * The sliced stock-ledger reconciliation and its stored verdicts against a real
 * PostgreSQL (Issue #2098, ADR-0126; owner decision of 2026-12-16 on
 * `docs/research/inventory-reconcile-cost-2026-12-16.md`).
 *
 * ## What this proves that unit tests cannot
 *
 *   * `reconcileBalances` is now a walk over per-location, index-only
 *     statements; the unscoped call must still return exactly what the single
 *     whole-tenant statement did (rows, order, shared 500-key cap, key count);
 *   * the job runs as `awcms_worker`, which holds NO privilege on the ledger,
 *     the balances or the verdict table, so everything it does goes through the
 *     two SECURITY DEFINER functions of `sql/950`: they refuse another tenant's
 *     id, they cannot be called by the request role, and the request role
 *     cannot write a verdict;
 *   * the cursor is the staleness of the stored verdicts: a run bounded to one
 *     location resumes with the next never-verified location, and a verified
 *     tenant starts over with the oldest verdict;
 *   * one failing location does not stop the rest of the tenant, and does not
 *     get re-picked within the run;
 *   * a verdict is read back with its age, a stale one is not hidden, and a
 *     location the job never reached is `never_verified`, not `consistent`;
 *   * the append-only ledger is untouched by all of it.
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
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  postMovement,
  type PostActor
} from "../../src/modules/inventory/application/inventory-ledger";
import {
  rebuildBalances,
  reconcileBalances
} from "../../src/modules/inventory/application/inventory-balance-directory";
import { createLocation } from "../../src/modules/inventory/application/inventory-location-directory";
import {
  pickNextLocation,
  runInventoryReconciliation,
  type InventoryReconcileResult
} from "../../src/modules/inventory/application/inventory-reconcile-job";
import { listStoredVerdicts } from "../../src/modules/inventory/application/inventory-reconciliation-verdicts";
import type { PostMovementInput } from "../../src/modules/inventory/domain/inventory-validation";

const TENANT_A = "a2098000-0000-4000-8000-00000000000a";
const TENANT_B = "a2098000-0000-4000-8000-00000000000b";

const ACTOR: PostActor = {
  actorTenantUserId: null,
  correlationId: "corr-2098"
};
const ITEM = { itemType: "commerce.variant", unitCode: "unit" };

let sequence = 0;

function movement(
  locationId: string,
  itemRef: string,
  quantity: string
): PostMovementInput {
  sequence += 1;

  return {
    locationId,
    ...ITEM,
    itemRef,
    movementType: "receive",
    quantity,
    source: {
      sourceType: "pos_order",
      sourceId: `order-${sequence}`,
      sourceLine: "1"
    },
    occurredAt: null,
    reasonCode: null,
    note: null
  };
}

function inTenant<T>(
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
): Promise<T> {
  return withTenantOrThrow(getRuntimeSql(), tenantId, fn);
}

async function newLocation(tenantId: string, code: string): Promise<string> {
  const result = await inTenant(tenantId, (tx) =>
    createLocation(tx, tenantId, null, { code, name: code, officeId: null })
  );

  if (result.outcome !== "created") {
    throw new Error(`fixture: could not create location ${code}`);
  }

  return result.location.id;
}

async function receive(
  tenantId: string,
  locationId: string,
  itemRef: string,
  quantity: string
): Promise<void> {
  const result = await inTenant(tenantId, (tx) =>
    postMovement(tx, tenantId, movement(locationId, itemRef, quantity), ACTOR)
  );

  if (result.outcome !== "posted") {
    throw new Error(
      `fixture: expected a posted movement, got ${result.outcome}`
    );
  }
}

/** Balance rows with no ledger behind them: each is one drifted key. */
async function seedPhantomBalances(
  tenantId: string,
  locationId: string,
  count: number
): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_inventory_balances
      (tenant_id, location_id, item_type, item_ref, unit_code, on_hand)
    SELECT ${tenantId}::uuid, ${locationId}::uuid, 'commerce.variant',
           'ghost-' || g, 'unit', 5
    FROM generate_series(1, ${count}::int) AS g
  `;
}

async function corruptBalance(
  tenantId: string,
  locationId: string,
  onHand: number
): Promise<void> {
  await getAdminSql()`
    UPDATE awcms_inventory_balances SET on_hand = ${onHand}
    WHERE tenant_id = ${tenantId} AND location_id = ${locationId}
      AND item_ref NOT LIKE 'ghost-%'
  `;
}

function runJob(
  options: {
    dryRun?: boolean;
    maxLocationsPerTenant?: number;
  } = {}
): Promise<InventoryReconcileResult> {
  return runInventoryReconciliation(
    getWorkerRoleSql(),
    { dryRun: options.dryRun ?? false, correlationId: "corr-2098-job" },
    { maxLocationsPerTenant: options.maxLocationsPerTenant }
  );
}

type StoredRow = {
  location_id: string;
  consistent: boolean;
  checked_keys: number;
  drift_count: number;
  drift_truncated: boolean;
  drift_keys: {
    itemRef: string;
    ledgerOnHand: string;
    balanceOnHand: string;
  }[];
  checked_at: Date;
};

async function storedRows(tenantId: string): Promise<StoredRow[]> {
  return (await getAdminSql()`
    SELECT location_id, consistent, checked_keys, drift_count, drift_truncated,
           drift_keys, checked_at
    FROM awcms_inventory_reconciliation_verdicts
    WHERE tenant_id = ${tenantId}
    ORDER BY location_id
  `) as StoredRow[];
}

async function ledgerFingerprint(tenantId: string): Promise<string> {
  const rows = (await getAdminSql()`
    SELECT count(*)::int AS n, COALESCE(SUM(quantity_delta), 0)::text AS total,
           COALESCE(max(created_at)::text, '') AS newest
    FROM awcms_inventory_movements WHERE tenant_id = ${tenantId}
  `) as { n: number; total: string; newest: string }[];

  return JSON.stringify(rows[0]);
}

const suite = integrationEnabled ? describe : describe.skip;

suite("inventory sliced reconciliation (Issue #2098, ADR-0126)", () => {
  let locA1 = "";
  let locA2 = "";
  let locA3 = "";
  let locB1 = "";
  let sortedA: string[] = [];

  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT_A}, 'rec-a', 'Reconcile A'),
             (${TENANT_B}, 'rec-b', 'Reconcile B')
    `;
    locA1 = await newLocation(TENANT_A, "alpha");
    locA2 = await newLocation(TENANT_A, "beta");
    locA3 = await newLocation(TENANT_A, "gamma");
    locB1 = await newLocation(TENANT_B, "main");
    sortedA = [locA1, locA2, locA3].sort();

    // A1: one key. A2: two keys. A3: no ledger at all. B1: one key.
    await receive(TENANT_A, locA1, "sku-1", "10");
    await receive(TENANT_A, locA2, "sku-1", "5");
    await receive(TENANT_A, locA2, "sku-2", "7");
    await receive(TENANT_B, locB1, "sku-1", "3");
  });

  describe("reconcileBalances walks per-location slices", () => {
    test("the unscoped report equals the slices it is made of", async () => {
      const whole = await inTenant(TENANT_A, (tx) =>
        reconcileBalances(tx, TENANT_A, null)
      );
      const slices = await Promise.all(
        [locA1, locA2, locA3].map((id) =>
          inTenant(TENANT_A, (tx) => reconcileBalances(tx, TENANT_A, id))
        )
      );

      expect(whole.consistent).toBe(true);
      expect(whole.checkedKeys).toBe(3);
      expect(slices.map((s) => s.checkedKeys)).toEqual([1, 2, 0]);
      expect(slices.every((s) => s.consistent)).toBe(true);
    });

    test("drift is reported in key order across locations, and a scope narrows it", async () => {
      await corruptBalance(TENANT_A, locA1, 999);
      await corruptBalance(TENANT_A, locA2, 888);

      const whole = await inTenant(TENANT_A, (tx) =>
        reconcileBalances(tx, TENANT_A, null)
      );
      const onlyA2 = await inTenant(TENANT_A, (tx) =>
        reconcileBalances(tx, TENANT_A, locA2)
      );
      const empty = await inTenant(TENANT_A, (tx) =>
        reconcileBalances(tx, TENANT_A, locA3)
      );

      expect(whole.consistent).toBe(false);
      // Every corrupted key of A2 plus the one of A1, ordered by
      // (location, type, ref) exactly as the single statement ordered them.
      const keys = whole.drift.map((d) => [d.locationId, d.itemRef]);
      expect(keys).toEqual(
        [...keys].sort((x, y) =>
          x[0] === y[0]
            ? x[1]!.localeCompare(y[1]!)
            : x[0]!.localeCompare(y[0]!)
        )
      );
      expect(new Set(whole.drift.map((d) => d.locationId))).toEqual(
        new Set([locA1, locA2])
      );
      expect(onlyA2.drift.every((d) => d.locationId === locA2)).toBe(true);
      expect(onlyA2.drift).toHaveLength(2);
      expect(empty.consistent).toBe(true);
      expect(empty.checkedKeys).toBe(0);
    });

    test("the 500-key cap is shared across slices and the key count stays whole", async () => {
      await seedPhantomBalances(TENANT_A, locA1, 300);
      await seedPhantomBalances(TENANT_A, locA2, 300);

      const whole = await inTenant(TENANT_A, (tx) =>
        reconcileBalances(tx, TENANT_A, null)
      );

      expect(whole.truncated).toBe(true);
      expect(whole.consistent).toBe(false);
      expect(whole.drift).toHaveLength(500);
      // 1 + 300 keys in A1, 2 + 300 in A2: counting continues past the cap.
      expect(whole.checkedKeys).toBe(603);
      expect(whole.drift[0]!.locationId).toBe([locA1, locA2].sort()[0]!);
    });

    test("rebuild over every location still repairs from the ledger", async () => {
      await corruptBalance(TENANT_A, locA1, 999);
      await corruptBalance(TENANT_A, locA2, 888);

      const rebuilt = await inTenant(TENANT_A, (tx) =>
        rebuildBalances(tx, TENANT_A, null, ACTOR)
      );
      const after = await inTenant(TENANT_A, (tx) =>
        reconcileBalances(tx, TENANT_A, null)
      );

      expect(rebuilt.repaired).toHaveLength(3);
      expect(after.consistent).toBe(true);
    });
  });

  describe("the scheduled job stores one verdict per location", () => {
    test("a first run verifies every location of every active tenant and changes nothing in the ledger", async () => {
      const before = [
        await ledgerFingerprint(TENANT_A),
        await ledgerFingerprint(TENANT_B)
      ];

      const first = await runJob();

      expect(first).toMatchObject({
        tenantsChecked: 2,
        locationsChecked: 4,
        locationsConsistent: 4,
        locationsWithDrift: 0,
        failedSlices: [],
        failedTenants: [],
        tenantsHitPassLimit: [],
        aborted: false
      });

      const rowsA = await storedRows(TENANT_A);

      expect(rowsA).toHaveLength(3);
      expect(rowsA.every((r) => r.consistent)).toBe(true);
      expect(
        Object.fromEntries(rowsA.map((r) => [r.location_id, r.checked_keys]))
      ).toEqual({
        [locA1]: 1,
        [locA2]: 2,
        [locA3]: 0
      });
      expect(await storedRows(TENANT_B)).toHaveLength(1);
      expect([
        await ledgerFingerprint(TENANT_A),
        await ledgerFingerprint(TENANT_B)
      ]).toEqual(before);
    });

    test("drift is recorded with examples, not repaired, and the next run overwrites the row", async () => {
      await corruptBalance(TENANT_A, locA1, 999);

      const run = await runJob();

      expect(run.locationsWithDrift).toBe(1);
      expect(run.driftKeys).toBe(1);
      // A finding is not a failure.
      expect(run.failedSlices).toEqual([]);

      const row = (await storedRows(TENANT_A)).find(
        (r) => r.location_id === locA1
      )!;

      expect(row.consistent).toBe(false);
      expect(row.drift_count).toBe(1);
      expect(row.drift_truncated).toBe(false);
      expect(row.drift_keys[0]).toMatchObject({
        itemRef: "sku-1",
        ledgerOnHand: "10.000000",
        balanceOnHand: "999.000000"
      });

      // The job did not repair it: the balance is still wrong.
      expect(
        (
          await inTenant(TENANT_A, (tx) =>
            reconcileBalances(tx, TENANT_A, locA1)
          )
        ).consistent
      ).toBe(false);

      await inTenant(TENANT_A, (tx) =>
        rebuildBalances(tx, TENANT_A, locA1, ACTOR)
      );
      await runJob();

      const rows = await storedRows(TENANT_A);
      const healed = rows.find((r) => r.location_id === locA1)!;

      expect(rows).toHaveLength(3);
      expect(healed.consistent).toBe(true);
      expect(healed.drift_keys).toEqual([]);
      expect(healed.checked_at.getTime()).toBeGreaterThan(
        row.checked_at.getTime()
      );
    });

    test("drift beyond the cap is stored capped and flagged, with at most 25 examples", async () => {
      await seedPhantomBalances(TENANT_A, locA1, 520);

      await runJob();

      const row = (await storedRows(TENANT_A)).find(
        (r) => r.location_id === locA1
      )!;

      expect(row.drift_count).toBe(500);
      expect(row.drift_truncated).toBe(true);
      expect(row.drift_keys).toHaveLength(25);
      expect(row.consistent).toBe(false);
    });

    test("--dry-run proves each location but stores nothing", async () => {
      await corruptBalance(TENANT_A, locA1, 999);

      const run = await runJob({ dryRun: true });

      expect(run.locationsChecked).toBe(4);
      expect(run.locationsWithDrift).toBe(1);
      expect(
        (await storedRows(TENANT_A)).length +
          (await storedRows(TENANT_B)).length
      ).toBe(0);
    });

    test("only active tenants are walked", async () => {
      await getAdminSql()`
        UPDATE awcms_tenants SET status = 'suspended' WHERE id = ${TENANT_B}
      `;

      const run = await runJob();

      expect(run.tenantsChecked).toBe(1);
      expect(await storedRows(TENANT_B)).toHaveLength(0);
      expect(await storedRows(TENANT_A)).toHaveLength(3);
    });
  });

  describe("the cursor is the staleness of the stored verdicts", () => {
    test("a run bounded to one location resumes with the next never-verified one, then the oldest", async () => {
      const verified: string[] = [];

      for (let run = 1; run <= 3; run += 1) {
        const result = await runJob({ maxLocationsPerTenant: 1 });

        // Tenant A always has locations this run did not reach (each run
        // proves one of three); tenant B's single location is exhausted on
        // run 1 and must NOT be reported as still having a backlog.
        expect(result.tenantsHitPassLimit).toEqual([TENANT_A]);

        const rows = await storedRows(TENANT_A);

        expect(rows).toHaveLength(run);
        verified.push(
          ...rows
            .map((r) => r.location_id)
            .filter((id) => !verified.includes(id))
        );
      }

      expect(verified).toEqual(sortedA);

      const before = new Map(
        (await storedRows(TENANT_A)).map((r) => [r.location_id, r.checked_at])
      );
      await runJob({ maxLocationsPerTenant: 1 });
      const after = new Map(
        (await storedRows(TENANT_A)).map((r) => [r.location_id, r.checked_at])
      );

      // Everything verified: the next run starts again with the oldest verdict.
      expect(after.get(sortedA[0]!)!.getTime()).toBeGreaterThan(
        before.get(sortedA[0]!)!.getTime()
      );
      expect(after.get(sortedA[1]!)!.getTime()).toBe(
        before.get(sortedA[1]!)!.getTime()
      );
      expect(after.get(sortedA[2]!)!.getTime()).toBe(
        before.get(sortedA[2]!)!.getTime()
      );
    });

    test("pickNextLocation skips the ids it is told to skip", async () => {
      const worker = getWorkerRoleSql();
      const pick = (skip: string[]) =>
        withTenantOrThrow(worker, TENANT_A, (tx) =>
          pickNextLocation(tx, TENANT_A, skip)
        );

      expect(await pick([])).toBe(sortedA[0]!);
      expect(await pick([sortedA[0]!])).toBe(sortedA[1]!);
      expect(await pick(sortedA)).toBeNull();
    });

    test("one failing location does not stop the rest and is not picked again in the run", async () => {
      const admin = getAdminSql();

      // A verdict for locA2 cannot be stored: the function raises 23514 inside
      // its own transaction, which rolls back, and the run carries on.
      await admin.unsafe(
        `ALTER TABLE awcms_inventory_reconciliation_verdicts
           ADD CONSTRAINT zz_test_block_one_location
           CHECK (location_id <> '${locA2}'::uuid)`
      );

      try {
        const run = await runJob();

        expect(run.failedSlices).toHaveLength(1);
        expect(run.failedSlices[0]).toMatchObject({
          tenantId: TENANT_A,
          locationId: locA2
        });
        // Error CLASS only: the message can carry values.
        expect(Object.keys(run.failedSlices[0]!).sort()).toEqual([
          "errorClass",
          "locationId",
          "tenantId"
        ]);
        expect(run.locationsChecked).toBe(3);
        expect(run.tenantsHitPassLimit).toEqual([]);
        expect(
          (await storedRows(TENANT_A)).map((r) => r.location_id).sort()
        ).toEqual([locA1, locA3].sort());
        expect(await storedRows(TENANT_B)).toHaveLength(1);
      } finally {
        await admin.unsafe(
          `ALTER TABLE awcms_inventory_reconciliation_verdicts
             DROP CONSTRAINT zz_test_block_one_location`
        );
      }
    });
  });

  describe("the worker reaches the ledger only through the two functions", () => {
    test("the worker holds no table privilege and the request role cannot call or write", async () => {
      const worker = getWorkerRoleSql();

      for (const table of [
        "awcms_inventory_movements",
        "awcms_inventory_balances",
        "awcms_inventory_reconciliation_verdicts"
      ]) {
        const error = await assertRejected(
          withTenantOrThrow(worker, TENANT_A, (tx) =>
            tx.unsafe(`SELECT 1 FROM ${table} LIMIT 1`)
          ),
          `the worker reading ${table}`
        );

        expect(String(error.message)).toMatch(/permission denied/i);
      }

      // The request role cannot EXECUTE either function ...
      await assertRejected(
        inTenant(
          TENANT_A,
          (tx) =>
            tx`SELECT * FROM awcms_inventory_reconcile_location(
               ${TENANT_A}::uuid, ${locA1}::uuid, true)`
        ),
        "the request role executing the reconcile function"
      );
      await assertRejected(
        inTenant(
          TENANT_A,
          (tx) =>
            tx`SELECT awcms_inventory_reconcile_pick_location(
               ${TENANT_A}::uuid, NULL::uuid[])`
        ),
        "the request role executing the pick function"
      );

      // ... and cannot write a verdict itself.
      await runJob();

      for (const statement of [
        `INSERT INTO awcms_inventory_reconciliation_verdicts
           (tenant_id, location_id, checked_keys, drift_count, drift_truncated,
            negative_under_forbid, duration_ms)
         VALUES ('${TENANT_A}', '${locA1}', 0, 0, false, 0, 0)
         ON CONFLICT DO NOTHING`,
        `UPDATE awcms_inventory_reconciliation_verdicts SET drift_count = 0`,
        `DELETE FROM awcms_inventory_reconciliation_verdicts`
      ]) {
        const error = await assertRejected(
          inTenant(TENANT_A, (tx) => tx.unsafe(statement)),
          `the request role running ${statement.slice(0, 30)}`
        );

        expect(String(error.message)).toMatch(/permission denied/i);
      }
    });

    test("a dry run as the worker returns counts only: no key, reference or amount comes back", async () => {
      // A drifted location with a distinctive item reference and amount, so a
      // leak of either would be visible in whatever the function returns.
      await getAdminSql()`
        UPDATE awcms_inventory_balances SET on_hand = 987654
        WHERE tenant_id = ${TENANT_A} AND location_id = ${locA1}
      `;

      const rows = await withTenantOrThrow(
        getWorkerRoleSql(),
        TENANT_A,
        (tx) =>
          tx`SELECT * FROM awcms_inventory_reconcile_location(
             ${TENANT_A}::uuid, ${locA1}::uuid, false)`
      );
      const row = (rows as Record<string, unknown>[])[0]!;

      // Exactly the scalar columns, nothing structured.
      expect(Object.keys(row).sort()).toEqual([
        "r_checked_at",
        "r_checked_keys",
        "r_drift_count",
        "r_drift_truncated",
        "r_duration_ms",
        "r_location_id",
        "r_negative_under_forbid",
        "r_recorded"
      ]);
      expect(row.r_drift_count).toBe(1);
      expect(row.r_recorded).toBe(false);

      const serialized = JSON.stringify(row);

      expect(serialized).not.toContain("sku-1");
      expect(serialized).not.toContain("987654");
      expect(serialized).not.toContain("drift_keys");
      // A dry run stores nothing.
      expect(await storedRows(TENANT_A)).toHaveLength(0);
    });

    test("a verdict never replaces a newer one: a stale proof is computed but not stored", async () => {
      const worker = getWorkerRoleSql();
      const call = (record: boolean) =>
        withTenantOrThrow(
          worker,
          TENANT_A,
          (tx) =>
            tx`SELECT r_recorded, r_checked_at FROM awcms_inventory_reconcile_location(
               ${TENANT_A}::uuid, ${locA1}::uuid, ${record}::boolean)`
        ) as Promise<{ r_recorded: boolean; r_checked_at: Date }[]>;

      // A first proof is stored.
      expect((await call(true))[0]!.r_recorded).toBe(true);

      // Pretend a run that STARTED later already stored a drifted verdict.
      await getAdminSql()`
        UPDATE awcms_inventory_reconciliation_verdicts
        SET checked_at = now() + interval '1 hour', drift_count = 7,
            drift_truncated = false, checked_keys = 77
        WHERE tenant_id = ${TENANT_A} AND location_id = ${locA1}
      `;
      const future = (await storedRows(TENANT_A))[0]!;
      const stale = (await call(true))[0]!;

      expect(stale.r_recorded).toBe(false);
      // It reports the verdict that was kept, and the stored row is untouched.
      expect(stale.r_checked_at.getTime()).toBe(future.checked_at.getTime());
      const kept = (await storedRows(TENANT_A))[0]!;

      expect(kept.drift_count).toBe(7);
      expect(kept.checked_keys).toBe(77);
      expect(kept.checked_at.getTime()).toBe(future.checked_at.getTime());

      // An OLDER stored verdict is replaced.
      await getAdminSql()`
        UPDATE awcms_inventory_reconciliation_verdicts
        SET checked_at = now() - interval '1 hour'
        WHERE tenant_id = ${TENANT_A} AND location_id = ${locA1}
      `;
      expect((await call(true))[0]!.r_recorded).toBe(true);
      expect((await storedRows(TENANT_A))[0]!.drift_count).toBe(0);
    });

    test("the functions refuse another tenant's id and an unknown location", async () => {
      const worker = getWorkerRoleSql();

      const crossTenant = await assertRejected(
        withTenantOrThrow(
          worker,
          TENANT_A,
          (tx) =>
            tx`SELECT * FROM awcms_inventory_reconcile_location(
               ${TENANT_B}::uuid, ${locB1}::uuid, true)`
        ),
        "reconciling another tenant's location"
      );
      expect(String(crossTenant.message)).toMatch(
        /tenant argument must match the session tenant context/
      );

      const crossPick = await assertRejected(
        withTenantOrThrow(
          worker,
          TENANT_A,
          (tx) =>
            tx`SELECT awcms_inventory_reconcile_pick_location(
               ${TENANT_B}::uuid, NULL::uuid[])`
        ),
        "picking in another tenant"
      );
      expect(String(crossPick.message)).toMatch(
        /tenant argument must match the session tenant context/
      );

      // A location of ANOTHER tenant under this tenant's own context is not
      // found: the function never reads a location it cannot see.
      const foreign = await assertRejected(
        withTenantOrThrow(
          worker,
          TENANT_A,
          (tx) =>
            tx`SELECT * FROM awcms_inventory_reconcile_location(
               ${TENANT_A}::uuid, ${locB1}::uuid, true)`
        ),
        "reconciling a location of another tenant under this tenant's context"
      );
      expect(String(foreign.message)).toMatch(/no such stock location/);
      expect(await storedRows(TENANT_B)).toHaveLength(0);
    });
  });

  describe("reading the stored verdicts", () => {
    test("a location the job never reached is never_verified, not consistent", async () => {
      const report = await inTenant(TENANT_A, (tx) =>
        listStoredVerdicts(tx, TENANT_A)
      );

      expect(report.summary).toMatchObject({
        locationsTotal: 3,
        locationsNeverVerified: 3,
        locationsConsistent: 0,
        locationsWithDrift: 0,
        oldestAgeSeconds: null,
        allVerifiedAndConsistent: false
      });
      expect(report.locations.map((l) => l.status)).toEqual([
        "never_verified",
        "never_verified",
        "never_verified"
      ]);
      expect(report.locations.every((l) => l.checkedAt === null)).toBe(true);
    });

    test("verdicts carry their age, drift shows examples, and a stale verdict is not hidden", async () => {
      await corruptBalance(TENANT_A, locA2, 888);
      await runJob();

      const fresh = await inTenant(TENANT_A, (tx) =>
        listStoredVerdicts(tx, TENANT_A)
      );

      expect(fresh.summary).toMatchObject({
        locationsTotal: 3,
        locationsNeverVerified: 0,
        locationsConsistent: 2,
        locationsWithDrift: 1,
        allVerifiedAndConsistent: false
      });
      const drifted = fresh.locations.find((l) => l.locationId === locA2)!;

      expect(drifted.status).toBe("drift");
      expect(drifted.driftCount).toBe(2);
      expect(drifted.driftExamples[0]).toMatchObject({
        itemRef: "sku-1",
        ledgerOnHand: "5",
        balanceOnHand: "888"
      });
      expect(drifted.ageSeconds).toBeGreaterThanOrEqual(0);
      expect(drifted.ageSeconds).toBeLessThan(120);

      // Three days later, with nothing re-run: still reported, with its age.
      await getAdminSql()`
        UPDATE awcms_inventory_reconciliation_verdicts
        SET checked_at = now() - interval '3 days'
        WHERE tenant_id = ${TENANT_A} AND location_id = ${locA1}
      `;
      const stale = await inTenant(TENANT_A, (tx) =>
        listStoredVerdicts(tx, TENANT_A)
      );
      const old = stale.locations.find((l) => l.locationId === locA1)!;

      expect(old.status).toBe("consistent");
      expect(old.ageSeconds).toBeGreaterThanOrEqual(3 * 86_400 - 5);
      expect(stale.summary.oldestAgeSeconds).toBeGreaterThanOrEqual(
        3 * 86_400 - 5
      );
      // Stalest first.
      expect(stale.locations[0]!.locationId).toBe(locA1);
    });

    test("another tenant's verdicts are never visible", async () => {
      await runJob();

      const reportA = await inTenant(TENANT_A, (tx) =>
        listStoredVerdicts(tx, TENANT_A)
      );
      const reportB = await inTenant(TENANT_B, (tx) =>
        listStoredVerdicts(tx, TENANT_B)
      );

      expect(reportA.locations.map((l) => l.locationCode).sort()).toEqual([
        "alpha",
        "beta",
        "gamma"
      ]);
      expect(reportB.locations.map((l) => l.locationCode)).toEqual(["main"]);

      // Asking for tenant B's rows under tenant A's context returns nothing.
      const leaked = await inTenant(
        TENANT_A,
        (tx) =>
          tx`SELECT count(*)::int AS n FROM awcms_inventory_reconciliation_verdicts
           WHERE tenant_id = ${TENANT_B}`
      );
      expect((leaked as { n: number }[])[0]!.n).toBe(0);
    });
  });
});
