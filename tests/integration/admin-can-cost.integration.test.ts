/**
 * Issue #1965 (A-PERF-04): an admin render must not pay one decision-log row
 * and one module-availability query per `can()` probe.
 *
 * Proven here, against a real database, in this order:
 * 1. N `canShow()` probes on one screen render write ZERO decision-log rows for
 *    the allows (only the entry decision logs) and at most ONE
 *    module-availability query per (tenant, module).
 * 2. A DENIED probe is still recorded: the quiet option never hides a deny.
 * 3. Authorization outcomes are identical to the unmemoised, logging path.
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
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { OWNER_GRANT_EXCLUDED_PERMISSION_KEYS } from "../../src/modules/_shared/owner-grant-exclusions";
import { loadAdminScreen } from "../../src/lib/auth/admin-screen";
import type { SsrContext } from "../../src/lib/auth/ssr-session";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { authorizeInTransaction } from "../../src/modules/identity-access/application/access-guard";
import { createAuthorizationReadCache } from "../../src/modules/identity-access/application/authorization-read-cache";
import type { AccessRequest } from "../../src/modules/identity-access/domain/access-control";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";

const TENANT = "c1965c19-65c1-4965-8c19-65c1965c1965";

const ENTRY: AccessRequest = {
  moduleKey: "blog_content",
  activityCode: "posts",
  action: "read"
};

const PROBES: readonly AccessRequest[] = [
  { moduleKey: "blog_content", activityCode: "posts", action: "update" },
  { moduleKey: "blog_content", activityCode: "posts", action: "create" },
  { moduleKey: "blog_content", activityCode: "posts", action: "publish" },
  { moduleKey: "blog_content", activityCode: "posts", action: "archive" },
  { moduleKey: "blog_content", activityCode: "posts", action: "restore" }
];

let ownerToken = "";
let readerToken = "";

async function seed(): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${TENANT}, 'c1965', 'C1965', 'active')
  `;

  const roles = (await admin`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name, is_system)
    VALUES (${TENANT}, 'owner', 'Owner', true),
           (${TENANT}, 'reader', 'Reader', false)
    RETURNING id, role_code
  `) as { id: string; role_code: string }[];
  const ownerRole = roles.find((row) => row.role_code === "owner")!.id;
  const readerRole = roles.find((row) => row.role_code === "reader")!.id;

  await admin`
    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    SELECT ${TENANT}, ${ownerRole}, id FROM awcms_permissions
    WHERE (module_key || '.' || activity_code || '.' || action) NOT IN (
      SELECT jsonb_array_elements_text(${[...OWNER_GRANT_EXCLUDED_PERMISSION_KEYS]}::jsonb)
    )
  `;
  // The reader may read posts only, so every write probe is a real DENY.
  await admin`
    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    SELECT ${TENANT}, ${readerRole}, id FROM awcms_permissions
    WHERE module_key = 'blog_content' AND activity_code = 'posts'
      AND action = 'read'
  `;

  const makeMember = async (label: string, roleId: string): Promise<string> => {
    const profile = (await admin`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${TENANT}, 'person', ${label}) RETURNING id
    `) as { id: string }[];
    const identity = (await admin`
      INSERT INTO awcms_identities
        (tenant_id, profile_id, login_identifier, password_hash)
      VALUES (${TENANT}, ${profile[0]!.id}, ${`${label}@example.test`}, 'x')
      RETURNING id
    `) as { id: string }[];
    const tenantUser = (await admin`
      INSERT INTO awcms_tenant_users (tenant_id, identity_id)
      VALUES (${TENANT}, ${identity[0]!.id}) RETURNING id
    `) as { id: string }[];
    await admin`
      INSERT INTO awcms_access_policies
        (tenant_id, tenant_user_id, role_id, scope_type, scope_id,
         granted_by_tenant_user_id)
      VALUES (${TENANT}, ${tenantUser[0]!.id}, ${roleId}, 'tenant', ${TENANT},
              ${tenantUser[0]!.id})
    `;
    const token = generateSessionToken();
    await admin`
      INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
      VALUES (${TENANT}, ${identity[0]!.id}, ${hashSessionToken(token)},
              now() + interval '1 hour')
    `;

    return token;
  };

  ownerToken = await makeMember("owner", ownerRole);
  readerToken = await makeMember("reader", readerRole);
}

async function decisionRows(): Promise<{ allowed: boolean; action: string }[]> {
  return (await getAdminSql()`
    SELECT (decision = 'allow') AS allowed, action FROM awcms_abac_decision_logs
    WHERE tenant_id = ${TENANT} ORDER BY created_at
  `) as { allowed: boolean; action: string }[];
}

/** Renders one screen; `can` is the real probe handed out by loadAdminScreen. */
async function render(
  token: string,
  probes: readonly AccessRequest[],
  quiet = true
) {
  const outcome = await loadAdminScreen({
    ssr: { tenantId: TENANT, tokenHash: hashSessionToken(token) } as SsrContext,
    workClass: "interactive",
    authorize: ENTRY,
    load: async ({ can, canShow }) => {
      const answers: boolean[] = [];
      for (const probe of probes)
        answers.push(await (quiet ? canShow(probe) : can(probe)));

      return answers;
    },
    onError: (error) => {
      throw error;
    },
    sql: getRuntimeSql()
  });

  if (outcome.state !== "allowed") throw new Error(`state ${outcome.state}`);

  return outcome.data;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("admin can() cost (Issue #1965)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });
  afterAll(async () => {
    await teardownIntegrationDatabase();
  });
  beforeEach(async () => {
    await resetDatabase();
    await seed();
  });

  test("allowed probes write no decision-log row; the entry decision still does", async () => {
    const answers = await render(ownerToken, PROBES);

    expect(answers.every(Boolean)).toBe(true);

    const rows = await decisionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ allowed: true, action: "read" });
  });

  test("the logging can() still records every allow", async () => {
    const answers = await render(ownerToken, PROBES, false);

    expect(answers.every(Boolean)).toBe(true);
    expect(await decisionRows()).toHaveLength(PROBES.length + 1);
  });

  test("denied probes are still recorded, and answer false", async () => {
    const answers = await render(readerToken, PROBES);

    expect(answers.some(Boolean)).toBe(false);

    const rows = await decisionRows();
    // entry allow + one deny per probe
    expect(rows.filter((row) => row.allowed)).toHaveLength(1);
    expect(rows.filter((row) => !row.allowed)).toHaveLength(PROBES.length);
  });

  test("before/after: the plain path costs N+1 of each, the screen path costs one of each", async () => {
    const measure = async (optimised: boolean) => {
      let moduleReads = 0;

      await withTenantOrThrow(
        getRuntimeSql(),
        TENANT,
        async (tx) => {
          const counting = new Proxy(tx, {
            apply(target, thisArg, args) {
              const text = Array.isArray(args[0]) ? args[0].join("?") : "";
              if (text.includes("awcms_tenant_modules")) moduleReads += 1;

              return Reflect.apply(
                target as unknown as (...a: unknown[]) => unknown,
                thisArg,
                args
              );
            },
            get(target, prop, receiver) {
              return Reflect.get(target as object, prop, receiver);
            }
          }) as unknown as Bun.TransactionSQL;

          const readCache = optimised
            ? createAuthorizationReadCache()
            : undefined;
          const now = new Date();

          // The entry decision never passes the quiet flag, only the probes do.
          for (const [index, guard] of [ENTRY, ...PROBES].entries()) {
            await authorizeInTransaction(
              counting,
              TENANT,
              hashSessionToken(ownerToken),
              now,
              guard,
              optimised
                ? { readCache, ...(index > 0 ? { recordDecision: false } : {}) }
                : undefined
            );
          }
        },
        { workClass: "interactive" }
      );

      const rows = await decisionRows();
      await getAdminSql()`DELETE FROM awcms_abac_decision_logs WHERE tenant_id = ${TENANT}`;

      return { moduleReads, rows: rows.length };
    };

    const before = await measure(false);
    const after = await measure(true);

    expect(before).toEqual({
      moduleReads: PROBES.length + 1,
      rows: PROBES.length + 1
    });
    expect(after).toEqual({ moduleReads: 1, rows: 1 });
  });

  test("memoised and quiet outcomes equal the plain path decision by decision", async () => {
    for (const token of [ownerToken, readerToken]) {
      const plain = await withTenantOrThrow(
        getRuntimeSql(),
        TENANT,
        async (tx) => {
          const out: boolean[] = [];
          for (const guard of PROBES) {
            out.push(
              (
                await authorizeInTransaction(
                  tx,
                  TENANT,
                  hashSessionToken(token),
                  new Date(),
                  guard
                )
              ).allowed
            );
          }

          return out;
        },
        { workClass: "interactive" }
      );

      expect(await render(token, PROBES)).toEqual(plain);
    }
  });
});
