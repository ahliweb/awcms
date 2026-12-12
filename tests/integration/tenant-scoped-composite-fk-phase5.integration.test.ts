/**
 * Phase 5 of the composite `(tenant_id, id)` foreign keys (Issue #1640,
 * migrations sql/706-708): the domain-events group, all inside the
 * domain_event_runtime module.
 *
 * The single-column keys (`child.col -> parent(id)`) prove a parent EXISTS, not
 * that it belongs to the child's tenant. The four keys of the group gained a
 * composite twin `(tenant_id, col) -> parent (tenant_id, id)`:
 *
 *   awcms_domain_event_deliveries.event_id            -> awcms_domain_events
 *   awcms_domain_event_deliveries.replay_of_delivery_id -> awcms_domain_event_deliveries
 *   awcms_domain_event_replays.original_delivery_id   -> awcms_domain_event_deliveries
 *   awcms_domain_event_replays.replay_delivery_id     -> awcms_domain_event_deliveries
 *
 * This file proves, per key, that:
 *
 * - the catalog holds the composite key, VALIDATED (sql/708 ran), with the old
 *   key's ON DELETE action. All four are NO ACTION; the nullable
 *   `replay_of_delivery_id` is NOT `SET NULL` (its old key is not), so the test
 *   also pins that no key of the group carries `confdelsetcols`;
 * - a same-tenant child row is accepted (legitimate data stays valid);
 * - a child row naming ANOTHER tenant's parent is refused by the composite key
 *   itself, on INSERT and on UPDATE (SQLSTATE 23503, naming the composite
 *   constraint, which a single-column key could not satisfy).
 *
 * and, for the set as a whole, that:
 *
 * - both parents carry `UNIQUE (tenant_id, id)` and the single-column keys are
 *   still there (dropped one release later);
 * - each key column is reachable by an index, so no new index was needed;
 * - the delivery retention purge (`purgeSettledDeliveries`, run as the REAL
 *   `awcms_worker` role) still works: it deletes an unreferenced settled
 *   delivery and leaves one a replay row or a replay child names;
 * - the ledger shrank: no entry is left for any of the four keys, the catalog
 *   gate (G1) is green, and deleting or un-validating any one composite key
 *   turns it red (a mutation run against the REAL catalog, in a transaction that
 *   is always rolled back).
 *
 * ## Why the connection is the admin one
 *
 * The admin connection bypasses RLS, so the only thing standing between tenant
 * A's row and tenant B's parent is the foreign key under test (none of these
 * tables has a same-tenant trigger). Run against a database WITHOUT
 * sql/706-708 (move them out of `sql/`) every cross-tenant test goes red: the
 * row is accepted. That is the recorded red run in the PR.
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
  TABLE_OWNERS,
  TABLE_OWNERSHIP_REGISTRY
} from "../../scripts/lib/table-ownership-registry";
import {
  CASCADE_EXCEPTIONS,
  CATALOGUE_FKS_SQL,
  CATALOGUE_TABLES_SQL,
  CROSS_OWNER_FK_PAIRS,
  SINGLE_COLUMN_LEDGER_KEYS,
  findCatalogueProblems,
  type CatalogueFk,
  type CatalogueInput,
  type CatalogueTable
} from "../../scripts/lib/tenant-fk-catalogue";
import {
  INFRASTRUCTURE_OWNER,
  TOOLING_OWNER
} from "../../scripts/table-write-ownership-check";
import { listModules } from "../../src/modules";
import { purgeSettledDeliveries } from "../../src/modules/domain-event-runtime/application/delivery-retention-purge";
import {
  assertRejected,
  getAdminSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";

const suite = integrationEnabled ? describe : describe.skip;

const A = "c0a5c0a5-1c0a-4c0a-8c0a-c0a5c0a5a001";
const B = "c0a5c0a5-1c0a-4c0a-8c0a-c0a5c0a5b002";

type Fixture = {
  tenant: string;
  event: string;
  eventSequence: string;
  /** An original delivery of `event`. */
  delivery: string;
  /** A second delivery of the same event (consumer_b). */
  delivery2: string;
};

