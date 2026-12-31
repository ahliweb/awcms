/**
 * Issue #1397, second slice. The purge runs as `awcms_worker`, so the grants and
 * floors of sql/1450 are what is tested. Ages use the database clock. Rows are
 * seeded with the foreign keys suspended: no parent is under test here. Gated on
 * `DATABASE_URL` (harness section Gating).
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
  getAdminSql,
  getWorkerRoleSql,
  integrationEnabled,
  reassertRuntimeRoleLogins,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import {
  BLOG_REVISIONS_PURGE_FLOOR_TRIGGER,
  pinPolicyExpression,
  pinTriggerFunction,
  SOFT_DELETE_RETENTION_FLOOR_POLICIES
} from "../../scripts/security-readiness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { runDataLifecycleArchivePurge } from "../../src/modules/data-lifecycle/application/archive-purge-job";
import type { ArchivePort } from "../../src/modules/data-lifecycle/domain/archive-port";
import { softDeleteAuthProvider } from "../../src/modules/identity-access/application/auth-provider-directory";
import {
  countExpiredHealthChecks,
  purgeExpiredHealthChecks
} from "../../src/modules/module-management/application/health-check-purge";

const TENANT = "a1397100-0000-4000-8000-00000000000a";

const noArchive = {
  kind: "local_offline",
  write: async () => {
    throw new Error("nothing is archivable here");
  }
} as unknown as ArchivePort;

const ago = (days: number): string => `now() - interval '${days} days'`;
const text = (value: string): string => `'${value}'`;
const uuid = "gen_random_uuid()";
let sequence = 0;
const unique = (prefix: string): string => `${prefix}-${++sequence}`;

async function seed(
  table: string,
  values: Record<string, string>
): Promise<string> {
  return getAdminSql().begin(async (tx) => {
    await tx.unsafe("SET LOCAL session_replication_role = replica");

    const columns = Object.keys(values);
    const rows = (await tx.unsafe(
      `INSERT INTO ${table} (${columns.join(", ")})
       VALUES (${columns.map((c) => values[c]).join(", ")})
       RETURNING id`
    )) as { id: string }[];

    return rows[0]!.id;
  });
}

/** `removed` is the age of `deleted_at`; null is a live row. */
function redirect(removed: number | null) {
  return seed("awcms_blog_redirects", {
    tenant_id: text(TENANT),
    from_path: text(unique("/from")),
    to_path: text("/to"),
    created_at: ago(900),
    deleted_at: removed === null ? "NULL" : ago(removed)
  });
}

function menu(removed: number) {
  return seed("awcms_blog_menus", {
    tenant_id: text(TENANT),
    key: text(unique("menu")),
    name: text("Menu"),
    deleted_at: ago(removed)
  });
}

function menuItem(menuId: string) {
  return seed("awcms_blog_menu_items", {
    tenant_id: text(TENANT),
    menu_id: text(menuId),
    label: text("Item"),
    link_type: text("url")
  });
}

async function revisions(
  resourceType: "post" | "page",
  count: number
): Promise<string[]> {
  const resourceId = crypto.randomUUID();
  const ids: string[] = [];

  for (let number = 1; number <= count; number++) {
    ids.push(
      await seed("awcms_blog_revisions", {
        tenant_id: text(TENANT),
        resource_type: text(resourceType),
        resource_id: text(resourceId),
        revision_number: String(number),
        title: text("Title"),
        content_json: "'{}'::jsonb",
        content_text: text("Text"),
        status: text("draft"),
        created_by_tenant_user_id: uuid,
        created_at: ago(30)
      })
    );
  }

  return ids;
}

function provider(removed: number | null, secret: string) {
  return seed("awcms_auth_providers", {
    tenant_id: text(TENANT),
    provider_key: text(unique("sso")),
    display_name: text("SSO"),
    issuer_url: text("https://issuer.example.test"),
    client_id: text("client"),
    client_secret_ciphertext: secret,
    deleted_at: removed === null ? "NULL" : ago(removed)
  });
}

function healthCheck(days: number) {
  return seed("awcms_module_health_checks", {
    module_key: text("tenant_admin"),
    status: text("healthy"),
    checked_at: ago(days)
  });
}

function statusTransition(days: number) {
  return seed("awcms_tenant_status_transitions", {
    tenant_id: text(TENANT),
    from_status: text("active"),
    to_status: text("suspended"),
    created_at: ago(days)
  });
}

async function present(table: string, ids: string[]): Promise<string[]> {
  const rows = (await getAdminSql().unsafe(`SELECT id FROM ${table}`)) as {
    id: string;
  }[];
  const found = new Set(rows.map((row) => row.id));

  return ids.filter((id) => found.has(id));
}

const run = () =>
  runDataLifecycleArchivePurge(
    getWorkerRoleSql(),
    { dryRun: false, correlationId: "content-history-retention" },
    { archivePort: noArchive, tenants: [{ id: TENANT }] as never }
  );

/** An unconditional DELETE by the worker: the floors alone decide. */
async function deleteAsWorker(table: string): Promise<void> {
  await withTenantOrThrow(getWorkerRoleSql(), TENANT, async (tx) => {
    await tx.unsafe(`DELETE FROM ${table}`);
  });
}

const suite = integrationEnabled ? describe : describe.skip;

