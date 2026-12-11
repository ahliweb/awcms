/**
 * Phase 1 of the composite `(tenant_id, id)` foreign keys (Issue #1640,
 * migrations sql/540-542).
 *
 * The single-column keys (`child.col -> parent(id)`) prove a parent EXISTS, not
 * that it belongs to the child's tenant. Nine of them, between tenant-scoped
 * tables of different modules, gained a composite twin. This file proves, per
 * key, that:
 *
 * - the catalog holds the composite key, VALIDATED (sql/542 ran), with the
 *   intended ON DELETE action;
 * - a same-tenant child row is accepted (legitimate data stays valid);
 * - a child row naming ANOTHER tenant's parent is refused by the composite key
 *   itself, on INSERT and on UPDATE. The check names the composite constraint,
 *   so a single-column key (which would accept the row) cannot satisfy it.
 *
 * ## Why the connection is the admin one
 *
 * The admin connection bypasses RLS, so the only thing standing between tenant
 * A's row and tenant B's parent is the foreign key under test. Run against a
 * database WITHOUT sql/540-542 (move them out of `sql/`) every cross-tenant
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
  assertRejected,
  getAdminSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";

const suite = integrationEnabled ? describe : describe.skip;

const A = "c0a1c0a1-1c0a-4c0a-8c0a-c0a1c0a1a001";
const B = "c0a1c0a1-1c0a-4c0a-8c0a-c0a1c0a1b002";

type Fixture = {
  tenant: string;
  identity: string;
  tenantUser: string;
  /** A second tenant user, never referenced by the workflow instance, so deleting it is possible. */
  spareTenantUser: string;
  domain: string;
  media: string;
  instance: string;
  /** A second instance, so an UPDATE has somewhere same-tenant to move from. */
  spareInstance: string;
  source: string;
  employment: string;
};