const fx: Record<"A" | "B", Fixture> = {
  A: {} as Fixture,
  B: {} as Fixture
};

const uuid = (): string => crypto.randomUUID();

async function seedTenant(
  label: "A" | "B",
  tenant: string,
  code: string
): Promise<void> {
  const sql = getAdminSql();

  await sql`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${tenant}, ${code}, ${code}, 'active')
  `;

  const event = (
    (await sql`
    INSERT INTO awcms_domain_events
      (tenant_id, event_type, event_version, aggregate_type, aggregate_id,
       order_key, producer_module)
    VALUES (${tenant}, 'awcms.cfk5.test.happened', '1.0', 'thing', ${uuid()},
            'k', 'cfk5')
    RETURNING id, event_sequence
  `) as { id: string; event_sequence: string }[]
  )[0]!;

  const deliver = async (consumer: string): Promise<string> =>
    (
      (await sql`
      INSERT INTO awcms_domain_event_deliveries
        (tenant_id, event_id, event_sequence, event_type, event_version,
         order_key, consumer_name)
      VALUES (${tenant}, ${event.id}, ${event.event_sequence},
              'awcms.cfk5.test.happened', '1.0', 'k', ${consumer})
      RETURNING id
    `) as { id: string }[]
    )[0]!.id;

  fx[label] = {
    tenant,
    event: event.id,
    eventSequence: String(event.event_sequence),
    delivery: await deliver("consumer_a"),
    delivery2: await deliver("consumer_b")
  };
}

/**
 * One row of the table of keys. `insert(own, parent)` writes a child row of
 * tenant `own.tenant` whose reference column names `parent`; `table`/`col` are
 * used to move an existing row's reference in the UPDATE check.
 */
type KeyCase = {
  name: string;
  table: string;
  col: string;
  constraint: string;
  parentTable: string;
  /** The parent id the same-tenant row uses (and so the other tenant's parent id). */
  pick: (f: Fixture) => string;
  insert: (own: Fixture, parent: string) => Promise<void>;
};

const insertDelivery = async (
  own: Fixture,
  eventId: string,
  replayOf: string | null
): Promise<void> => {
  await getAdminSql()`
    INSERT INTO awcms_domain_event_deliveries
      (tenant_id, event_id, event_sequence, event_type, event_version,
       order_key, consumer_name, replay_of_delivery_id)
    VALUES (${own.tenant}, ${eventId}, ${own.eventSequence},
            'awcms.cfk5.test.happened', '1.0', 'k', ${"c-" + uuid()}, ${replayOf})
  `;
};

const insertReplay = async (
  own: Fixture,
  original: string,
  replay: string
): Promise<void> => {
  await getAdminSql()`
    INSERT INTO awcms_domain_event_replays
      (tenant_id, original_delivery_id, replay_delivery_id, requested_by, reason)
    VALUES (${own.tenant}, ${original}, ${replay}, ${uuid()}, 'cfk5 test')
  `;
};

const keys: KeyCase[] = [
  {
    name: "awcms_domain_event_deliveries.event_id -> awcms_domain_events",
    table: "awcms_domain_event_deliveries",
    col: "event_id",
    constraint: "awcms_domain_event_deliveries_event_tenant_fk",
    parentTable: "awcms_domain_events",
    pick: (f) => f.event,
    insert: (own, parent) => insertDelivery(own, parent, null)
  },
  {
    // Nullable, and the old key does NOT set null: the twin is NO ACTION too.
    name: "awcms_domain_event_deliveries.replay_of_delivery_id -> awcms_domain_event_deliveries",
    table: "awcms_domain_event_deliveries",
    col: "replay_of_delivery_id",
    constraint: "awcms_domain_event_deliveries_replay_of_tenant_fk",
    parentTable: "awcms_domain_event_deliveries",
    pick: (f) => f.delivery,
    insert: (own, parent) => insertDelivery(own, own.event, parent)
  },
  {
    name: "awcms_domain_event_replays.original_delivery_id -> awcms_domain_event_deliveries",
    table: "awcms_domain_event_replays",
    col: "original_delivery_id",
    constraint: "awcms_domain_event_replays_original_tenant_fk",
    parentTable: "awcms_domain_event_deliveries",
    pick: (f) => f.delivery,
    insert: (own, parent) => insertReplay(own, parent, own.delivery2)
  },
  {
    name: "awcms_domain_event_replays.replay_delivery_id -> awcms_domain_event_deliveries",
    table: "awcms_domain_event_replays",
    col: "replay_delivery_id",
    constraint: "awcms_domain_event_replays_replay_tenant_fk",
    parentTable: "awcms_domain_event_deliveries",
    pick: (f) => f.delivery2,
    insert: (own, parent) => insertReplay(own, own.delivery, parent)
  }
];

