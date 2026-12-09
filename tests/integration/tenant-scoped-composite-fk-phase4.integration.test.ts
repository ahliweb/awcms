/**
 * Phase 4 of the composite `(tenant_id, id)` foreign keys (Issue #1640,
 * migrations sql/703-705): the identity_access roles/access group, email and
 * omes. The identity group, the workflow group and the domain-events group are
 * NOT part of this phase.
 *
 * The single-column keys (`child.col -> parent(id)`) prove a parent EXISTS, not
 * that it belongs to the child's tenant. Five of them, every one inside one
 * module, gained a composite twin. This file proves, per key, that:
 *
 * - the catalog holds the composite key, VALIDATED (sql/705 ran), with the old
 *   key's ON DELETE action (NO ACTION for four; `SET NULL (operation_request_id)`
 *   for `awcms_omes_jobs`, which must null the reference column only, never
 *   `tenant_id`);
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
 * - the ledger shrank: no entry is left for any of the five keys, the catalog
 *   gate (G1) is green, and deleting or un-validating any one composite key
 *   turns it red (a mutation run against the REAL catalog, in a transaction that
 *   is always rolled back).
 *
 * ## Why the connection is the admin one
 *
 * The admin connection bypasses RLS, so the only thing standing between tenant
 * A's row and tenant B's parent is the foreign key under test (none of the five
 * tables has a same-tenant trigger that refuses a foreign parent; the
 * owner-exclusion trigger of `awcms_role_permissions` looks the role up inside
 * the row's own tenant and lets a foreign role through to the key). Run against
 * a database WITHOUT sql/703-705 (move them out of `sql/`) every cross-tenant
 * test goes red: the row is accepted. That is the recorded red run in the PR.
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

const A = "c0a4c0a4-1c0a-4c0a-8c0a-c0a4c0a4a001";
const B = "c0a4c0a4-1c0a-4c0a-8c0a-c0a4c0a4b002";

type Fixture = {
  tenant: string;
  role: string;
  tenantUser: string;
  message: string;
  operationRequest: string;
};

const fx: Record<"A" | "B", Fixture> = {
  A: {} as Fixture,
  B: {} as Fixture
};

/** One permission, shared by both tenants (awcms_permissions is global). */
let permissionId = "";

const uuid = (): string => crypto.randomUUID();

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

  const role = await one(sql`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${tenant}, ${"role-" + code}, 'role') RETURNING id
  `);
  const profile = await one(sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenant}, 'person', ${code}) RETURNING id
  `);
  const identity = await one(sql`
    INSERT INTO awcms_identities
      (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenant}, ${profile}, ${code + "@example.test"}, 'x')
    RETURNING id
  `);
  const tenantUser = await one(sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenant}, ${identity}) RETURNING id
  `);
  const message = await one(sql`
    INSERT INTO awcms_email_messages
      (tenant_id, category, to_address, to_address_hash, to_address_masked,
       subject)
    VALUES (${tenant}, 'cfk4.test', ${code + "@example.test"}, ${uuid()},
            'x***', 'hello')
    RETURNING id
  `);
  const operationRequest = await one(sql`
    INSERT INTO awcms_omes_operation_requests
      (tenant_id, request_id, server_id, operation)
    VALUES (${tenant}, ${"req-" + uuid()}, 'srv', 'op') RETURNING id
  `);

  fx[label] = { tenant, role, tenantUser, message, operationRequest };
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
  /** `pg_constraint.confdeltype`: `a` NO ACTION, `n` SET NULL. */
  del: "a" | "n";
  /** The parent id the same-tenant row uses (and so the other tenant's parent id). */
  pick: (f: Fixture) => string;
  insert: (own: Fixture, parent: string) => Promise<void>;
};

