/**
 * ADR-0193 migration step 4, wave 7 (the blog configuration and taxonomy
 * routes), driven through the REAL route handlers against a real PostgreSQL
 * (WORLD-2 of the harness).
 *
 * What this pins:
 *
 * - Machine callers (ADR-0092, issue #2184): every migrated write refuses them,
 *   with a deny row and nothing written.
 * - The order of answers: a refused body or query now comes after the
 *   permission answer.
 * - The limiter: writes are charged in enforce mode, a denied request and a
 *   read never charge, and report mode refuses nothing.
 * - An allowed caller gets the same success shapes and audit rows.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test
} from "bun:test";
import { randomBytes } from "node:crypto";

import {
  createCookieJar,
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import {
  generateMachineCredentialToken,
  hashMachineCredentialToken
} from "../../src/lib/auth/machine-credential-token";
import { toPostgresTextArray } from "../../src/modules/identity-access/application/machine-credential-directory";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { resetRateLimitForTests } from "../../src/lib/security/rate-limit";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { DELETE as deleteAd } from "../../src/pages/api/v1/blog/ads/[id]";
import { GET as listAds } from "../../src/pages/api/v1/blog/ads/index";
import { PATCH as patchTagLinks } from "../../src/pages/api/v1/blog/internal-tag-links/settings";
import {
  DELETE as deleteMenu,
  PATCH as patchMenu
} from "../../src/pages/api/v1/blog/menus/[id]";
import {
  GET as listMenus,
  POST as postMenu
} from "../../src/pages/api/v1/blog/menus/index";
import { PATCH as patchSettings } from "../../src/pages/api/v1/blog/settings/index";
import {
  DELETE as deleteTemplate,
  PATCH as patchTemplate
} from "../../src/pages/api/v1/blog/templates/[id]";
import { POST as postTemplate } from "../../src/pages/api/v1/blog/templates/index";
import {
  DELETE as deleteTerm,
  PATCH as patchTerm
} from "../../src/pages/api/v1/blog/terms/[id]";
import {
  GET as listTerms,
  POST as postTerm
} from "../../src/pages/api/v1/blog/terms/index";
import { PATCH as patchTheme } from "../../src/pages/api/v1/blog/theme/index";
import {
  DELETE as deleteWidget,
  PATCH as patchWidget
} from "../../src/pages/api/v1/blog/widgets/[id]";
import {
  GET as listWidgets,
  POST as postWidget
} from "../../src/pages/api/v1/blog/widgets/index";
// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";

const SENTINEL = "machine_credential_write_forbidden";
const ID = "00000000-0000-4000-8000-0000000000ee";

let tenantId = "";
let ownerToken = "";
let ownerUserId = "";
let noRoleToken = "";
let writerToken = "";
let writerCredentialId = "";

const suite = integrationEnabled ? describe : describe.skip;
let ready = false;
const admin = () => getHandlerAdminSql();

type Failure = { error?: { code: string; message?: string } };

function call(
  handler: Parameters<typeof invoke>[0],
  method: string,
  path: string,
  token: string,
  body?: unknown,
  key?: string,
  id?: string
) {
  return invoke<Failure & { data?: Record<string, unknown> }>(handler, {
    method,
    path: path.replace("[id]", id ?? ""),
    ...(id ? { params: { id } } : {}),
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId,
      authorization: `Bearer ${token}`,
      ...(key ? { "idempotency-key": key } : {})
    },
    body,
    routePattern: path,
    locals: { correlationId: crypto.randomUUID() }
  });
}

const ENV_NAMES = [
  "ROUTE_RATE_LIMIT_MODE",
  "ROUTE_WRITE_RATE_LIMIT_MAX",
  "ROUTE_SENSITIVE_WRITE_RATE_LIMIT_MAX"
] as const;
const savedEnv = Object.fromEntries(
  ENV_NAMES.map((name) => [name, process.env[name]])
);

function restoreEnv(): void {
  for (const name of ENV_NAMES) {
    const value = savedEnv[name];

    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

const count = async (sqlText: string): Promise<number> =>
  (
    (await admin().unsafe(sqlText)) as {
      n: number;
    }[]
  )[0]!.n;

async function seedCredential(
  name: string,
  keys: readonly string[],
  writeActions: readonly string[],
  cidrs: readonly string[]
): Promise<{ token: string; id: string }> {
  const token = generateMachineCredentialToken(tenantId);
  const rows = (await admin()`
    INSERT INTO awcms_machine_credentials
      (tenant_id, tenant_user_id, name, token_hash, allowed_permission_keys,
       allowed_write_actions, allowed_ip_cidrs, expires_at,
       created_by_tenant_user_id)
    VALUES (
      ${tenantId}, ${ownerUserId}, ${name},
      ${hashMachineCredentialToken(token)},
      ${toPostgresTextArray(keys)}::text[],
      ${toPostgresTextArray(writeActions)}::text[],
      ${toPostgresTextArray(cidrs)}::text[],
      now() + interval '7 days', ${ownerUserId}
    ) RETURNING id
  `) as { id: string }[];

  return { token, id: rows[0]!.id };
}

const blog = "/api/v1/blog";

/** [handler, method, path, activity] of every migrated write. */
const WRITES: ReadonlyArray<
  readonly [Parameters<typeof invoke>[0], string, string, string]