suite("retention of content and configuration (#1397)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await reassertRuntimeRoleLogins();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
      VALUES (${TENANT}, 'tenant-1397c', 'Tenant 1397 C', 'active')
      ON CONFLICT (id) DO NOTHING
    `;
  });

  function workerTest(name: string, body: () => Promise<void>): void {
    test(name, async () => {
      // Not a skip: a green result without the role would prove nothing.
      if (!workerRoleActivated) {
        throw new Error("awcms_worker is not activated; apply sql/ first.");
      }

      await body();
    });
  }

  workerTest(
    "removed rows go after 180 days; live, young and referenced ones stay",
    async () => {
      const old = await redirect(181);
      const young = await redirect(179);
      const live = await redirect(null);
      const emptyMenu = await menu(181);
      const usedMenu = await menu(181);
      await menuItem(usedMenu);
      const removedProvider = await provider(181, "NULL");
      const liveProvider = await provider(null, text("ciphertext"));
      const history = await statusTransition(5000);

      expect((await run()).descriptorFailures).toEqual([]);

      expect(await present("awcms_blog_redirects", [old, young, live])).toEqual(
        [young, live]
      );
      expect(await present("awcms_blog_menus", [emptyMenu, usedMenu])).toEqual([
        usedMenu
      ]);
      expect(
        await present("awcms_auth_providers", [removedProvider, liveProvider])
      ).toEqual([liveProvider]);
      expect(
        await present("awcms_tenant_status_transitions", [history])
      ).toEqual([history]);
    }
  );

  workerTest(
    "a post keeps its 50 newest revisions, a page keeps all",
    async () => {
      const post = await revisions("post", 52);
      const page = await revisions("page", 52);

      expect((await run()).descriptorFailures).toEqual([]);

      expect(await present("awcms_blog_revisions", post)).toEqual(
        post.slice(2)
      );
      expect(await present("awcms_blog_revisions", page)).toEqual(page);
    }
  );

  workerTest("a legal hold wins over the age", async () => {
    const held = await redirect(400);
    await seed("awcms_data_lifecycle_legal_holds", {
      tenant_id: text(TENANT),
      descriptor_key: text("blog_content.blog_redirects"),
      scope_description: text("test"),
      reason: text("test"),
      authority_reference: text("test"),
      requested_by: uuid
    });

    expect((await run()).descriptorFailures).toEqual([]);
    expect(await present("awcms_blog_redirects", [held])).toEqual([held]);
  });

  workerTest(
    "the floor keeps a live or young row from the worker",
    async () => {
      const old = await redirect(181);
      const young = await redirect(179);
      const live = await redirect(null);

      await deleteAsWorker("awcms_blog_redirects");

      expect(await present("awcms_blog_redirects", [old, young, live])).toEqual(
        [young, live]
      );
    }
  );

  workerTest("the worker cannot delete a kept revision", async () => {
    const page = await revisions("page", 1);

    await expect(deleteAsWorker("awcms_blog_revisions")).rejects.toThrow(
      /are kept/
    );
    expect(await present("awcms_blog_revisions", page)).toEqual(page);
  });

  workerTest("the worker cannot delete a history kept forever", async () => {
    await statusTransition(5000);

    await expect(
      deleteAsWorker("awcms_tenant_status_transitions")
    ).rejects.toThrow(/permission denied/);
  });

  workerTest("the worker cannot read an SSO secret", async () => {
    await expect(
      withTenantOrThrow(getWorkerRoleSql(), TENANT, async (tx) => {
        await tx`SELECT client_secret_ciphertext FROM awcms_auth_providers`;
      })
    ).rejects.toThrow(/permission denied/);
  });

  test("removing an SSO provider clears its secret at once", async () => {
    const id = await provider(null, text("ciphertext"));

    await withTenantOrThrow(getAdminSql(), TENANT, (tx) =>
      softDeleteAuthProvider(tx, TENANT, crypto.randomUUID(), id, "test")
    );

    const rows = (await getAdminSql()`
      SELECT client_secret_ciphertext AS secret, deleted_at
      FROM awcms_auth_providers WHERE id = ${id}
    `) as { secret: string | null; deleted_at: Date | null }[];

    expect(rows[0]!.secret).toBeNull();
    expect(rows[0]!.deleted_at).not.toBeNull();
  });

  test("a removed provider cannot keep a stored secret", async () => {
    await expect(provider(1, text("ciphertext"))).rejects.toThrow(
      /secret_source_check/
    );
  });

  workerTest("health checks go after 90 days, younger ones stay", async () => {
    const old = await healthCheck(91);
    const young = await healthCheck(89);
    const worker = getWorkerRoleSql();

    expect(await countExpiredHealthChecks(worker)).toBe(1);
    expect(await purgeExpiredHealthChecks(worker)).toBe(1);
    expect(await present("awcms_module_health_checks", [old, young])).toEqual([
      young
    ]);
  });

  test("the floors are the reviewed ones", async () => {
    for (const pin of SOFT_DELETE_RETENTION_FLOOR_POLICIES) {
      expect(await pinPolicyExpression(getAdminSql(), pin)).toBeNull();
    }
    expect(
      await pinTriggerFunction(
        getAdminSql(),
        BLOG_REVISIONS_PURGE_FLOOR_TRIGGER
      )
    ).toBeNull();
  });
});
