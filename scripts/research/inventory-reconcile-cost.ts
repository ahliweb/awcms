/**
 * Issue #2098 research: what `reconcileBalances` costs as the ledger grows.
 *
 * Applies the REAL `sql/169_awcms_inventory_schema.sql` (stubbing only the three
 * tables it references), seeds ROWS movements over LOCS * KEYS keys for one
 * tenant, then times the real `reconcileBalances` as the least-privilege role
 * under FORCE RLS and prints EXPLAIN (ANALYZE, BUFFERS) for each statement and
 * for the candidate alternatives. Research only; nothing here ships.
 *
 * The three SQL texts under "copied" mirror `inventory-balance-directory.ts`.
 */
import { readFileSync } from "node:fs";
import { reconcileBalances } from "../../src/modules/inventory/application/inventory-balance-directory";

// Arguments (from inventory-reconcile-cost.sh): ADMIN_URL APP_URL ROWS KEYS LOCS.
const [ADMIN_URL, APP_URL, rowsArg, keysArg, locsArg] = process.argv.slice(2);
const ROWS = Number(rowsArg ?? 10000);
const KEYS = Number(keysArg ?? 1000);
const LOCS = Number(locsArg ?? 5);
const TENANT = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";

if (!ADMIN_URL || !APP_URL) {
  throw new Error(
    "usage: inventory-reconcile-cost.ts ADMIN_URL APP_URL [ROWS KEYS LOCS]"
  );
}

const admin = new Bun.SQL(ADMIN_URL, { max: 1 });
const app = new Bun.SQL(APP_URL, { max: 1 });

const ms = (t0: bigint) => Number(process.hrtime.bigint() - t0) / 1e6;

async function setup() {
  await admin.unsafe(`
    CREATE ROLE awcms_app LOGIN PASSWORD 'research_app_pw';
    CREATE ROLE awcms_worker;
    CREATE TABLE awcms_tenants (id uuid PRIMARY KEY);
    CREATE TABLE awcms_tenant_users (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id));
    CREATE TABLE awcms_offices (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id));
  `);
  await admin.unsafe(
    readFileSync("sql/169_awcms_inventory_schema.sql", "utf-8")
  );
  await admin.unsafe(`
    GRANT USAGE ON SCHEMA public TO awcms_app;
    GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO awcms_app;
    REVOKE UPDATE, DELETE, TRUNCATE ON awcms_inventory_movements FROM awcms_app;
  `);
  await admin`INSERT INTO awcms_tenants VALUES (${TENANT}), (${OTHER})`;
}