> = [
  [deleteAd, "DELETE", `${blog}/ads/[id]`, "ads"],
  [
    patchTagLinks,
    "PATCH",
    `${blog}/internal-tag-links/settings`,
    "internal_links"
  ],
  [postMenu, "POST", `${blog}/menus`, "menus"],
  [patchMenu, "PATCH", `${blog}/menus/[id]`, "menus"],
  [deleteMenu, "DELETE", `${blog}/menus/[id]`, "menus"],
  [patchSettings, "PATCH", `${blog}/settings`, "settings"],
  [postTemplate, "POST", `${blog}/templates`, "templates"],
  [patchTemplate, "PATCH", `${blog}/templates/[id]`, "templates"],
  [deleteTemplate, "DELETE", `${blog}/templates/[id]`, "templates"],
  [postTerm, "POST", `${blog}/terms`, "taxonomies"],
  [patchTerm, "PATCH", `${blog}/terms/[id]`, "taxonomies"],
  [deleteTerm, "DELETE", `${blog}/terms/[id]`, "taxonomies"],
  [patchTheme, "PATCH", `${blog}/theme`, "theme"],
  [postWidget, "POST", `${blog}/widgets`, "widgets"],
  [patchWidget, "PATCH", `${blog}/widgets/[id]`, "widgets"],
  [deleteWidget, "DELETE", `${blog}/widgets/[id]`, "widgets"]
];

const idFor = (path: string) => (path.includes("[id]") ? ID : undefined);

