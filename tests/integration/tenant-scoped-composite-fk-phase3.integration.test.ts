/**
 * Phase 3 of the composite `(tenant_id, id)` foreign keys (Issue #1640,
 * migrations sql/700-702): sync_storage, reporting, theming and
 * profile_identity. The identity group is NOT part of this phase.
 *
 * The single-column keys (`child.col -> parent(id)`) prove a parent EXISTS, not
 * that it belongs to the child's tenant. Ten of them, every one inside one
 * module, gained a composite twin. This file proves, per key, that:
 *
 * - the catalog holds the composite key, VALIDATED (sql/702 ran), with the old
 *   key's ON DELETE action (NO ACTION; none of the ten cascades or nulls);
 * - a same-tenant child row is accepted (legitimate data stays valid);
 * - a child row naming ANOTHER tenant's parent is refused by the composite key
 *   itself, on INSERT and on UPDATE (SQLSTATE 23503). The check names the
 *   composite constraint, so a single-column key (which would accept the row)
 *   cannot satisfy it.
 *
 * and, for the set as a whole, that:
 *
 * - each parent carries `UNIQUE (tenant_id, id)` and the single-column keys are
 *   still there (dropped one release later);
 * - each key column is reachable by an index (the lookup PostgreSQL runs when a
 *   parent row changes), so no new index was needed;
 * - the ledger shrank: no entry is left for any of the ten keys, the catalog
 *   gate (G1) is green, and deleting or un-validating any one composite key
 *   turns it red (a mutation run against the REAL catalog, in a transaction that
 *   is always rolled back).
 *
 * ## Why the connection is the admin one
 *
 * The admin connection bypasses RLS, so the only thing standing between tenant
 * A's row and tenant B's parent is the foreign key under test (none of the ten
 * tables has a same-tenant trigger). Run against a database WITHOUT
 * sql/700-702 (move them out of `sql/`) every cross-tenant test goes red: the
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
import {
  assertRejected,
  getAdminSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";

const suite = integrationEnabled ? describe : describe.skip;

const A = "c0a3c0a3-1c0a-4c0a-8c0a-c0a3c0a3a001";
const B = "c0a3c0a3-1c0a-4c0a-8c0a-c0a3c0a3b002";

type Fixture = {
  tenant: string;
  profile: string;
  node: string;
  scheduledExport: string;
  version: string;
};

const fx: Record<"A" | "B", Fixture> = {
  A: {} as Fixture,
  B: {} as Fixture
};

const uuid = (): string => crypto.randomUUID();
/** A 64-character token hash (two uuids without dashes). */
const tokenHash = (): string =>
  uuid().replaceAll("-", "") + uuid().replaceAll("-", "");