async function seed() {
  const t0 = process.hrtime.bigint();
  await admin.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL session_replication_role = replica`); // skip FK/trigger cost while seeding
    for (const [tenant, rows, locs, keys, off] of [
      [TENANT, ROWS, LOCS, KEYS, 0],
      [OTHER, Math.floor(ROWS / 10), 2, 100, 1000] // noise tenant: RLS must keep it out
    ] as const) {
      await tx.unsafe(
        `INSERT INTO awcms_inventory_locations (id, tenant_id, code, name)
         SELECT ('00000000-0000-4000-8000-' || lpad((l + ${off})::text, 12, '0'))::uuid, '${tenant}', 'loc' || l, 'Loc ' || l
         FROM generate_series(1, ${locs}) l`
      );
      // Movement i -> key (i % (locs*keys)); every 3rd is a sale (-), rest receive (+).
      await tx.unsafe(
        `INSERT INTO awcms_inventory_movements
           (tenant_id, location_id, item_type, item_ref, unit_code, movement_type, quantity_delta,
            balance_after, source_type, source_id, operation, request_fingerprint, occurred_at, created_at)
         SELECT '${tenant}',
                ('00000000-0000-4000-8000-' || lpad((1 + ${off} + (i % ${locs}))::text, 12, '0'))::uuid,
                'sku', 'item-' || ((i / ${locs}) % ${keys}), 'pcs',
                CASE WHEN i % 3 = 0 THEN 'sale' ELSE 'receive' END,
                CASE WHEN i % 3 = 0 THEN -1 ELSE 2 END * (1 + i % 5),
                0, 'seed', i::text,
                CASE WHEN i % 3 = 0 THEN 'sale' ELSE 'receive' END, 'fp',
                now() - (interval '730 days' * (1 - i::numeric / ${rows})),
                now() - (interval '730 days' * (1 - i::numeric / ${rows}))
         FROM generate_series(1, ${rows}) i`
      );
      await tx.unsafe(
        `INSERT INTO awcms_inventory_balances
           (tenant_id, location_id, item_type, item_ref, unit_code, on_hand, movement_count)
         SELECT tenant_id, location_id, item_type, item_ref, 'pcs', SUM(quantity_delta), count(*)
         FROM awcms_inventory_movements WHERE tenant_id = '${tenant}'
         GROUP BY tenant_id, location_id, item_type, item_ref`
      );
    }
  });
  // Last movement id per key for the balance rows (the posting code maintains it).
  await admin.unsafe(
    `UPDATE awcms_inventory_balances b SET last_movement_id = m.id
     FROM (SELECT DISTINCT ON (tenant_id, location_id, item_type, item_ref) tenant_id, location_id, item_type, item_ref, id
           FROM awcms_inventory_movements ORDER BY tenant_id, location_id, item_type, item_ref, created_at DESC, id DESC) m
     WHERE b.tenant_id = m.tenant_id AND b.location_id = m.location_id AND b.item_type = m.item_type AND b.item_ref = m.item_ref`
  );
  // balance_after = running per-key sum, so the "witness" alternative is meaningful.
  await admin.unsafe(`SET session_replication_role = replica`);
  await admin.unsafe(
    `UPDATE awcms_inventory_movements m SET balance_after = r.run
     FROM (SELECT id, SUM(quantity_delta) OVER (PARTITION BY tenant_id, location_id, item_type, item_ref ORDER BY created_at, id) AS run
           FROM awcms_inventory_movements) r WHERE r.id = m.id`
  );
  await admin.unsafe(`SET session_replication_role = origin`);
  // Inject 3 drifted keys so the drift path returns rows.
  await admin.unsafe(
    `UPDATE awcms_inventory_balances SET on_hand = on_hand + 1
     WHERE tenant_id = '${TENANT}' AND (tenant_id, location_id, item_type, item_ref) IN
       (SELECT tenant_id, location_id, item_type, item_ref FROM awcms_inventory_balances WHERE tenant_id = '${TENANT}' LIMIT 3)`
  );
  await admin.unsafe(`VACUUM (ANALYZE) awcms_inventory_movements`).simple();
  await admin.unsafe(`VACUUM (ANALYZE) awcms_inventory_balances`).simple();
  console.log(`seed: ${ms(t0).toFixed(0)} ms`);
}

async function inTenant<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  return (await app.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL app.current_tenant_id = '${TENANT}'`);
    return fn(tx);
  })) as T;
}

// ---- copied statements (mirror inventory-balance-directory.ts) --------------
const DRIFT = `
  WITH ledger AS (
    SELECT location_id, item_type, item_ref, SUM(quantity_delta) AS on_hand, count(*) AS movement_count
    FROM awcms_inventory_movements WHERE tenant_id = '${TENANT}' GROUP BY location_id, item_type, item_ref
  ), stored AS (
    SELECT location_id, item_type, item_ref, on_hand, movement_count
    FROM awcms_inventory_balances WHERE tenant_id = '${TENANT}'
  )
  SELECT COALESCE(l.location_id, s.location_id) AS location_id, COALESCE(l.item_type, s.item_type) AS item_type,
         COALESCE(l.item_ref, s.item_ref) AS item_ref
  FROM ledger l FULL OUTER JOIN stored s
    ON s.location_id = l.location_id AND s.item_type = l.item_type AND s.item_ref = l.item_ref
  WHERE s.location_id IS NULL OR COALESCE(l.on_hand, 0) <> s.on_hand OR COALESCE(l.movement_count, 0) <> s.movement_count
  ORDER BY 1, 2, 3 LIMIT 501`;
const KEYCOUNT = `
  SELECT count(*)::int FROM (
    SELECT location_id, item_type, item_ref FROM awcms_inventory_movements WHERE tenant_id = '${TENANT}'
    UNION SELECT location_id, item_type, item_ref FROM awcms_inventory_balances WHERE tenant_id = '${TENANT}') k`;