suite("the blog configuration routes on the route factory (wave 7)", () => {
  beforeAll(async () => {
    ready = await ensureHandlerDatabaseReady();
    if (!ready) return;

    await resetHandlerDatabase();

    const loginIdentifier = "w7-owner@example.com";
    const setup = await invoke<{ data: { tenantId: string } }>(
      setupInitialize,
      {
        method: "POST",
        path: "/api/v1/setup/initialize",
        headers: { "content-type": "application/json" },
        body: {
          tenantName: "W7 Co",
          tenantCode: "w7-co",
          officeCode: "hq",
          officeName: "HQ",
          ownerLoginIdentifier: loginIdentifier,
          ownerPassword: OWNER_PASSWORD,
          ownerDisplayName: "Owner"
        }
      }
    );

    tenantId = setup.body.data.tenantId;

    const login = await invoke<{ data: { token: string } }>(authLogin, {
      method: "POST",
      path: "/api/v1/auth/login",
      headers: {
        "content-type": "application/json",
        "x-awcms-tenant-id": tenantId
      },
      body: { loginIdentifier, password: OWNER_PASSWORD },
      cookies: createCookieJar()
    });

    ownerToken = login.body.data.token;

    const sql = admin();
    const owner = (await sql`
      SELECT tu.id FROM awcms_tenant_users tu
      JOIN awcms_identities i ON i.id = tu.identity_id AND i.tenant_id = tu.tenant_id
      WHERE tu.tenant_id = ${tenantId} AND i.login_identifier = ${loginIdentifier}
    `) as { id: string }[];

    ownerUserId = owner[0]!.id;

    // A person with a live session and NO role: every guarded route denies.
    const profile = (await sql`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${tenantId}, 'person', 'No role') RETURNING id
    `) as { id: string }[];
    const identity = (await sql`
      INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
      VALUES (${tenantId}, ${profile[0]!.id}, 'w7-norole@example.com', 'x') RETURNING id
    `) as { id: string }[];

    await sql`
      INSERT INTO awcms_tenant_users (tenant_id, identity_id)
      VALUES (${tenantId}, ${identity[0]!.id})
    `;

    noRoleToken = generateSessionToken();

    await sql`
      INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
      VALUES (${tenantId}, ${identity[0]!.id}, ${hashSessionToken(noRoleToken)}, now() + interval '8 hours')
    `;

    const writer = await seedCredential(
      "wave7 writer",
      [...new Set(WRITES.map(([, , , a]) => `blog_content.${a}.configure`))],
      ["create", "update"],
      ["127.0.0.0/8", "::1/128"]
    );

    writerToken = writer.token;
    writerCredentialId = writer.id;
  });

  afterEach(() => {
    restoreEnv();
    resetRateLimitForTests();
  });

  afterAll(async () => {
    restoreEnv();
    await teardownHandlerDatabase();
  });

  test("a write-class machine caller is refused on every migrated write, with a deny row and no audit row", async () => {
    if (!ready) return;

    process.env.ROUTE_RATE_LIMIT_MODE = "report";

    const audits = () =>
      count(
        `SELECT count(*)::int AS n FROM awcms_audit_events WHERE tenant_id = '${tenantId}'`
      );
    const before = await audits();

    for (const [handler, method, path, activity] of WRITES) {
      const refused = await call(
        handler,
        method,
        path,
        writerToken,
        {},
        undefined,
        idFor(path)
      );

      expect(`${method} ${path}: ${refused.status}`).toBe(
        `${method} ${path}: 403`
      );
      expect(refused.body.error?.code).toBe("ACCESS_DENIED");

      const rows = (await admin()`
          SELECT decision, matched_policy
          FROM awcms_abac_decision_logs
          WHERE tenant_id = ${tenantId}
            AND machine_credential_id = ${writerCredentialId}
            AND module_key = 'blog_content'
            AND activity_code = ${activity}
        `) as { decision: string; matched_policy: string }[];

      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.decision === "deny")).toBe(true);
      expect(rows.every((row) => row.matched_policy === SENTINEL)).toBe(true);
    }

    expect(await audits()).toBe(before);
  });

  test("a caller without permission is refused 403 before a body or query refusal", async () => {
    if (!ready) return;

    process.env.ROUTE_RATE_LIMIT_MODE = "report";

    for (const [handler, method, path] of [
      ...WRITES,
      [listAds, "GET", `${blog}/ads`],
      [listMenus, "GET", `${blog}/menus`],
      [listTerms, "GET", `${blog}/terms?limit=nonsense`],
      [listWidgets, "GET", `${blog}/widgets?position=nonsense`]
    ] as const) {
      const denied = await call(
        handler,
        method,
        path,
        noRoleToken,
        method === "GET" ? undefined : {},
        undefined,
        idFor(path)
      );

      expect(`${method} ${path}: ${denied.status}`).toBe(
        `${method} ${path}: 403`
      );
    }
  });

  test("enforce: a write is charged, a denied request never charges, and a read is not charged", async () => {
    if (!ready) return;

    process.env.ROUTE_RATE_LIMIT_MODE = "enforce";
    process.env.ROUTE_WRITE_RATE_LIMIT_MAX = "2";

    const run = (token: string) =>
      call(postTerm, "POST", `${blog}/terms`, token, {});

    for (let i = 0; i < 4; i += 1) {
      expect((await run(noRoleToken)).status).toBe(403);
    }

    expect((await run(ownerToken)).status).toBe(400);
    expect((await run(ownerToken)).status).toBe(400);

    const refused = await run(ownerToken);

    expect(refused.status).toBe(429);
    expect(refused.body.error?.code).toBe("RATE_LIMITED");
    expect(Number(refused.response.headers.get("retry-after"))).toBeGreaterThan(
      0
    );
    expect(
      (await call(listTerms, "GET", `${blog}/terms`, ownerToken)).status
    ).toBe(200);

    process.env.ROUTE_RATE_LIMIT_MODE = "report";
    expect((await run(ownerToken)).status).toBe(400);
  });

  test("an allowed caller manages the blog configuration through the factory, with the same audit rows", async () => {
    if (!ready) return;

    process.env.ROUTE_RATE_LIMIT_MODE = "report";

    // One permitted request: 200, and exactly one new audit row.
    const write = async (
      action: string,
      handler: Parameters<typeof invoke>[0],
      method: string,
      path: string,
      body: unknown,
      id?: string
    ) => {
      const audits = () =>
        count(
          `SELECT count(*)::int AS n FROM awcms_audit_events WHERE tenant_id = '${tenantId}' AND action = '${action}'`
        );
      const before = await audits();
      const answer = await call(
        handler,
        method,
        `${blog}/${path}`,
        ownerToken,
        body,
        undefined,
        id
      );

      expect(`${method} ${path}: ${answer.status}`).toBe(
        `${method} ${path}: 200`
      );
      expect(await audits()).toBe(before + 1);

      return answer.body.data!;
    };
    const reason = { reason: "not needed" };

    const menu = await write("blog.menu.created", postMenu, "POST", "menus", {
      key: "w7-menu",
      name: "Menu"
    });

    expect(menu.items).toEqual([]);
    expect(menu.itemsTruncated).toBe(false);

    const menuId = String(menu.id);

    expect(
      (
        await write(
          "blog.menu.updated",
          patchMenu,
          "PATCH",
          "menus/[id]",
          { name: "Renamed" },
          menuId
        )
      ).name
    ).toBe("Renamed");
    expect(
      await write(
        "blog.menu.deleted",
        deleteMenu,
        "DELETE",
        "menus/[id]",
        reason,
        menuId
      )
    ).toEqual({ id: menuId, deleted: true });

    const term = await write("blog.term.created", postTerm, "POST", "terms", {
      taxonomyType: "category",
      name: "News",
      slug: "w7-news"
    });
    const termId = String(term.id);

    await write(
      "blog.term.updated",
      patchTerm,
      "PATCH",
      "terms/[id]",
      { name: "Renamed" },
      termId
    );
    expect(
      await write(
        "blog.term.deleted",
        deleteTerm,
        "DELETE",
        "terms/[id]",
        reason,
        termId
      )
    ).toEqual({ id: termId, deleted: true });

    for (const [resource, post, patch, remove, input, change] of [
      [
        "template",
        postTemplate,
        patchTemplate,
        deleteTemplate,
        {
          key: "w7-template",
          name: "Template",
          layoutJson: { columns: 1, sidebarPosition: "none" }
        },
        { name: "Renamed" }
      ],
      [
        "widget",
        postWidget,
        patchWidget,
        deleteWidget,
        { position: "sidebar", title: "Widget" },
        { title: "Renamed" }
      ]
    ] as const) {
      const created = await write(
        `blog.${resource}.created`,
        post,
        "POST",
        `${resource}s`,
        input
      );
      const id = String(created.id);

      await write(
        `blog.${resource}.updated`,
        patch,
        "PATCH",
        `${resource}s/[id]`,
        change,
        id
      );
      expect(
        await write(
          `blog.${resource}.deleted`,
          remove,
          "DELETE",
          `${resource}s/[id]`,
          reason,
          id
        )
      ).toEqual({ id, deleted: true });
    }

    // The ads write path is retired, so there is no row to delete through the
    // API: the allowed caller reaches the handler and gets its 404.
    expect(
      (
        await call(
          deleteAd,
          "DELETE",
          `${blog}/ads/[id]`,
          ownerToken,
          reason,
          undefined,
          ID
        )
      ).status
    ).toBe(404);

    await write("blog.theme.updated", patchTheme, "PATCH", "theme", {
      mode: "dark"
    });
    await write("blog.settings.updated", patchSettings, "PATCH", "settings", {
      rssEnabled: false
    });
    await write(
      "blog.internal_tag_linking.settings_updated",
      patchTagLinks,
      "PATCH",
      "internal-tag-links/settings",
      { enabled: false }
    );
  });
});