const fx: Record<"A" | "B", Fixture> = {
  A: {} as Fixture,
  B: {} as Fixture
};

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
  const identity = await one(sql`
    INSERT INTO awcms_identities
      (tenant_id, profile_id, login_identifier, password_hash, status)
    VALUES (${tenant}, ${profile}, ${code + "@example.test"}, 'not-a-real-hash', 'active')
    RETURNING id
  `);
  const tenantUser = await one(sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id, status)
    VALUES (${tenant}, ${identity}, 'active') RETURNING id
  `);

  const profile2 = await one(sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenant}, 'person', ${code + "-spare"}) RETURNING id
  `);
  const identity2 = await one(sql`
    INSERT INTO awcms_identities
      (tenant_id, profile_id, login_identifier, password_hash, status)
    VALUES (${tenant}, ${profile2}, ${"spare-" + code + "@example.test"}, 'not-a-real-hash', 'active')
    RETURNING id
  `);
  const spareTenantUser = await one(sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id, status)
    VALUES (${tenant}, ${identity2}, 'active') RETURNING id
  `);

  const domain = await one(sql`
    INSERT INTO awcms_tenant_domains (tenant_id, hostname, normalized_hostname)
    VALUES (${tenant}, ${code + ".example.test"}, ${code + ".example.test"})
    RETURNING id
  `);
  const media = await one(sql`
    INSERT INTO awcms_news_media_objects
      (tenant_id, bucket_name, object_key, public_url, mime_type, created_by_tenant_user_id)
    VALUES (${tenant}, 'b',
            ${`news-media/${tenant}/2026/12/${crypto.randomUUID()}.png`},
            ${"https://m.example.test/" + code},
            'image/png', ${tenantUser})
    RETURNING id
  `);
  const definition = await one(sql`
    INSERT INTO awcms_workflow_definitions (tenant_id, workflow_key, name, graph)
    VALUES (${tenant}, ${"wf-" + code}, 'wf', '{}'::jsonb) RETURNING id
  `);
  const instance = await one(sql`
    INSERT INTO awcms_workflow_instances
      (tenant_id, workflow_definition_id, resource_type, resource_id, requested_by_tenant_user_id)
    VALUES (${tenant}, ${definition}, 'doc', 'r1', ${tenantUser}) RETURNING id
  `);
  const spareInstance = await one(sql`
    INSERT INTO awcms_workflow_instances
      (tenant_id, workflow_definition_id, resource_type, resource_id, requested_by_tenant_user_id)
    VALUES (${tenant}, ${definition}, 'doc', 'r2', ${tenantUser}) RETURNING id
  `);
  const source = await one(sql`
    INSERT INTO awcms_engagement_sources
      (tenant_id, code, name, consent_copy_version, token_hash, token_prefix)
    VALUES (${tenant}, 'src', 'Source', 'v1',
            ${"a1:" + crypto.randomUUID().replaceAll("-", "").repeat(2)},
            ${code.replace("-", "").padEnd(6, "x").slice(0, 6)})
    RETURNING id
  `);
  const employment = await one(sql`
    INSERT INTO awcms_hr_employments (tenant_id, profile_id, employee_no, hired_on)
    VALUES (${tenant}, ${profile}, ${"E-" + code}, '2026-01-01') RETURNING id
  `);

  fx[label] = {
    tenant,
    identity,
    tenantUser,
    spareTenantUser,
    domain,
    media,
    instance,
    spareInstance,
    source,
    employment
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
  /** `pg_get_constraintdef` fragment that must appear (after the column list). */
  onDelete: string;
  insert: (own: Fixture, parent: string) => Promise<void>;
  /** The parent id the same-tenant row uses and the other tenant's parent id. */
  pick: (f: Fixture) => string;
  /**
   * A BEFORE trigger on the child already refuses a foreign-tenant parent
   * with its own error (awcms_hr_attendance_corrections, sql/198;
   * awcms_engagement_source_domains, sql/327). The key is the second,
   * independent layer there; to prove the KEY, that table's user triggers are
   * disabled around the statement.
   */
  guardedByTrigger?: boolean;
  /** Present on nullable keys with SET NULL: how to prove the action. */
  setNull?: {
    deleteParent: (f: Fixture) => Promise<void>;
    spareParent: (f: Fixture) => string;
  };
};

const keys: KeyCase[] = [
  {
    name: "awcms_abac_decision_logs.tenant_user_id -> awcms_tenant_users",
    table: "awcms_abac_decision_logs",
    col: "tenant_user_id",
    constraint: "awcms_abac_decision_logs_tenant_user_tenant_fk",
    parentTable: "awcms_tenant_users",
    onDelete: "",
    pick: (f) => f.tenantUser,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_abac_decision_logs
          (tenant_id, tenant_user_id, module_key, activity_code, action, decision, reason)
        VALUES (${own.tenant}, ${parent}, 'm', 'a', 'read', 'deny', 'fixture')
      `;
    }
  },
  {
    name: "awcms_engagement_source_domains.tenant_domain_id -> awcms_tenant_domains",
    table: "awcms_engagement_source_domains",
    col: "tenant_domain_id",
    constraint: "awcms_engagement_source_domains_domain_tenant_fk",
    parentTable: "awcms_tenant_domains",
    onDelete: "",
    guardedByTrigger: true,
    pick: (f) => f.domain,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_engagement_source_domains
          (tenant_id, source_id, tenant_domain_id)
        VALUES (${own.tenant}, ${own.source}, ${parent})
      `;
    }
  },
  {
    name: "awcms_hr_attendance_corrections.workflow_instance_id -> awcms_workflow_instances",
    table: "awcms_hr_attendance_corrections",
    col: "workflow_instance_id",
    constraint: "awcms_hr_attendance_corrections_instance_tenant_fk",
    parentTable: "awcms_workflow_instances",
    onDelete: "",
    guardedByTrigger: true,
    pick: (f) => f.instance,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_hr_attendance_corrections
          (tenant_id, employment_id, kind, proposed_kind, proposed_occurred_at,
           reason, workflow_instance_id, requested_by)
        VALUES (${own.tenant}, ${own.employment}, 'add', 'clock_in', now(),
                'fixture', ${parent}, ${own.tenantUser})
      `;
    }
  },
  {
    name: "awcms_news_portal_ad_placements.media_object_id -> awcms_news_media_objects",
    table: "awcms_news_portal_ad_placements",
    col: "media_object_id",
    constraint: "awcms_news_portal_ad_placements_media_tenant_fk",
    parentTable: "awcms_news_media_objects",
    onDelete: "",
    pick: (f) => f.media,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_news_portal_ad_placements
          (tenant_id, placement_key, name, media_object_id)
        VALUES (${own.tenant}, 'header_banner', 'Placement', ${parent})
      `;
    }
  },
  {
    name: "awcms_omes_ai_egress_approvals.requested_by_tenant_user_id -> awcms_tenant_users",
    table: "awcms_omes_ai_egress_approvals",
    col: "requested_by_tenant_user_id",
    constraint: "awcms_omes_egress_approvals_requester_tenant_fk",
    parentTable: "awcms_tenant_users",
    onDelete: "ON DELETE SET NULL (requested_by_tenant_user_id)",
    pick: (f) => f.spareTenantUser,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_omes_ai_egress_approvals
          (tenant_id, correlation_id, idempotency_key, server_id, policy_version,
           classification, destination, reason_code, requested_approve,
           requested_by_tenant_user_id)
        VALUES (${own.tenant}, ${crypto.randomUUID()}, ${crypto.randomUUID()}, 's',
                'v1', 'CONFIDENTIAL', 'private_endpoint',
                'AI_EGRESS_APPROVAL_REQUIRED_CONFIDENTIAL_PRIVATE_ENDPOINT', true, ${parent})
      `;
    },
    setNull: {
      spareParent: (f) => f.spareTenantUser,
      deleteParent: async (f) => {
        // The spare user's identity row is not referenced by anything else.
        await getAdminSql()`
          DELETE FROM awcms_tenant_users WHERE id = ${f.spareTenantUser}
        `;
      }
    }
  },
  {
    name: "awcms_omes_ai_egress_approvals.workflow_instance_id -> awcms_workflow_instances",
    table: "awcms_omes_ai_egress_approvals",
    col: "workflow_instance_id",
    constraint: "awcms_omes_egress_approvals_instance_tenant_fk",
    parentTable: "awcms_workflow_instances",
    // sql/541 made this key SET NULL (col); sql/796 (Issue #1818, ADR-0185
    // slice S2) replaced it with NO ACTION, which `pg_get_constraintdef` prints
    // as no ON DELETE clause at all. The purge deletes workflow instances now,
    // and a key that nulled "which approval decided this" would make that
    // silent; NO ACTION refuses instead. The test pins the action that is true
    // after the LAST migration, not the one sql/541 wrote.
    onDelete: "",
    pick: (f) => f.instance,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_omes_ai_egress_approvals
          (tenant_id, correlation_id, idempotency_key, server_id, policy_version,
           classification, destination, reason_code, requested_approve,
           workflow_instance_id)
        VALUES (${own.tenant}, ${crypto.randomUUID()}, ${crypto.randomUUID()}, 's',
                'v1', 'CONFIDENTIAL', 'private_endpoint',
                'AI_EGRESS_APPROVAL_REQUIRED_CONFIDENTIAL_PRIVATE_ENDPOINT', true, ${parent})
      `;
    }
  },
  {
    name: "awcms_omes_operation_requests.workflow_instance_id -> awcms_workflow_instances",
    table: "awcms_omes_operation_requests",
    col: "workflow_instance_id",
    constraint: "awcms_omes_operation_requests_instance_tenant_fk",
    parentTable: "awcms_workflow_instances",
    // sql/541 made this key SET NULL (col); sql/796 (Issue #1818, ADR-0185
    // slice S2) replaced it with NO ACTION, which `pg_get_constraintdef` prints
    // as no ON DELETE clause at all. The purge deletes workflow instances now,
    // and a key that nulled "which approval decided this" would make that
    // silent; NO ACTION refuses instead. The test pins the action that is true
    // after the LAST migration, not the one sql/541 wrote.
    onDelete: "",
    pick: (f) => f.instance,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_omes_operation_requests
          (tenant_id, request_id, server_id, operation, workflow_instance_id)
        VALUES (${own.tenant}, ${crypto.randomUUID()}, 's', 'op', ${parent})
      `;
    }
  },
  {
    name: "awcms_visit_events.identity_id -> awcms_identities",
    table: "awcms_visit_events",
    col: "identity_id",
    constraint: "awcms_visit_events_identity_tenant_fk",
    parentTable: "awcms_identities",
    onDelete: "",
    pick: (f) => f.identity,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_visit_events
          (tenant_id, identity_id, method, area, path_sanitized, human_status)
        VALUES (${own.tenant}, ${parent}, 'GET', 'public', '/', 'human')
      `;
    }
  },
  {
    name: "awcms_visitor_sessions.identity_id -> awcms_identities",
    table: "awcms_visitor_sessions",
    col: "identity_id",
    constraint: "awcms_visitor_sessions_identity_tenant_fk",
    parentTable: "awcms_identities",
    onDelete: "",
    pick: (f) => f.identity,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_visitor_sessions
          (tenant_id, identity_id, visitor_key_hash, area)
        VALUES (${own.tenant}, ${parent}, ${crypto.randomUUID()}, 'public')
      `;
    }
  }
];