// ---- candidate alternatives -------------------------------------------------
const FIRST_LOC = "00000000-0000-4000-8000-000000000001";
const DRIFT_ONE_LOCATION = DRIFT.replaceAll(
  `tenant_id = '${TENANT}'`,
  `tenant_id = '${TENANT}' AND location_id = '${FIRST_LOC}'`
);
// Witness: O(keys), no ledger scan. Trusts the append-only balance_after chain.
const WITNESS = `
  SELECT count(*) FROM awcms_inventory_balances b
  LEFT JOIN awcms_inventory_movements m ON m.tenant_id = b.tenant_id AND m.id = b.last_movement_id
  WHERE b.tenant_id = '${TENANT}' AND (m.id IS NULL OR m.balance_after <> b.on_hand)`;
// Checkpoint + delta, watermark = created_at (cost prototype only; see note on ordering in the doc).
const DELTA_DAYS = 31;
const DELTA = `
  WITH d AS (
    SELECT location_id, item_type, item_ref, SUM(quantity_delta) AS s, count(*) AS c
    FROM awcms_inventory_movements
    WHERE tenant_id = '${TENANT}' AND created_at > now() - interval '${DELTA_DAYS} days'
    GROUP BY 1, 2, 3)
  SELECT count(*) FROM d JOIN awcms_inventory_balances b
    ON b.tenant_id = '${TENANT}' AND b.location_id = d.location_id AND b.item_type = d.item_type AND b.item_ref = d.item_ref`;

async function time(label: string, sqlText: string) {
  const runs: number[] = [];
  for (let i = 0; i < 3; i++) {
    const t0 = process.hrtime.bigint();
    await inTenant((tx) => tx.unsafe(sqlText));
    runs.push(ms(t0));
  }
  console.log(
    `${label}: ${runs.map((r) => r.toFixed(1)).join(" / ")} ms (3 runs)`
  );
}

async function explain(label: string, sqlText: string) {
  const rows = (await inTenant((tx) =>
    tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) ${sqlText}`)
  )) as { "QUERY PLAN": string }[];
  console.log(
    `\n--- EXPLAIN ${label}\n${rows.map((r) => r["QUERY PLAN"]).join("\n")}`
  );
}

await setup();
await seed();
const sizes = (await admin.unsafe(
  `SELECT pg_size_pretty(pg_table_size('awcms_inventory_movements')) AS heap,
          pg_size_pretty(pg_relation_size('awcms_inventory_movements_item_idx')) AS item_idx,
          (SELECT count(*) FROM awcms_inventory_movements WHERE tenant_id = '${TENANT}') AS rows,
          (SELECT count(*) FROM awcms_inventory_balances WHERE tenant_id = '${TENANT}') AS keys`
)) as Record<string, unknown>[];
console.log(`fixture: ${JSON.stringify(sizes[0])}`);

const reps: number[] = [];
let report: Awaited<ReturnType<typeof reconcileBalances>> | undefined;
for (let i = 0; i < 3; i++) {
  const t0 = process.hrtime.bigint();
  report = await inTenant((tx) => reconcileBalances(tx, TENANT, null));
  reps.push(ms(t0));
}
console.log(
  `reconcileBalances (real function, all locations): ${reps.map((r) => r.toFixed(1)).join(" / ")} ms; checkedKeys=${report!.checkedKeys} drift=${report!.drift.length}`
);
const onePerLoc: number[] = [];
for (let i = 0; i < 3; i++) {
  const t0 = process.hrtime.bigint();
  await inTenant((tx) => reconcileBalances(tx, TENANT, FIRST_LOC));
  onePerLoc.push(ms(t0));
}
console.log(
  `reconcileBalances (one location of ${LOCS}): ${onePerLoc.map((r) => r.toFixed(1)).join(" / ")} ms`
);

await time("alt witness (balance_after of last movement)", WITNESS);
await time(`alt delta (last ${DELTA_DAYS} days only)`, DELTA);

await explain("findDrift (all locations)", DRIFT);
await explain("distinct-key count", KEYCOUNT);
await explain("findDrift scoped to one location", DRIFT_ONE_LOCATION);
await explain("witness", WITNESS);
await explain(`delta ${DELTA_DAYS} days`, DELTA);

await app.close();
await admin.close();