const keys: KeyCase[] = [
  {
    name: "awcms_role_permissions.role_id -> awcms_roles",
    table: "awcms_role_permissions",
    col: "role_id",
    constraint: "awcms_role_permissions_role_tenant_fk",
    parentTable: "awcms_roles",
    del: "a",
    pick: (f) => f.role,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
        VALUES (${own.tenant}, ${parent}, ${permissionId})
      `;
    }
  },
  {
    name: "awcms_access_assignments.role_id -> awcms_roles",
    table: "awcms_access_assignments",
    col: "role_id",
    constraint: "awcms_access_assignments_role_tenant_fk",
    parentTable: "awcms_roles",
    del: "a",
    pick: (f) => f.role,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_access_assignments (tenant_id, tenant_user_id, role_id)
        VALUES (${own.tenant}, ${own.tenantUser}, ${parent})
      `;
    }
  },
  {
    name: "awcms_access_assignments.tenant_user_id -> awcms_tenant_users",
    table: "awcms_access_assignments",
    col: "tenant_user_id",
    constraint: "awcms_access_assignments_tenant_user_tenant_fk",
    parentTable: "awcms_tenant_users",
    del: "a",
    pick: (f) => f.tenantUser,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_access_assignments (tenant_id, tenant_user_id, role_id)
        VALUES (${own.tenant}, ${parent}, ${own.role})
      `;
    }
  },
  {
    name: "awcms_email_delivery_attempts.message_id -> awcms_email_messages",
    table: "awcms_email_delivery_attempts",
    col: "message_id",
    constraint: "awcms_email_delivery_attempts_message_tenant_fk",
    parentTable: "awcms_email_messages",
    del: "a",
    pick: (f) => f.message,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_email_delivery_attempts
          (tenant_id, message_id, attempt_no, outcome)
        VALUES (${own.tenant}, ${parent}, 1, 'success')
      `;
    }
  },
  {
    // Nullable, ON DELETE SET NULL on the single-column key; the twin nulls
    // only `operation_request_id` (`SET NULL (col)`), never `tenant_id`.
    name: "awcms_omes_jobs.operation_request_id -> awcms_omes_operation_requests",
    table: "awcms_omes_jobs",
    col: "operation_request_id",
    constraint: "awcms_omes_jobs_operation_request_tenant_fk",
    parentTable: "awcms_omes_operation_requests",
    del: "n",
    pick: (f) => f.operationRequest,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_omes_jobs
          (tenant_id, job_id, server_id, operation, operation_request_id)
        VALUES (${own.tenant}, ${"job-" + uuid()}, 'srv', 'op', ${parent})
      `;
    }
  }
];

/**
 * The parents of the keys above. Two gain `UNIQUE (tenant_id, id)` in sql/703;
 * awcms_roles and awcms_tenant_users have had one since long before #1640.
 * Derived from the table of keys, so a key added without a parent key behind it
 * fails the parent test.
 */
const parents = [...new Set(keys.map((k) => k.parentTable))].sort();

/** Phases 1 and 3, still twinned; their ledger entries are gone too. */
const EARLIER_PHASE_LEDGER_KEYS = [
  "awcms_abac_decision_logs.tenant_user_id -> awcms_tenant_users(id)",
  "awcms_engagement_source_domains.tenant_domain_id -> awcms_tenant_domains(id)",
  "awcms_hr_attendance_corrections.workflow_instance_id -> awcms_workflow_instances(id)",
  "awcms_news_portal_ad_placements.media_object_id -> awcms_news_media_objects(id)",
  "awcms_omes_ai_egress_approvals.requested_by_tenant_user_id -> awcms_tenant_users(id)",
  "awcms_omes_ai_egress_approvals.workflow_instance_id -> awcms_workflow_instances(id)",
  "awcms_omes_operation_requests.workflow_instance_id -> awcms_workflow_instances(id)",
  "awcms_visit_events.identity_id -> awcms_identities(id)",
  "awcms_visitor_sessions.identity_id -> awcms_identities(id)",
  "awcms_sync_inbox.node_id -> awcms_sync_nodes(id)",
  "awcms_reporting_export_runs.scheduled_export_id -> awcms_reporting_scheduled_exports(id)",
  "awcms_theming_tenant_state.active_version_id -> awcms_theming_config_versions(id)",
  "awcms_profiles.merged_into_profile_id -> awcms_profiles(id)"
];

const ledgerKeyOf = (k: KeyCase): string =>
  `${k.table}.${k.col} -> ${k.parentTable}(id)`;

const ROLLBACK = new Error("rollback sentinel");

suite(
  "phase-4 composite tenant-scoped foreign keys: roles/access, email, omes (#1640)",
  () => {
    beforeAll(async () => {
      await setupIntegrationDatabase();
    });

    afterAll(async () => {
      await teardownIntegrationDatabase();
    });

    beforeEach(async () => {
      await resetDatabase();
      permissionId = (
        (await getAdminSql()`
          SELECT id FROM awcms_permissions WHERE scope = 'tenant' LIMIT 1
        `) as { id: string }[]
      )[0]!.id;
      await seedTenant("A", A, "cfk4-a");
      await seedTenant("B", B, "cfk4-b");
    });

    test("the table covers five keys, each constraint name unique and within 63 bytes", () => {
      expect(keys).toHaveLength(5);
      expect(new Set(keys.map((k) => k.constraint)).size).toBe(5);
      expect(parents).toEqual([
        "awcms_email_messages",
        "awcms_omes_operation_requests",
        "awcms_roles",
        "awcms_tenant_users"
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

    test("every composite key exists, is validated, and keeps the old ON DELETE action", async () => {
      const rows = (await getAdminSql()`
        SELECT conname,
               convalidated,
               confdeltype::text AS del,
               ARRAY(SELECT a.attname::text
                       FROM unnest(confdelsetcols) AS u(attnum)
                       JOIN pg_attribute a
                         ON a.attrelid = conrelid AND a.attnum = u.attnum
                      ORDER BY a.attname) AS setcols,
               conrelid::regclass::text AS child,
               confrelid::regclass::text AS parent,
               pg_get_constraintdef(oid) AS def
        FROM pg_constraint
        WHERE contype = 'f' AND conname = ANY(${keys.map((k) => k.constraint)})
      `) as {
        conname: string;
        convalidated: boolean;
        del: string;
        setcols: string[];
        child: string;
        parent: string;
        def: string;
      }[];
      const byName = new Map(rows.map((r) => [r.conname, r]));

      for (const k of keys) {
        const row = byName.get(k.constraint);

        expect(row, k.constraint).toBeDefined();
        // sql/705 ran: a key left NOT VALID would not cover the old rows.
        expect(row!.convalidated, `${k.constraint} validated`).toBe(true);
        expect(row!.child).toBe(k.table);
        expect(row!.parent).toBe(k.parentTable);
        expect(row!.def).toContain(
          `FOREIGN KEY (tenant_id, ${k.col}) REFERENCES ${k.parentTable}(tenant_id, id)`
        );
        // `a` is NO ACTION (the single-column key it twins has no ON DELETE);
        // `n` is SET NULL, restricted to the reference column so that
        // `tenant_id` (NOT NULL) is never touched.
        expect(row!.del, `${k.constraint} delete action`).toBe(k.del);
        expect(row!.setcols, `${k.constraint} SET NULL columns`).toEqual(
          k.del === "n" ? [k.col] : []
        );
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

    test("a NULL reference on the nullable key is still allowed (no parent is not another tenant's parent)", async () => {
      await getAdminSql()`
        INSERT INTO awcms_omes_jobs
          (tenant_id, job_id, server_id, operation, operation_request_id)
        VALUES (${A}, ${"job-" + uuid()}, 'srv', 'op', NULL)
      `;
    });

    test("deleting a parent that a child still names is refused, as before (NO ACTION)", async () => {
      const sql = getAdminSql();

      await sql`
        INSERT INTO awcms_email_delivery_attempts
          (tenant_id, message_id, attempt_no, outcome)
        VALUES (${A}, ${fx.A.message}, 1, 'success')
      `;

      const rejected = await assertRejected(
        sql`DELETE FROM awcms_email_messages WHERE id = ${fx.A.message}`,
        "delete of a message a delivery attempt still names"
      );

      expect(String((rejected as { errno?: string }).errno)).toBe("23503");

      await sql`
        INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
        VALUES (${A}, ${fx.A.role}, ${permissionId})
      `;

      const roleRejected = await assertRejected(
        sql`DELETE FROM awcms_roles WHERE id = ${fx.A.role}`,
        "delete of a role a grant still names"
      );

      expect(String((roleRejected as { errno?: string }).errno)).toBe("23503");
    });

    test("deleting the operation request a job names nulls ONLY the reference (SET NULL (col)), never tenant_id", async () => {
      const sql = getAdminSql();
      const jobId = "job-" + uuid();

      await sql`
        INSERT INTO awcms_omes_jobs
          (tenant_id, job_id, server_id, operation, operation_request_id)
        VALUES (${A}, ${jobId}, 'srv', 'op', ${fx.A.operationRequest})
      `;

      await sql`
        DELETE FROM awcms_omes_operation_requests WHERE id = ${fx.A.operationRequest}
      `;

      const rows = (await sql`
        SELECT tenant_id, operation_request_id FROM awcms_omes_jobs
        WHERE job_id = ${jobId}
      `) as { tenant_id: string; operation_request_id: string | null }[];

      expect(rows).toEqual([{ tenant_id: A, operation_request_id: null }]);
    });

    // ---------------------------------------------------------------------
    // The ledger shrank, and G1 is what keeps it honest.
    // ---------------------------------------------------------------------

    test("the ledger holds no entry for any of the 5 phase-4 keys or the earlier twinned keys", () => {
      for (const k of keys) {
        expect(SINGLE_COLUMN_LEDGER_KEYS.has(ledgerKeyOf(k)), k.name).toBe(
          false
        );
      }

      for (const key of EARLIER_PHASE_LEDGER_KEYS) {
        expect(SINGLE_COLUMN_LEDGER_KEYS.has(key), key).toBe(false);
      }

      // The role grant, access assignment, email delivery attempt and omes
      // tables left the ledger entirely.
      expect(
        [...SINGLE_COLUMN_LEDGER_KEYS].filter((key) =>
          /^awcms_(role_permissions|access_assignments|email_|omes_)/.test(key)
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
      const name = "awcms_email_delivery_attempts_message_tenant_fk";
      const ddlAdd = `ALTER TABLE awcms_email_delivery_attempts ADD CONSTRAINT ${name}
         FOREIGN KEY (tenant_id, message_id)
         REFERENCES awcms_email_messages (tenant_id, id) NOT VALID`;

      // The key as sql/704 left it (NOT VALID), over legitimate data: sql/705's
      // statement must succeed. The transaction is thrown away afterwards.
      try {
        await sql.begin(async (tx) => {
          await tx`INSERT INTO awcms_email_delivery_attempts (tenant_id, message_id, attempt_no, outcome)
                   VALUES (${A}, ${fx.A.message}, 1, 'success')`;
          await tx.unsafe(
            `ALTER TABLE awcms_email_delivery_attempts DROP CONSTRAINT ${name}`
          );
          await tx.unsafe(ddlAdd);
          await tx.unsafe(
            `ALTER TABLE awcms_email_delivery_attempts VALIDATE CONSTRAINT ${name}`
          );
          throw ROLLBACK;
        });
      } catch (error) {
        expect(error).toBe(ROLLBACK);
      }

      // The same, with a row that predates the key and names tenant B's message
      // (written with FK triggers off, as a pre-existing corrupt row would be):
      // VALIDATE must refuse it, naming the constraint.
      let failure: unknown;

      try {
        await sql.begin(async (tx) => {
          await tx.unsafe(
            `ALTER TABLE awcms_email_delivery_attempts DROP CONSTRAINT ${name}`
          );
          await tx.unsafe(`SET LOCAL session_replication_role = replica`);
          await tx`INSERT INTO awcms_email_delivery_attempts (tenant_id, message_id, attempt_no, outcome)
                   VALUES (${A}, ${fx.B.message}, 1, 'success')`;
          await tx.unsafe(`SET LOCAL session_replication_role = origin`);
          await tx.unsafe(ddlAdd);
          await tx.unsafe(
            `ALTER TABLE awcms_email_delivery_attempts VALIDATE CONSTRAINT ${name}`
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