/**
 * The parents of the keys above. Both gain `UNIQUE (tenant_id, id)` in sql/706.
 * Derived from the table of keys, so a key added without a parent key behind it
 * fails the parent test.
 */
const parents = [...new Set(keys.map((k) => k.parentTable))].sort();

/** Phases 1 to 4, still twinned; their ledger entries are gone too. */
const EARLIER_PHASE_LEDGER_KEYS = [
  "awcms_abac_decision_logs.tenant_user_id -> awcms_tenant_users(id)",
  "awcms_visit_events.identity_id -> awcms_identities(id)",
  "awcms_sync_inbox.node_id -> awcms_sync_nodes(id)",
  "awcms_theming_tenant_state.active_version_id -> awcms_theming_config_versions(id)",
  "awcms_profiles.merged_into_profile_id -> awcms_profiles(id)",
  "awcms_role_permissions.role_id -> awcms_roles(id)",
  "awcms_email_delivery_attempts.message_id -> awcms_email_messages(id)",
  "awcms_omes_jobs.operation_request_id -> awcms_omes_operation_requests(id)"
];

const ledgerKeyOf = (k: KeyCase): string =>
  `${k.table}.${k.col} -> ${k.parentTable}(id)`;

const ROLLBACK = new Error("rollback sentinel");