/** Runs `fn`, with the child table's user triggers off when the key is trigger-guarded. */
async function withGuardOff<T>(k: KeyCase, fn: () => Promise<T>): Promise<T> {
  if (!k.guardedByTrigger) {
    return fn();
  }

  const sql = getAdminSql();

  await sql.unsafe(`ALTER TABLE ${k.table} DISABLE TRIGGER USER`);

  try {
    return await fn();
  } finally {
    await sql.unsafe(`ALTER TABLE ${k.table} ENABLE TRIGGER USER`);
  }
}

suite("phase-1 composite tenant-scoped foreign keys (#1640)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seedTenant("A", A, "cfk-a");
    await seedTenant("B", B, "cfk-b");
  });

  test("the table covers nine keys, each constraint name unique and within 63 bytes", () => {
    expect(keys).toHaveLength(9);
    expect(new Set(keys.map((k) => k.constraint)).size).toBe(9);

    for (const k of keys) {
      expect(k.constraint.length).toBeLessThanOrEqual(63);
    }
  });

  test("every composite key exists, is validated, and keeps the old ON DELETE action", async () => {
    const rows = (await getAdminSql()`
      SELECT conname,
             convalidated,
             conrelid::regclass::text AS child,
             confrelid::regclass::text AS parent,
             pg_get_constraintdef(oid) AS def
      FROM pg_constraint
      WHERE contype = 'f' AND conname = ANY(${keys.map((k) => k.constraint)})
    `) as {
      conname: string;
      convalidated: boolean;
      child: string;
      parent: string;
      def: string;
    }[];
    const byName = new Map(rows.map((r) => [r.conname, r]));

    for (const k of keys) {
      const row = byName.get(k.constraint);

      expect(row, k.constraint).toBeDefined();
      // sql/542 ran: a key left NOT VALID would not cover the old rows.
      expect(row!.convalidated, `${k.constraint} validated`).toBe(true);
      expect(row!.child).toBe(k.table);
      expect(row!.parent).toBe(k.parentTable);
      expect(row!.def).toContain(
        `FOREIGN KEY (tenant_id, ${k.col}) REFERENCES ${k.parentTable}(tenant_id, id)`
      );
      expect(row!.def.includes("ON DELETE SET NULL")).toBe(k.onDelete !== "");
      if (k.onDelete !== "") {
        expect(row!.def).toContain(k.onDelete);
      }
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

  for (const k of keys) {
    test(`${k.name}: same-tenant parent accepted, other tenant's parent refused`, async () => {
      const inserted = await withGuardOff(k, async () => {
        // Existing legitimate data stays valid.
        await k.insert(fx.A, k.pick(fx.A));

        // INSERT naming tenant B's parent from tenant A's row.
        return assertRejected(
          k.insert(fx.A, k.pick(fx.B)),
          `${k.table} insert naming another tenant's parent`
        );
      });

      expect(String((inserted as { constraint?: string }).constraint)).toBe(
        k.constraint
      );
    });

    test(`${k.name}: re-pointing an existing row at another tenant's parent is refused`, async () => {
      const updated = await withGuardOff(k, async () => {
        await k.insert(fx.A, k.pick(fx.A));

        return assertRejected(
          getAdminSql().unsafe(
            `UPDATE ${k.table} SET ${k.col} = $1 WHERE tenant_id = $2 AND ${k.col} = $3`,
            [k.pick(fx.B), A, k.pick(fx.A)]
          ),
          `${k.table} update to another tenant's parent`
        );
      });

      expect(String((updated as { constraint?: string }).constraint)).toBe(
        k.constraint
      );
    });
  }

  for (const k of keys.filter((x) => x.setNull)) {
    test(`${k.name}: deleting the parent nulls only the reference column`, async () => {
      const spare = k.setNull!.spareParent(fx.A);

      await k.insert(fx.A, spare);
      await k.setNull!.deleteParent(fx.A);

      const rows = (await getAdminSql().unsafe(
        `SELECT tenant_id, ${k.col} AS ref FROM ${k.table} WHERE tenant_id = $1`,
        [A]
      )) as { tenant_id: string; ref: string | null }[];

      expect(rows).toHaveLength(1);
      expect(rows[0]!.tenant_id).toBe(A);
      expect(rows[0]!.ref).toBeNull();
    });
  }

  test("a NULL reference on a nullable key is still allowed (no parent is not another tenant's parent)", async () => {
    await getAdminSql()`
      INSERT INTO awcms_visitor_sessions (tenant_id, identity_id, visitor_key_hash, area)
      VALUES (${A}, NULL, ${crypto.randomUUID()}, 'public')
    `;
  });
  test("VALIDATE passes over legitimate data and refuses a pre-existing cross-tenant row", async () => {
    const sql = getAdminSql();
    const name = "awcms_visitor_sessions_identity_tenant_fk";
    const ROLLBACK = new Error("rollback sentinel");

    // The key as sql/541 left it (NOT VALID), over legitimate data: sql/542's
    // statement must succeed. The transaction is thrown away afterwards.
    try {
      await sql.begin(async (tx) => {
        await tx`INSERT INTO awcms_visitor_sessions (tenant_id, identity_id, visitor_key_hash, area)
                 VALUES (${A}, ${fx.A.identity}, ${crypto.randomUUID()}, 'public')`;
        await tx.unsafe(
          `ALTER TABLE awcms_visitor_sessions DROP CONSTRAINT ${name}`
        );
        await tx.unsafe(
          `ALTER TABLE awcms_visitor_sessions ADD CONSTRAINT ${name}
             FOREIGN KEY (tenant_id, identity_id)
             REFERENCES awcms_identities (tenant_id, id) NOT VALID`
        );
        await tx.unsafe(
          `ALTER TABLE awcms_visitor_sessions VALIDATE CONSTRAINT ${name}`
        );
        throw ROLLBACK;
      });
    } catch (error) {
      expect(error).toBe(ROLLBACK);
    }

    // The same, with a row that predates the key and names tenant B's identity
    // (written with FK triggers off, as a pre-existing corrupt row would be):
    // VALIDATE must refuse it, naming the constraint.
    let failure: unknown;

    try {
      await sql.begin(async (tx) => {
        await tx.unsafe(
          `ALTER TABLE awcms_visitor_sessions DROP CONSTRAINT ${name}`
        );
        await tx.unsafe(`SET LOCAL session_replication_role = replica`);
        await tx`INSERT INTO awcms_visitor_sessions (tenant_id, identity_id, visitor_key_hash, area)
                 VALUES (${A}, ${fx.B.identity}, ${crypto.randomUUID()}, 'public')`;
        await tx.unsafe(`SET LOCAL session_replication_role = origin`);
        await tx.unsafe(
          `ALTER TABLE awcms_visitor_sessions ADD CONSTRAINT ${name}
             FOREIGN KEY (tenant_id, identity_id)
             REFERENCES awcms_identities (tenant_id, id) NOT VALID`
        );
        await tx.unsafe(
          `ALTER TABLE awcms_visitor_sessions VALIDATE CONSTRAINT ${name}`
        );
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeDefined();
    expect(String((failure as { constraint?: string }).constraint)).toBe(name);

    // Nothing leaked out of the thrown-away transactions.
    const left = (await sql`
      SELECT convalidated FROM pg_constraint WHERE conname = ${name}
    `) as { convalidated: boolean }[];

    expect(left).toEqual([{ convalidated: true }]);
  });
});
