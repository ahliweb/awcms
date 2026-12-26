/**
 * ADR-0193 migration step 4, second wave, driven through the REAL route
 * handlers against a real PostgreSQL (WORLD-2 of the harness).
 *
 * The lesson of wave 1 (audit M-1): a hand-rolled handler that gave
 * `authorizeInTransaction` no client address had every write-class machine
 * credential refused by accident, and the route factories pass the client
 * address, so the same credential inside its CIDR would be ADMITTED after the
 * move. Here a write-class credential inside its CIDR (the harness requests
 * come from 127.0.0.1) is refused with 403 ACCESS_DENIED on every migrated
 * route whose guard action is `create` or `update` (the ADR-0092 ceiling), and
 * nothing is written. A session caller still succeeds (the positive control),
 * so the refusal is not a side effect of a broken route.
 *
 * Also proves, in enforce mode, that a migrated route is charged its class
 * budget, that a request the guard denies never charges, and that input
 * validation still answers after the permission check.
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
import { POST as createTemplate } from "../../src/pages/api/v1/email/templates/index";
import { PATCH as patchTemplate } from "../../src/pages/api/v1/email/templates/[id]";
import { POST as previewAnnouncement } from "../../src/pages/api/v1/email/announcements/preview";
import { POST as createSuppression } from "../../src/pages/api/v1/email/suppressions/index";
import { PATCH as patchAnalyticsSettings } from "../../src/pages/api/v1/analytics/settings";
import { PATCH as patchTenantSettings } from "../../src/pages/api/v1/settings/index";
import { PATCH as patchModuleSettings } from "../../src/pages/api/v1/tenant/modules/[moduleKey]/settings";
import { POST as cancelMessage } from "../../src/pages/api/v1/email/messages/[id]/cancel";
import { POST as sendAnnouncement } from "../../src/pages/api/v1/email/announcements/index";
import { PUT as putSearchSettings } from "../../src/pages/api/v1/site-search/settings";
import { POST as dryRun } from "../../src/pages/api/v1/data-lifecycle/dry-run";
import { POST as releaseHold } from "../../src/pages/api/v1/data-lifecycle/legal-holds/[id]/release";
import { POST as purgeAnalytics } from "../../src/pages/api/v1/analytics/retention/purge";

// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";

let tenantId = "";
let ownerToken = "";
let noRoleToken = "";
let machineToken = "";

const suite = integrationEnabled ? describe : describe.skip;
let ready = false;
const admin = () => getHandlerAdminSql();

type Failure = { error?: { code: string; message?: string } };

function call(
  handler: Parameters<typeof invoke>[0],
  method: string,
  routePattern: string,
  token: string,
  body: unknown,
  params?: Record<string, string>,
  key?: string
) {
  return invoke<Failure>(handler, {
    method,
    path: routePattern.replace(/\[(\w+)\]/g, (_m, name: string) =>
      encodeURIComponent(params?.[name] ?? name)
    ),
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId,
      authorization: `Bearer ${token}`,
      ...(key ? { "idempotency-key": key } : {})
    },
    body,
    params,
    routePattern,
    locals: { correlationId: crypto.randomUUID() }
  });
}

const ENV_NAMES = [
  "ROUTE_RATE_LIMIT_MODE",
  "ROUTE_WRITE_RATE_LIMIT_MAX",
  "ROUTE_SENSITIVE_WRITE_RATE_LIMIT_MAX",
  "ROUTE_COSTLY_WRITE_RATE_LIMIT_MAX"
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

suite(
  "hand-rolled write routes reach the limiter (ADR-0193 step 4, wave 2)",
  () => {
    beforeAll(async () => {
      ready = await ensureHandlerDatabaseReady();
      if (!ready) return;

      await resetHandlerDatabase();

      const loginIdentifier = "w2-owner@example.com";
      const setup = await invoke<{ data: { tenantId: string } }>(
        setupInitialize,
        {
          method: "POST",
          path: "/api/v1/setup/initialize",
          headers: { "content-type": "application/json" },
          body: {
            tenantName: "W2 Co",
            tenantCode: "w2-co",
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

      // A person with a live session and NO role: every guarded route denies.
      const sql = admin();
      const profile = (await sql`
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        VALUES (${tenantId}, 'person', 'No role') RETURNING id
      `) as { id: string }[];
      const identity = (await sql`
        INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
        VALUES (${tenantId}, ${profile[0]!.id}, 'w2-norole@example.com', 'x') RETURNING id
      `) as { id: string }[];

      await sql`INSERT INTO awcms_tenant_users (tenant_id, identity_id) VALUES (${tenantId}, ${identity[0]!.id})`;

      noRoleToken = generateSessionToken();

      await sql`
        INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
        VALUES (${tenantId}, ${identity[0]!.id}, ${hashSessionToken(noRoleToken)}, now() + interval '8 hours')
      `;

      // Neither permission is granted to the owner role by default (a legal
      // hold release is maker-checker; the purge is an operator action), so
      // the budget test grants them to the owner role explicitly.
      for (const key of [
        "data_lifecycle.legal_hold.release",
        "visitor_analytics.retention.purge"
      ]) {
        const [moduleKey, activityCode, action] = key.split(".");

        await sql`
          INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
          SELECT ${tenantId}, r.id, p.id
          FROM awcms_roles r, awcms_permissions p
          WHERE r.tenant_id = ${tenantId} AND r.role_code = 'owner'
            AND p.module_key = ${moduleKey!} AND p.activity_code = ${activityCode!}
            AND p.action = ${action!}
          ON CONFLICT DO NOTHING
        `;
      }

      // A write-class machine credential inside its CIDR, holding every
      // create/update permission a refused route needs.
      const ownerUser = (await sql`
        SELECT tu.id FROM awcms_tenant_users tu
        JOIN awcms_sessions s ON s.identity_id = tu.identity_id AND s.tenant_id = tu.tenant_id
        WHERE s.tenant_id = ${tenantId} AND s.token_hash = ${hashSessionToken(ownerToken)}
      `) as { id: string }[];

      machineToken = generateMachineCredentialToken(tenantId);

      await sql`
        INSERT INTO awcms_machine_credentials
          (tenant_id, tenant_user_id, name, token_hash, allowed_permission_keys,
           allowed_write_actions, allowed_ip_cidrs, expires_at,
           created_by_tenant_user_id)
        VALUES (
          ${tenantId}, ${ownerUser[0]!.id}, 'wave2 writer',
          ${hashMachineCredentialToken(machineToken)},
          ${toPostgresTextArray([
            "email.template.create",
            "email.template.update",
            "email.notification.create",
            "email.announcement.create",
            "email.suppression.create",
            "visitor_analytics.settings.update",
            "tenant_admin.tenant_settings.update",
            "module_management.settings.update",
            "site_search.settings.update"
          ])}::text[],
          ${toPostgresTextArray(["create", "update"])}::text[],
          ${toPostgresTextArray(["127.0.0.0/8", "::1/128"])}::text[],
          now() + interval '7 days', ${ownerUser[0]!.id}
        )
      `;
    });

    afterEach(() => {
      restoreEnv();
      resetRateLimitForTests();
    });

    afterAll(async () => {
      restoreEnv();
      await teardownHandlerDatabase();
    });

    const templateBody = (name: string) => ({
      templateKey: "system.maintenance",
      name,
      subjectTemplate: { en: "Hello" },
      textBodyTemplate: { en: "Hello there" }
    });

    test("a write-class machine credential inside its CIDR is refused (403 ACCESS_DENIED) on every migrated create/update route (wave 2, plus the wave 1 announcement send and search settings), and nothing is written", async () => {
      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      resetRateLimitForTests();

      const templatesBefore = await count(
        `SELECT count(*)::int AS n FROM awcms_email_templates WHERE tenant_id = '${tenantId}'`
      );
      const suppressionsBefore = await count(
        `SELECT count(*)::int AS n FROM awcms_email_suppression_list WHERE tenant_id = '${tenantId}'`
      );
      const id = "00000000-0000-4000-8000-0000000000bb";

      const refusals = [
        await call(
          createTemplate,
          "POST",
          "/api/v1/email/templates",
          machineToken,
          templateBody("w2-machine")
        ),
        await call(
          patchTemplate,
          "PATCH",
          "/api/v1/email/templates/[id]",
          machineToken,
          { name: "x" },
          { id }
        ),
        await call(
          previewAnnouncement,
          "POST",
          "/api/v1/email/announcements/preview",
          machineToken,
          {
            templateKey: "system.maintenance",
            target: { type: "users", userIds: [id] }
          }
        ),
        await call(
          createSuppression,
          "POST",
          "/api/v1/email/suppressions",
          machineToken,
          { recipient: "victim@example.com", reason: "manual" }
        ),
        await call(
          patchAnalyticsSettings,
          "PATCH",
          "/api/v1/analytics/settings",
          machineToken,
          { sampleRate: 1 }
        ),
        await call(
          patchTenantSettings,
          "PATCH",
          "/api/v1/settings",
          machineToken,
          { tenantName: "Hijacked" }
        ),
        await call(
          patchModuleSettings,
          "PATCH",
          "/api/v1/tenant/modules/[moduleKey]/settings",
          machineToken,
          { sampleRate: 1 },
          { moduleKey: "visitor_analytics" }
        ),
        // Wave 1 routes with a create/update guard (found by the same audit).
        await call(
          sendAnnouncement,
          "POST",
          "/api/v1/email/announcements",
          machineToken,
          {
            templateKey: "system.maintenance",
            target: { type: "users", userIds: [id] }
          },
          undefined,
          "w2-announce-machine"
        ),
        await call(
          putSearchSettings,
          "PUT",
          "/api/v1/site-search/settings",
          machineToken,
          {},
          undefined,
          "w2-search-machine"
        )
      ];

      for (const refused of refusals) {
        expect(refused.status).toBe(403);
        expect(refused.body.error?.code).toBe("ACCESS_DENIED");
      }

      expect(
        await count(
          `SELECT count(*)::int AS n FROM awcms_email_templates WHERE tenant_id = '${tenantId}'`
        )
      ).toBe(templatesBefore);
      expect(
        await count(
          `SELECT count(*)::int AS n FROM awcms_email_suppression_list WHERE tenant_id = '${tenantId}'`
        )
      ).toBe(suppressionsBefore);
      expect(
        await count(
          `SELECT count(*)::int AS n FROM awcms_tenants WHERE id = '${tenantId}' AND tenant_name = 'Hijacked'`
        )
      ).toBe(0);
    });

    test("the actions outside the ADR-0092 write ceiling stay refused for a machine credential (guard, with or without an address)", async () => {
      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      resetRateLimitForTests();

      const id = "00000000-0000-4000-8000-0000000000cc";
      const refusals = [
        await call(
          cancelMessage,
          "POST",
          "/api/v1/email/messages/[id]/cancel",
          machineToken,
          {},
          { id }
        ),
        await call(
          dryRun,
          "POST",
          "/api/v1/data-lifecycle/dry-run",
          machineToken,
          { descriptorKey: "x" }
        ),
        await call(
          releaseHold,
          "POST",
          "/api/v1/data-lifecycle/legal-holds/[id]/release",
          machineToken,
          { releaseReason: "x" },
          { id },
          "w2-hold-1"
        ),
        await call(
          purgeAnalytics,
          "POST",
          "/api/v1/analytics/retention/purge",
          machineToken,
          {},
          undefined,
          "w2-purge-1"
        )
      ];

      for (const refused of refusals) {
        expect(refused.status).toBe(403);
      }
    });

    test("positive control: a session caller still creates, and the migrated route answers its own 400 after the permission check", async () => {
      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      resetRateLimitForTests();

      const created = await call(
        createTemplate,
        "POST",
        "/api/v1/email/templates",
        ownerToken,
        templateBody("w2-session")
      );

      expect(created.status).toBeLessThan(300);

      // Invalid input from an allowed caller is the route's own 400 ...
      const invalid = await call(
        createTemplate,
        "POST",
        "/api/v1/email/templates",
        ownerToken,
        { templateKey: "" }
      );

      expect(invalid.status).toBe(400);
      expect(invalid.body.error?.code).toBe("VALIDATION_ERROR");

      // ... and from a caller with no permission it is the permission answer.
      const denied = await call(
        createTemplate,
        "POST",
        "/api/v1/email/templates",
        noRoleToken,
        { templateKey: "" }
      );

      expect(denied.status).toBe(403);
    });

    test("write: a migrated route has the default write budget, and a denied request never charges", async () => {
      process.env.ROUTE_RATE_LIMIT_MODE = "enforce";
      process.env.ROUTE_WRITE_RATE_LIMIT_MAX = "2";
      resetRateLimitForTests();

      const run = (token: string) =>
        call(createTemplate, "POST", "/api/v1/email/templates", token, {
          templateKey: ""
        });

      // The caller with no permission is refused 403 and spends nothing, even
      // over the budget.
      for (let i = 0; i < 4; i += 1) {
        expect((await run(noRoleToken)).status).toBe(403);
      }

      expect((await run(ownerToken)).status).toBe(400);
      expect((await run(ownerToken)).status).toBe(400);

      const refused = await run(ownerToken);

      expect(refused.status).toBe(429);
      expect(refused.body.error?.code).toBe("RATE_LIMITED");
      expect(
        Number(refused.response.headers.get("retry-after"))
      ).toBeGreaterThan(0);
    });

    test("sensitive_write: the retention purge has the strict class budget, and a refused request leaves no idempotency row", async () => {
      process.env.ROUTE_RATE_LIMIT_MODE = "enforce";
      process.env.ROUTE_SENSITIVE_WRITE_RATE_LIMIT_MAX = "1";
      resetRateLimitForTests();

      const first = await call(
        purgeAnalytics,
        "POST",
        "/api/v1/analytics/retention/purge",
        ownerToken,
        {},
        undefined,
        "w2-purge-ok"
      );
      expect(first.status).toBe(200);

      const refused = await call(
        purgeAnalytics,
        "POST",
        "/api/v1/analytics/retention/purge",
        ownerToken,
        {},
        undefined,
        "w2-purge-refused"
      );

      expect(refused.status).toBe(429);
      expect(refused.body.error?.code).toBe("RATE_LIMITED");
      expect(
        (
          (await admin()`SELECT count(*)::int AS n FROM awcms_idempotency_keys WHERE tenant_id = ${tenantId} AND idempotency_key = 'w2-purge-refused'`) as {
            n: number;
          }[]
        )[0]!.n
      ).toBe(0);
    });

    test("report: nothing is refused, however far over budget", async () => {
      process.env.ROUTE_RATE_LIMIT_MODE = "report";
      process.env.ROUTE_WRITE_RATE_LIMIT_MAX = "1";
      resetRateLimitForTests();

      for (let i = 0; i < 3; i += 1) {
        expect(
          (
            await call(
              createTemplate,
              "POST",
              "/api/v1/email/templates",
              ownerToken,
              { templateKey: "" }
            )
          ).status
        ).toBe(400);
      }
    });
  }
);