async function seedTenant(
  label: "A" | "B",
  tenant: string,
  code: string
): Promise<void> {
  const sql = getAdminSql();
  const one = async (rows: Promise<unknown>) =>
    ((await rows) as { id: string }[])[0]!.id;

  await sql`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${tenant}, ${code}, ${code}, 'active')
  `;

  const profile = await one(sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenant}, 'person', ${code}) RETURNING id
  `);
  const node = await one(sql`
    INSERT INTO awcms_sync_nodes (tenant_id, node_code, node_name)
    VALUES (${tenant}, ${"node-" + code}, 'node') RETURNING id
  `);
  const scheduledExport = await one(sql`
    INSERT INTO awcms_reporting_scheduled_exports
      (tenant_id, projection_key, format, schedule_interval_minutes)
    VALUES (${tenant}, 'sales.daily', 'csv', 60) RETURNING id
  `);
  const version = await one(sql`
    INSERT INTO awcms_theming_config_versions
      (tenant_id, theme_key, theme_version, config, config_hash,
       status, version_number, published_at)
    VALUES (${tenant}, 'default', '1.0.0', '{}'::jsonb, ${uuid()},
            'published', 1, now())
    RETURNING id
  `);

  fx[label] = { tenant, profile, node, scheduledExport, version };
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

const keys: KeyCase[] = [
  {
    name: "awcms_sync_inbox.node_id -> awcms_sync_nodes",
    table: "awcms_sync_inbox",
    col: "node_id",
    constraint: "awcms_sync_inbox_node_tenant_fk",
    parentTable: "awcms_sync_nodes",
    pick: (f) => f.node,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_sync_inbox
          (tenant_id, node_id, batch_id, event_type, aggregate_type, payload_json)
        VALUES (${own.tenant}, ${parent}, ${uuid()}, 'created', 'thing', '{}'::jsonb)
      `;
    }
  },
  {
    name: "awcms_sync_push_batches.node_id -> awcms_sync_nodes",
    table: "awcms_sync_push_batches",
    col: "node_id",
    constraint: "awcms_sync_push_batches_node_tenant_fk",
    parentTable: "awcms_sync_nodes",
    pick: (f) => f.node,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_sync_push_batches (tenant_id, node_id, batch_id, event_count)
        VALUES (${own.tenant}, ${parent}, ${uuid()}, 1)
      `;
    }
  },
  {
    name: "awcms_sync_conflicts.node_id -> awcms_sync_nodes",
    table: "awcms_sync_conflicts",
    col: "node_id",
    constraint: "awcms_sync_conflicts_node_tenant_fk",
    parentTable: "awcms_sync_nodes",
    pick: (f) => f.node,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_sync_conflicts
          (tenant_id, node_id, batch_id, aggregate_type, aggregate_id,
           conflict_type, payload_json)
        VALUES (${own.tenant}, ${parent}, ${uuid()}, 'thing', ${uuid()},
                'version_mismatch', '{}'::jsonb)
      `;
    }
  },
  {
    name: "awcms_object_sync_queue.node_id -> awcms_sync_nodes",
    table: "awcms_object_sync_queue",
    col: "node_id",
    constraint: "awcms_object_sync_queue_node_tenant_fk",
    parentTable: "awcms_sync_nodes",
    pick: (f) => f.node,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_object_sync_queue
          (tenant_id, node_id, object_key, local_path, checksum_sha256,
           byte_size, requires_upload)
        VALUES (${own.tenant}, ${parent}, ${"k-" + uuid()}, '/tmp/x',
                ${"0".repeat(64)}, 1, true)
      `;
    }
  },
  {
    name: "awcms_reporting_export_runs.scheduled_export_id -> awcms_reporting_scheduled_exports",
    table: "awcms_reporting_export_runs",
    col: "scheduled_export_id",
    constraint: "awcms_reporting_export_runs_scheduled_export_tenant_fk",
    parentTable: "awcms_reporting_scheduled_exports",
    pick: (f) => f.scheduledExport,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_reporting_export_runs
          (tenant_id, scheduled_export_id, projection_key, format, status)
        VALUES (${own.tenant}, ${parent}, 'sales.daily', 'csv', 'completed')
      `;
    }
  },
  {
    // One row per tenant (the primary key is tenant_id): an upsert, so the
    // reference is checked on every call and the key under test, not the
    // primary key, is what refuses another tenant's version.
    name: "awcms_theming_tenant_state.active_version_id -> awcms_theming_config_versions",
    table: "awcms_theming_tenant_state",
    col: "active_version_id",
    constraint: "awcms_theming_tenant_state_active_version_tenant_fk",
    parentTable: "awcms_theming_config_versions",
    pick: (f) => f.version,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_theming_tenant_state (tenant_id, active_version_id)
        VALUES (${own.tenant}, ${parent})
        ON CONFLICT (tenant_id)
        DO UPDATE SET active_version_id = EXCLUDED.active_version_id
      `;
    }
  },
  {
    name: "awcms_theming_preview_sessions.version_id -> awcms_theming_config_versions",
    table: "awcms_theming_preview_sessions",
    col: "version_id",
    constraint: "awcms_theming_preview_sessions_version_tenant_fk",
    parentTable: "awcms_theming_config_versions",
    pick: (f) => f.version,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_theming_preview_sessions
          (tenant_id, token_hash, version_id, expires_at)
        VALUES (${own.tenant}, ${tokenHash()}, ${parent},
                now() + interval '1 hour')
      `;
    }
  },
  {
    name: "awcms_profiles.merged_into_profile_id -> awcms_profiles",
    table: "awcms_profiles",
    col: "merged_into_profile_id",
    constraint: "awcms_profiles_merged_into_tenant_fk",
    parentTable: "awcms_profiles",
    pick: (f) => f.profile,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_profiles
          (tenant_id, profile_type, display_name, merged_into_profile_id)
        VALUES (${own.tenant}, 'person', 'merged', ${parent})
      `;
    }
  },
  {
    name: "awcms_profile_identifiers.profile_id -> awcms_profiles",
    table: "awcms_profile_identifiers",
    col: "profile_id",
    constraint: "awcms_profile_identifiers_profile_tenant_fk",
    parentTable: "awcms_profiles",
    pick: (f) => f.profile,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_profile_identifiers
          (tenant_id, profile_id, identifier_type, normalized_value,
           value_hash, masked_value)
        VALUES (${own.tenant}, ${parent}, 'external_code', ${uuid()},
                ${uuid()}, 'x***')
      `;
    }
  },
  {
    name: "awcms_profile_entity_links.profile_id -> awcms_profiles",
    table: "awcms_profile_entity_links",
    col: "profile_id",
    constraint: "awcms_profile_entity_links_profile_tenant_fk",
    parentTable: "awcms_profiles",
    pick: (f) => f.profile,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_profile_entity_links
          (tenant_id, profile_id, module_key, entity_type, entity_id)
        VALUES (${own.tenant}, ${parent}, 'crm_leads', 'lead', ${uuid()})
      `;
    }
  }
];

/**
 * The parents of the keys above. Three gain `UNIQUE (tenant_id, id)` in sql/700;
 * awcms_profiles has had one since sql/174. Derived from the table of keys, so a
 * key added without a parent key behind it fails the parent test.
 */
const parents = [...new Set(keys.map((k) => k.parentTable))].sort();

/** Phase 1 (sql/540-542), still twinned; their ledger entries are gone too. */
const PHASE_1_LEDGER_KEYS = [
  "awcms_abac_decision_logs.tenant_user_id -> awcms_tenant_users(id)",
  "awcms_engagement_source_domains.tenant_domain_id -> awcms_tenant_domains(id)",
  "awcms_hr_attendance_corrections.workflow_instance_id -> awcms_workflow_instances(id)",
  "awcms_news_portal_ad_placements.media_object_id -> awcms_news_media_objects(id)",
  "awcms_omes_ai_egress_approvals.requested_by_tenant_user_id -> awcms_tenant_users(id)",
  "awcms_omes_ai_egress_approvals.workflow_instance_id -> awcms_workflow_instances(id)",
  "awcms_omes_operation_requests.workflow_instance_id -> awcms_workflow_instances(id)",
  "awcms_visit_events.identity_id -> awcms_identities(id)",
  "awcms_visitor_sessions.identity_id -> awcms_identities(id)"
];

const ledgerKeyOf = (k: KeyCase): string =>
  `${k.table}.${k.col} -> ${k.parentTable}(id)`;

const ROLLBACK = new Error("rollback sentinel");

suite(
  "phase-3 composite tenant-scoped foreign keys: sync, reporting, theming, profiles (#1640)",
  () => {
    beforeAll(async () => {
      await setupIntegrationDatabase();
    });

    afterAll(async () => {
      await teardownIntegrationDatabase();
    });

    beforeEach(async () => {
      await resetDatabase();
      await seedTenant("A", A, "cfk3-a");
      await seedTenant("B", B, "cfk3-b");
    });

    test("the table covers ten keys, each constraint name unique and within 63 bytes", () => {
      expect(keys).toHaveLength(10);
      expect(new Set(keys.map((k) => k.constraint)).size).toBe(10);
      expect(parents).toEqual([
        "awcms_profiles",
        "awcms_reporting_scheduled_exports",
        "awcms_sync_nodes",
        "awcms_theming_config_versions"
      ]);

      for (const k of keys) {
        expect(k.constraint.length).toBeLessThanOrEqual(63);
      }
    });

    test("every parent carries UNIQUE (tenant_id, id)", async () => {
      const rows = (await getAdminSql()`
        SELECT conrelid::regclass::text AS parent, pg_get_constraintdef(oid) AS def
        FROM pg_constraint
        WHERE contype = 'u' AND conrelid::regclass::text = ANY(${parents})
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
               conrelid::regclass::text AS child,
               confrelid::regclass::text AS parent,
               pg_get_constraintdef(oid) AS def
        FROM pg_constraint
        WHERE contype = 'f' AND conname = ANY(${keys.map((k) => k.constraint)})
      `) as {
        conname: string;
        convalidated: boolean;
        del: string;
        child: string;
        parent: string;
        def: string;
      }[];
      const byName = new Map(rows.map((r) => [r.conname, r]));

      for (const k of keys) {
        const row = byName.get(k.constraint);

        expect(row, k.constraint).toBeDefined();
        // sql/702 ran: a key left NOT VALID would not cover the old rows.
        expect(row!.convalidated, `${k.constraint} validated`).toBe(true);
        expect(row!.child).toBe(k.table);
        expect(row!.parent).toBe(k.parentTable);
        expect(row!.def).toContain(
          `FOREIGN KEY (tenant_id, ${k.col}) REFERENCES ${k.parentTable}(tenant_id, id)`
        );
        // `a` is NO ACTION: the single-column key it twins has no ON DELETE.
        expect(row!.del, `${k.constraint} delete action`).toBe("a");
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
      // or with `(tenant_id, col)`, serves it. A partial index does not count.
      for (const k of keys) {
        const rows = (await getAdminSql()`
          SELECT i.indkey::int2[] AS cols, t.attnum AS tenant_attnum, c.attnum AS col_attnum
          FROM pg_index i
          JOIN pg_attribute t ON t.attrelid = i.indrelid AND t.attname = 'tenant_id'
          JOIN pg_attribute c ON c.attrelid = i.indrelid AND c.attname = ${k.col}
          WHERE i.indrelid = ${k.table}::regclass
            AND i.indpred IS NULL
        `) as {
          cols: number[];
          tenant_attnum: number;
          col_attnum: number;
        }[];
        const served = rows.some(
          (r) =>
            r.cols[0] === r.col_attnum ||
            (r.cols[0] === r.tenant_attnum && r.cols[1] === r.col_attnum)
        );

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

    test("a NULL reference on a nullable key is still allowed (no parent is not another tenant's parent)", async () => {
      const sql = getAdminSql();

      await sql`
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name, merged_into_profile_id)
        VALUES (${A}, 'person', 'standalone', NULL)
      `;
      await sql`
        INSERT INTO awcms_reporting_export_runs
          (tenant_id, scheduled_export_id, projection_key, format, status)
        VALUES (${A}, NULL, 'sales.daily', 'csv', 'completed')
      `;
      await sql`
        INSERT INTO awcms_theming_tenant_state (tenant_id, active_version_id)
        VALUES (${A}, NULL)
        ON CONFLICT (tenant_id) DO UPDATE SET active_version_id = NULL
      `;
    });

    test("deleting a parent that a child still names is refused, as before (NO ACTION)", async () => {
      const sql = getAdminSql();

      await sql`
        INSERT INTO awcms_sync_push_batches (tenant_id, node_id, batch_id, event_count)
        VALUES (${A}, ${fx.A.node}, ${uuid()}, 1)
      `;

      const rejected = await assertRejected(
        sql`DELETE FROM awcms_sync_nodes WHERE id = ${fx.A.node}`,
        "delete of a node a push batch still names"
      );

      expect(String((rejected as { errno?: string }).errno)).toBe("23503");
    });

    // ---------------------------------------------------------------------
    // The ledger shrank, and G1 is what keeps it honest.
    // ---------------------------------------------------------------------

    test("the ledger holds no entry for any of the 10 phase-3 keys or the 9 phase-1 keys", () => {
      for (const k of keys) {
        expect(SINGLE_COLUMN_LEDGER_KEYS.has(ledgerKeyOf(k)), k.name).toBe(
          false
        );
      }

      for (const key of PHASE_1_LEDGER_KEYS) {
        expect(SINGLE_COLUMN_LEDGER_KEYS.has(key), key).toBe(false);
      }

      // The sync, reporting, theming and profile tables left the ledger
      // entirely (awcms_identities.profile_id is an identity-group key and is
      // keyed by the table awcms_identities, so it does not match).
      expect(
        [...SINGLE_COLUMN_LEDGER_KEYS].filter((key) =>
          /^awcms_(sync_|object_sync_queue|reporting_|theming_|profile)/.test(
            key
          )
        )
      ).toEqual([]);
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
      const name = "awcms_sync_push_batches_node_tenant_fk";
      const ddlAdd = `ALTER TABLE awcms_sync_push_batches ADD CONSTRAINT ${name}
         FOREIGN KEY (tenant_id, node_id)
         REFERENCES awcms_sync_nodes (tenant_id, id) NOT VALID`;

      // The key as sql/701 left it (NOT VALID), over legitimate data: sql/702's
      // statement must succeed. The transaction is thrown away afterwards.
      try {
        await sql.begin(async (tx) => {
          await tx`INSERT INTO awcms_sync_push_batches (tenant_id, node_id, batch_id, event_count)
                   VALUES (${A}, ${fx.A.node}, ${uuid()}, 1)`;
          await tx.unsafe(
            `ALTER TABLE awcms_sync_push_batches DROP CONSTRAINT ${name}`
          );
          await tx.unsafe(ddlAdd);
          await tx.unsafe(
            `ALTER TABLE awcms_sync_push_batches VALIDATE CONSTRAINT ${name}`
          );
          throw ROLLBACK;
        });
      } catch (error) {
        expect(error).toBe(ROLLBACK);
      }

      // The same, with a row that predates the key and names tenant B's node
      // (written with FK triggers off, as a pre-existing corrupt row would be):
      // VALIDATE must refuse it, naming the constraint.
      let failure: unknown;

      try {
        await sql.begin(async (tx) => {
          await tx.unsafe(
            `ALTER TABLE awcms_sync_push_batches DROP CONSTRAINT ${name}`
          );
          await tx.unsafe(`SET LOCAL session_replication_role = replica`);
          await tx`INSERT INTO awcms_sync_push_batches (tenant_id, node_id, batch_id, event_count)
                   VALUES (${A}, ${fx.B.node}, ${uuid()}, 1)`;
          await tx.unsafe(`SET LOCAL session_replication_role = origin`);
          await tx.unsafe(ddlAdd);
          await tx.unsafe(
            `ALTER TABLE awcms_sync_push_batches VALIDATE CONSTRAINT ${name}`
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