suite(
  "phase-5 composite tenant-scoped foreign keys: domain events (#1640)",
  () => {
    beforeAll(async () => {
      await setupIntegrationDatabase();
    });

    afterAll(async () => {
      await teardownIntegrationDatabase();
    });

    beforeEach(async () => {
      await resetDatabase();
      await seedTenant("A", A, "cfk5-a");
      await seedTenant("B", B, "cfk5-b");
    });

    test("the table covers four keys, each constraint name unique and within 63 bytes", () => {
      expect(keys).toHaveLength(4);
      expect(new Set(keys.map((k) => k.constraint)).size).toBe(4);
      expect(parents).toEqual([
        "awcms_domain_event_deliveries",
        "awcms_domain_events"
      ]);

      for (const k of keys) {
        expect(k.constraint.length).toBeLessThanOrEqual(63);
      }
    });

    test("every parent carries UNIQUE (tenant_id, id)", async () => {
      const rows = (await getAdminSql()`
        SELECT conrelid::regclass::text AS parent, pg_get_constraintdef(oid) AS def
        FROM pg_constraint
        WHERE contype = 'u' AND conrelid::regclass::text = ANY(string_to_array(${parents.join(",")}, ','))
      `) as { parent: string; def: string }[];

      for (const parent of parents) {
        expect(
          rows.some(
            (r) => r.parent === parent && r.def === "UNIQUE (tenant_id, id)"
          ),
          parent
        ).toBe(true);
      }
    });

    test("every composite key exists, is validated, and keeps the old NO ACTION", async () => {
      const rows = (await getAdminSql()`
        SELECT conname,
               convalidated,
               confdeltype::text AS del,
               confupdtype::text AS upd,
               confmatchtype::text AS match,
               (confdelsetcols IS NOT NULL) AS has_setcols,
               conrelid::regclass::text AS child,
               confrelid::regclass::text AS parent,
               pg_get_constraintdef(oid) AS def
        FROM pg_constraint
        WHERE contype = 'f' AND conname = ANY(string_to_array(${keys.map((k) => k.constraint).join(",")}, ','))
      `) as {
        conname: string;
        convalidated: boolean;
        del: string;
        upd: string;
        match: string;
        has_setcols: boolean;
        child: string;
        parent: string;
        def: string;
      }[];
      const byName = new Map(rows.map((r) => [r.conname, r]));

      for (const k of keys) {
        const row = byName.get(k.constraint);

        expect(row, k.constraint).toBeDefined();
        // sql/708 ran: a key left NOT VALID would not cover the old rows.
        expect(row!.convalidated, `${k.constraint} validated`).toBe(true);
        expect(row!.child).toBe(k.table);
        expect(row!.parent).toBe(k.parentTable);
        expect(row!.def).toContain(
          `FOREIGN KEY (tenant_id, ${k.col}) REFERENCES ${k.parentTable}(tenant_id, id)`
        );
        // `a` is NO ACTION: what the four single-column keys of sql/009 have.
        // None is SET NULL, not even the nullable replay_of_delivery_id.
        expect(row!.del, `${k.constraint} ON DELETE`).toBe("a");
        expect(row!.upd, `${k.constraint} ON UPDATE`).toBe("a");
        expect(row!.match, `${k.constraint} MATCH SIMPLE`).toBe("s");
        expect(row!.has_setcols, `${k.constraint} SET NULL columns`).toBe(
          false
        );
      }
    });

    test("each composite key has the same ON DELETE / ON UPDATE action as the single-column key it twins", async () => {
      for (const k of keys) {
        const rows = (await getAdminSql()`
          SELECT c.conname, c.confdeltype::text AS del, c.confupdtype::text AS upd
          FROM pg_constraint c
          JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
          WHERE c.contype = 'f' AND array_length(c.conkey, 1) = 1
            AND c.conrelid = ${k.table}::regclass AND a.attname = ${k.col}
        `) as { conname: string; del: string; upd: string }[];

        expect(rows, `${k.name} single-column key`).toHaveLength(1);
        expect(rows[0]!.del).toBe("a");
        expect(rows[0]!.upd).toBe("a");
      }
    });

    test("the single-column keys are still in place (dropped one release later)", async () => {
      const rows = (await getAdminSql()`
        SELECT conrelid::regclass::text AS child, a.attname AS col
        FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
        WHERE c.contype = 'f' AND array_length(c.conkey, 1) = 1
      `) as { child: string; col: string }[];
      const have = new Set(rows.map((r) => `${r.child}.${r.col}`));

      for (const k of keys) {
        expect(have.has(`${k.table}.${k.col}`), k.name).toBe(true);
      }
    });

    test("every key column is reachable by an index (no new index was needed)", async () => {
      // The lookup PostgreSQL runs when a parent row changes is
      // `WHERE tenant_id = $1 AND col = $2`: an index that leads with the column,
      // or with `(tenant_id, col)`, serves it. A partial index counts only when
      // its predicate is exactly `col IS NOT NULL`, which every `col = $n`
      // lookup implies (the replay_of index of sql/009).
      for (const k of keys) {
        const rows = (await getAdminSql()`
          SELECT i.indkey::text AS cols,
                 t.attnum AS tenant_attnum,
                 c.attnum AS col_attnum,
                 pg_get_expr(i.indpred, i.indrelid) AS pred
          FROM pg_index i
          JOIN pg_attribute t ON t.attrelid = i.indrelid AND t.attname = 'tenant_id'
          JOIN pg_attribute c ON c.attrelid = i.indrelid AND c.attname = ${k.col}
          WHERE i.indrelid = ${k.table}::regclass
        `) as {
          cols: string;
          tenant_attnum: number;
          col_attnum: number;
          pred: string | null;
        }[];
        // `indkey` is printed as space-separated attnums; read as text so the
        // test does not depend on the driver's int2vector decoding.
        const served = rows.some((r) => {
          const cols = r.cols.split(" ").map(Number);

          return (
            (r.pred === null || r.pred === `(${k.col} IS NOT NULL)`) &&
            (cols[0] === r.col_attnum ||
              (cols[0] === r.tenant_attnum && cols[1] === r.col_attnum))
          );
        });

        expect(served, `${k.table}.${k.col} has a serving index`).toBe(true);
      }
    });

    for (const k of keys) {
      test(`${k.name}: same-tenant parent accepted, other tenant's parent refused`, async () => {
        // Existing legitimate data stays valid.
        await k.insert(fx.A, k.pick(fx.A));

        // INSERT naming tenant B's parent from tenant A's row.
        const rejected = await assertRejected(
          k.insert(fx.A, k.pick(fx.B)),
          `${k.table} insert naming another tenant's parent`
        );

        expect(String((rejected as { constraint?: string }).constraint)).toBe(
          k.constraint
        );
        expect(String((rejected as { errno?: string }).errno)).toBe("23503");
      });

      test(`${k.name}: re-pointing an existing row at another tenant's parent is refused`, async () => {
        await k.insert(fx.A, k.pick(fx.A));

        const rejected = await assertRejected(
          getAdminSql().unsafe(
            `UPDATE ${k.table} SET ${k.col} = $1 WHERE tenant_id = $2 AND ${k.col} = $3`,
            [k.pick(fx.B), A, k.pick(fx.A)]
          ),
          `${k.table} update to another tenant's parent`
        );

        expect(String((rejected as { constraint?: string }).constraint)).toBe(
          k.constraint
        );
        expect(String((rejected as { errno?: string }).errno)).toBe("23503");
      });
    }

    test("a NULL replay_of_delivery_id is still allowed (an original delivery, not another tenant's parent)", async () => {
      // seedTenant already inserted NULL-referencing originals; insert one more
      // explicitly and read it back.
      await insertDelivery(fx.A, fx.A.event, null);

      const rows = (await getAdminSql()`
        SELECT count(*)::int AS n FROM awcms_domain_event_deliveries
        WHERE tenant_id = ${A} AND replay_of_delivery_id IS NULL
      `) as { n: number }[];

      expect(rows[0]!.n).toBe(3);
    });

    test("deleting a parent that a child still names is refused, as before (NO ACTION)", async () => {
      const sql = getAdminSql();

      // event <- delivery (the seeded deliveries)
      const eventRejected = await assertRejected(
        sql`DELETE FROM awcms_domain_events WHERE id = ${fx.A.event}`,
        "delete of an event a delivery still names"
      );

      expect(String((eventRejected as { errno?: string }).errno)).toBe("23503");

      // delivery <- replay row
      await insertReplay(fx.A, fx.A.delivery, fx.A.delivery2);

      for (const id of [fx.A.delivery, fx.A.delivery2]) {
        const rejected = await assertRejected(
          sql`DELETE FROM awcms_domain_event_deliveries WHERE id = ${id}`,
          "delete of a delivery a replay row still names"
        );

        expect(String((rejected as { errno?: string }).errno)).toBe("23503");
      }

      // delivery <- replay child delivery
      await insertDelivery(fx.B, fx.B.event, fx.B.delivery);

      const childRejected = await assertRejected(
        sql`DELETE FROM awcms_domain_event_deliveries WHERE id = ${fx.B.delivery}`,
        "delete of a delivery a replay child still names"
      );

      expect(String((childRejected as { errno?: string }).errno)).toBe("23503");

      // Leaves first, then the parent: the order still works.
      await sql`DELETE FROM awcms_domain_event_replays WHERE tenant_id = ${A}`;
      await sql`DELETE FROM awcms_domain_event_deliveries WHERE tenant_id = ${A}`;
      await sql`DELETE FROM awcms_domain_events WHERE tenant_id = ${A}`;

      const left = (await sql`
        SELECT count(*)::int AS n FROM awcms_domain_events WHERE tenant_id = ${A}
      `) as { n: number }[];

      expect(left[0]!.n).toBe(0);
    });

    test("the retention purge, run as awcms_worker, still deletes a settled unreferenced delivery and spares a referenced one", async () => {
      expect(workerRoleActivated).toBe(true);

      const sql = getAdminSql();
      const old = "2020-01-01T00:00:00Z";
      const unreferenced = fx.A.delivery;
      const referenced = fx.A.delivery2;

      // delivery2 is named by a replay row; delivery is free. Both settled+old.
      await insertReplay(fx.A, referenced, referenced);
      await sql`
        UPDATE awcms_domain_event_deliveries
        SET status = 'delivered', updated_at = ${old}::timestamptz
        WHERE tenant_id = ${A}
      `;

      const result = await purgeSettledDeliveries(
        getWorkerRoleSql(),
        A,
        { isDescriptorHeld: async () => false } as never,
        { retentionDays: 30 }
      );

      expect(result.purgedRows).toBe(1);

      const rows = (await sql`
        SELECT id FROM awcms_domain_event_deliveries WHERE tenant_id = ${A}
      `) as { id: string }[];

      expect(rows.map((r) => r.id)).toEqual([referenced]);
      expect(rows.map((r) => r.id)).not.toContain(unreferenced);
    });

    // ---------------------------------------------------------------------
    // The ledger shrank, and G1 is what keeps it honest.
    // ---------------------------------------------------------------------

    test("the ledger holds no entry for any of the 4 phase-5 keys or the earlier twinned keys", () => {
      for (const k of keys) {
        expect(SINGLE_COLUMN_LEDGER_KEYS.has(ledgerKeyOf(k)), k.name).toBe(
          false
        );
      }

      for (const key of EARLIER_PHASE_LEDGER_KEYS) {
        expect(SINGLE_COLUMN_LEDGER_KEYS.has(key), key).toBe(false);
      }

      // The whole domain-events group left the ledger.
      expect(
        [...SINGLE_COLUMN_LEDGER_KEYS].filter((key) =>
          /^awcms_domain_event/.test(key)
        )
      ).toEqual([]);
    });

    test("the identity, workflow and retired access keys are untouched and stay in the ledger", () => {
      for (const key of [
        "awcms_access_assignments.role_id -> awcms_roles(id)",
        "awcms_access_assignments.tenant_user_id -> awcms_tenant_users(id)",
        "awcms_external_identities.identity_id -> awcms_identities(id)"
      ]) {
        expect(SINGLE_COLUMN_LEDGER_KEYS.has(key), key).toBe(true);
      }
    });

    type World = Omit<CatalogueInput, "tables" | "fks">;

    const world = (): World => ({
      owners: TABLE_OWNERS,
      registry: TABLE_OWNERSHIP_REGISTRY,
      moduleKeys: new Set(listModules().map((module) => module.key)),
      nonModuleOwners: new Set([INFRASTRUCTURE_OWNER, TOOLING_OWNER]),
      literalWriters: new Map(),
      singleColumnLedger: SINGLE_COLUMN_LEDGER_KEYS,
      crossOwnerPairs: new Set(CROSS_OWNER_FK_PAIRS),
      cascadeExceptions: CASCADE_EXCEPTIONS
    });

    /** Runs `ddl` in a transaction that is ALWAYS rolled back, then reads G1 over the live catalog. */
    async function problemsAfter(ddl: string[]): Promise<string[]> {
      let found: string[] = [];

      try {
        await getAdminSql().begin(async (tx) => {
          for (const statement of ddl) {
            await tx.unsafe(statement);
          }

          const tables = (await tx.unsafe(
            CATALOGUE_TABLES_SQL
          )) as CatalogueTable[];
          const fks = (await tx.unsafe(CATALOGUE_FKS_SQL)) as CatalogueFk[];

          found = findCatalogueProblems({ ...world(), tables, fks });
          throw ROLLBACK;
        });
      } catch (error) {
        if (error !== ROLLBACK) {
          throw error;
        }
      }

      return found;
    }

    test("G1 is green over the migrated catalog", async () => {
      expect(await problemsAfter([])).toEqual([]);
    });

    for (const k of keys) {
      test(`mutation: dropping ${k.constraint} turns G1 red`, async () => {
        const problems = await problemsAfter([
          `ALTER TABLE ${k.table} DROP CONSTRAINT ${k.constraint}`
        ]);

        // The single-column key it twinned is unsafe again and not in the ledger.
        expect(
          problems.some((p) => p.includes(ledgerKeyOf(k))),
          `${ledgerKeyOf(k)} reported`
        ).toBe(true);
      });
    }

    test("mutation: a composite key left NOT VALID turns G1 red (old rows would be unchecked)", async () => {
      const k = keys[0]!;
      const problems = await problemsAfter([
        `ALTER TABLE ${k.table} DROP CONSTRAINT ${k.constraint}`,
        `ALTER TABLE ${k.table} ADD CONSTRAINT ${k.constraint}
         FOREIGN KEY (tenant_id, ${k.col})
         REFERENCES ${k.parentTable} (tenant_id, id) NOT VALID`
      ]);

      expect(problems.some((p) => p.includes(ledgerKeyOf(k)))).toBe(true);
    });

    test("mutation: a ledger entry brought back for a twinned key turns G1 red", async () => {
      const k = keys[0]!;
      let found: string[] = [];

      try {
        await getAdminSql().begin(async (tx) => {
          const tables = (await tx.unsafe(
            CATALOGUE_TABLES_SQL
          )) as CatalogueTable[];
          const fks = (await tx.unsafe(CATALOGUE_FKS_SQL)) as CatalogueFk[];

          found = findCatalogueProblems({
            ...world(),
            tables,
            fks,
            singleColumnLedger: new Set([
              ...SINGLE_COLUMN_LEDGER_KEYS,
              ledgerKeyOf(k)
            ])
          });
          throw ROLLBACK;
        });
      } catch (error) {
        if (error !== ROLLBACK) {
          throw error;
        }
      }

      expect(
        found.some(
          (p) =>
            p.includes(ledgerKeyOf(k)) && p.includes("twin now protects it")
        )
      ).toBe(true);
    });

    test("VALIDATE passes over legitimate data and refuses a pre-existing cross-tenant row", async () => {
      const sql = getAdminSql();
      const name = "awcms_domain_event_replays_original_tenant_fk";
      const ddlAdd = `ALTER TABLE awcms_domain_event_replays ADD CONSTRAINT ${name}
         FOREIGN KEY (tenant_id, original_delivery_id)
         REFERENCES awcms_domain_event_deliveries (tenant_id, id) NOT VALID`;

      // The key as sql/707 left it (NOT VALID), over legitimate data: sql/708's
      // statement must succeed. The transaction is thrown away afterwards.
      try {
        await sql.begin(async (tx) => {
          await tx`INSERT INTO awcms_domain_event_replays
                     (tenant_id, original_delivery_id, replay_delivery_id, requested_by, reason)
                   VALUES (${A}, ${fx.A.delivery}, ${fx.A.delivery2}, ${uuid()}, 'ok')`;
          await tx.unsafe(
            `ALTER TABLE awcms_domain_event_replays DROP CONSTRAINT ${name}`
          );
          await tx.unsafe(ddlAdd);
          await tx.unsafe(
            `ALTER TABLE awcms_domain_event_replays VALIDATE CONSTRAINT ${name}`
          );
          throw ROLLBACK;
        });
      } catch (error) {
        expect(error).toBe(ROLLBACK);
      }

      // The same, with a row that predates the key and names tenant B's delivery
      // (written with FK triggers off, as a pre-existing corrupt row would be):
      // VALIDATE must refuse it, naming the constraint.
      let failure: unknown;

      try {
        await sql.begin(async (tx) => {
          await tx.unsafe(
            `ALTER TABLE awcms_domain_event_replays DROP CONSTRAINT ${name}`
          );
          await tx.unsafe(`SET LOCAL session_replication_role = replica`);
          await tx`INSERT INTO awcms_domain_event_replays
                     (tenant_id, original_delivery_id, replay_delivery_id, requested_by, reason)
                   VALUES (${A}, ${fx.B.delivery}, ${fx.A.delivery2}, ${uuid()}, 'bad')`;
          await tx.unsafe(`SET LOCAL session_replication_role = origin`);
          await tx.unsafe(ddlAdd);
          await tx.unsafe(
            `ALTER TABLE awcms_domain_event_replays VALIDATE CONSTRAINT ${name}`
          );
        });
      } catch (error) {
        failure = error;
      }

      expect(failure).toBeDefined();
      expect(String((failure as { constraint?: string }).constraint)).toBe(
        name
      );

      // Nothing leaked out of the thrown-away transactions.
      const left = (await sql`
        SELECT convalidated FROM pg_constraint WHERE conname = ${name}
      `) as { convalidated: boolean }[];

      expect(left).toEqual([{ convalidated: true }]);
    });
  }
);
