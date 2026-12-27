/**
 * Issue #2184 (ADR-0092 amendment, ADR-0193 step 4): the machine-credential
 * WRITE posture, evaluated INSIDE the access guard and driven through the real
 * route handlers against a real PostgreSQL (WORLD-2 of the harness).
 *
 * A write-class credential inside its CIDR meets a route that declares
 * `machineWrite: "refuse"`. The guard, not the handler, must answer:
 *
 * - 403 ACCESS_DENIED with the guard's own write-class sentence;
 * - a DENY row in `awcms_abac_decision_logs` carrying the existing ADR-0092
 *   sentinel `machine_credential_write_forbidden` and the credential's id, and
 *   no allow row;
 * - nothing charged against the per-principal rate limit (proved by a budget of
 *   ONE that a following, admitted request still has);
 * - an invalid body from the credential answers 403, not 400 (the factory
 *   holds body refusals until after the guard);
 * - a human session is untouched, and a route that declares `admit` still
 *   admits the same credential.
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
import { resetRateLimitForTests } from "../../src/lib/security/rate-limit";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import {
  GET as listTemplates,
  POST as createTemplate
} from "../../src/pages/api/v1/email/templates/index";
import { POST as createInstitution } from "../../src/pages/api/v1/blog/institutions/index";
import { POST as createSsoProvider } from "../../src/pages/api/v1/auth/sso-providers/index";
import {
  DELETE as deleteSsoProvider,
  PATCH as patchSsoProvider
} from "../../src/pages/api/v1/auth/sso-providers/[id]";

import { POST as issueMachineCredential } from "../../src/pages/api/v1/access/machine-credentials/index";
import { POST as createInvitation } from "../../src/pages/api/v1/invitations/index";
import { POST as resendInvitation } from "../../src/pages/api/v1/invitations/[id]/resend";
import { POST as createUserGroup } from "../../src/pages/api/v1/user-groups/index";
import { PATCH as updateUserGroup } from "../../src/pages/api/v1/user-groups/[id]";
import { POST as registerPartner } from "../../src/pages/api/v1/partners/index";
import { POST as provisionTenant } from "../../src/pages/api/v1/tenants/index";
import { POST as recordWhatsappConsent } from "../../src/pages/api/v1/whatsapp/consents/index";
import { POST as createWhatsappSuppression } from "../../src/pages/api/v1/whatsapp/suppressions/index";
import { POST as decideRestriction } from "../../src/pages/api/v1/data-lifecycle/processing-restrictions/[id]/decide";
import { POST as recordRestrictionInformed } from "../../src/pages/api/v1/data-lifecycle/processing-restrictions/[id]/informed";
import { POST as liftRestriction } from "../../src/pages/api/v1/data-lifecycle/processing-restrictions/[id]/lift";
import { POST as recordRestriction } from "../../src/pages/api/v1/data-lifecycle/processing-restrictions/index";
import { PUT as updateSiteProfile } from "../../src/pages/api/v1/site-profile/index";

import {
  POST as submitOperation,
  GET as listOperations
} from "../../src/pages/api/v1/omes/operations/index";

// Built at runtime: GitGuardian scans every committed literal.
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";

/** The sentence the guard uses for a write-class credential it refuses. */
const WRITE_CLASS_REFUSAL =
  "This machine credential may not perform that action from this address.";
const READ_ONLY_REFUSAL =
  "Machine credentials may only perform read-only actions.";

let tenantId = "";
let ownerToken = "";
let writeToken = "";
let writeCredentialId = "";
let readOnlyToken = "";
let readOnlyCredentialId = "";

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
  params?: Record<string, string>
) {
  return invoke<Failure>(handler, {
    method,
    path: routePattern.replace(/\[(\w+)\]/g, (_m, name: string) =>
      encodeURIComponent(params?.[name] ?? name)
    ),
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId,
      authorization: `Bearer ${token}`
    },
    body,
    params,
    routePattern,
    locals: { correlationId: crypto.randomUUID() }
  });
}

const ENV_NAMES = [
  "ROUTE_RATE_LIMIT_MODE",
  "ROUTE_MACHINE_BULK_RATE_LIMIT_MAX"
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

type DecisionRow = {
  decision: string;
  reason: string;
  matched_policy: string | null;
  machine_credential_id: string | null;
};

async function decisionsFor(
  credentialId: string,
  moduleKey: string,
  activityCode: string,
  action: string
): Promise<DecisionRow[]> {
  return (await admin()`
    SELECT decision, reason, matched_policy, machine_credential_id
    FROM awcms_abac_decision_logs
    WHERE tenant_id = ${tenantId}
      AND machine_credential_id = ${credentialId}
      AND module_key = ${moduleKey}
      AND activity_code = ${activityCode}
      AND action = ${action}
    ORDER BY created_at
  `) as DecisionRow[];
}

const templateBody = (name: string) => ({
  templateKey: "system.maintenance",
  name,
  subjectTemplate: { en: "Hello" },
  textBodyTemplate: { en: "Hello there" }
});

suite("the machine-write posture is decided inside the guard (#2184)", () => {
  beforeAll(async () => {
    ready = await ensureHandlerDatabaseReady();
    if (!ready) return;

    await resetHandlerDatabase();

    const loginIdentifier = "posture-owner@example.com";
    const setup = await invoke<{ data: { tenantId: string } }>(
      setupInitialize,
      {
        method: "POST",
        path: "/api/v1/setup/initialize",
        headers: { "content-type": "application/json" },
        body: {
          tenantName: "Posture Co",
          tenantCode: "posture-co",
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
    const ownerUserId = owner[0]!.id;

    // The permission keys every route below needs, so a refusal can only come
    // from the machine-credential gate and never from a missing permission.
    const keys = [
      "email.template.read",
      "email.template.create",
      "blog_content.institutions.create",
      "identity_access.sso_providers.create",
      "identity_access.sso_providers.update",
      "identity_access.sso_providers.delete",
      "omes_control.deployments.read"
    ];

    writeToken = generateMachineCredentialToken(tenantId);

    const written = (await sql`
      INSERT INTO awcms_machine_credentials
        (tenant_id, tenant_user_id, name, token_hash, allowed_permission_keys,
         allowed_write_actions, allowed_ip_cidrs, expires_at,
         created_by_tenant_user_id)
      VALUES (
        ${tenantId}, ${ownerUserId}, 'posture writer',
        ${hashMachineCredentialToken(writeToken)},
        ${toPostgresTextArray(keys)}::text[],
        ${toPostgresTextArray(["create", "update"])}::text[],
        ${toPostgresTextArray(["127.0.0.0/8", "::1/128"])}::text[],
        now() + interval '7 days', ${ownerUserId}
      ) RETURNING id
    `) as { id: string }[];

    writeCredentialId = written[0]!.id;

    // The ADR-0049 read-only class: no write actions, no CIDR.
    readOnlyToken = generateMachineCredentialToken(tenantId);

    const readOnly = (await sql`
      INSERT INTO awcms_machine_credentials
        (tenant_id, tenant_user_id, name, token_hash, allowed_permission_keys,
         allowed_write_actions, allowed_ip_cidrs, expires_at,
         created_by_tenant_user_id)
      VALUES (
        ${tenantId}, ${ownerUserId}, 'posture reader',
        ${hashMachineCredentialToken(readOnlyToken)},
        ${toPostgresTextArray(keys)}::text[],
        '{}'::text[], '{}'::text[],
        now() + interval '7 days', ${ownerUserId}
      ) RETURNING id
    `) as { id: string }[];

    readOnlyCredentialId = readOnly[0]!.id;
  });

  afterEach(() => {
    restoreEnv();
    resetRateLimitForTests();
  });

  afterAll(async () => {
    restoreEnv();
    await teardownHandlerDatabase();
  });

  test("a write-class credential inside its CIDR is refused by the GUARD on a refusing route: 403, the guard's own sentence, a DENY row with the sentinel, no allow row, nothing written", async () => {
    if (!ready) return;

    process.env.ROUTE_RATE_LIMIT_MODE = "report";
    resetRateLimitForTests();

    const before = (await admin()`
      SELECT count(*)::int AS n FROM awcms_email_templates WHERE tenant_id = ${tenantId}
    `) as { n: number }[];

    const refused = await call(
      createTemplate,
      "POST",
      "/api/v1/email/templates",
      writeToken,
      templateBody("posture-machine")
    );

    expect(refused.status).toBe(403);
    expect(refused.body.error?.code).toBe("ACCESS_DENIED");
    expect(refused.body.error?.message).toBe(WRITE_CLASS_REFUSAL);

    const rows = await decisionsFor(
      writeCredentialId,
      "email",
      "template",
      "create"
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]!.decision).toBe("deny");
    expect(rows[0]!.matched_policy).toBe("machine_credential_write_forbidden");
    expect(rows[0]!.reason).toBe(WRITE_CLASS_REFUSAL);
    expect(rows.some((row) => row.decision === "allow")).toBe(false);

    const after = (await admin()`
      SELECT count(*)::int AS n FROM awcms_email_templates WHERE tenant_id = ${tenantId}
    `) as { n: number }[];

    expect(after[0]!.n).toBe(before[0]!.n);
  });

  test("the refusal precedes input validation: an invalid body from the credential is 403 (as on a hand-rolled route), the same body from a person is 400", async () => {
    if (!ready) return;

    process.env.ROUTE_RATE_LIMIT_MODE = "report";
    resetRateLimitForTests();

    const machine = await call(
      createTemplate,
      "POST",
      "/api/v1/email/templates",
      writeToken,
      { templateKey: "" }
    );

    expect(machine.status).toBe(403);
    expect(machine.body.error?.code).toBe("ACCESS_DENIED");

    const person = await call(
      createTemplate,
      "POST",
      "/api/v1/email/templates",
      ownerToken,
      { templateKey: "" }
    );

    expect(person.status).toBe(400);
    expect(person.body.error?.code).toBe("VALIDATION_ERROR");
  });

  test("a refused request charges nothing: with a budget of ONE, three refusals leave the credential's budget for an admitted route", async () => {
    if (!ready) return;

    process.env.ROUTE_RATE_LIMIT_MODE = "enforce";
    process.env.ROUTE_MACHINE_BULK_RATE_LIMIT_MAX = "1";
    resetRateLimitForTests();

    // A handler-level refusal would charge the first of these and answer the
    // next two with 429. The guard answers all three with 403.
    for (let i = 0; i < 3; i += 1) {
      const refused = await call(
        createTemplate,
        "POST",
        "/api/v1/email/templates",
        writeToken,
        templateBody(`posture-uncharged-${i}`)
      );

      expect(refused.status).toBe(403);
      expect(refused.body.error?.code).toBe("ACCESS_DENIED");
    }

    // The one request the budget allows is still there ...
    const admitted = await call(
      createInstitution,
      "POST",
      "/api/v1/blog/institutions",
      writeToken,
      { branch: "executive", name: "Posture Office", slug: "posture-office" }
    );

    expect(admitted.status).not.toBe(429);
    expect(admitted.status).not.toBe(403);

    // ... and only now is it spent.
    const spent = await call(
      createInstitution,
      "POST",
      "/api/v1/blog/institutions",
      writeToken,
      {
        branch: "executive",
        name: "Posture Office 2",
        slug: "posture-office-2"
      }
    );

    expect(spent.status).toBe(429);
    expect(spent.body.error?.code).toBe("RATE_LIMITED");
  });

  test("a route that declares admit still admits the same credential: the guard allows (an invalid body is the route's own 400) and the allow row names the credential", async () => {
    if (!ready) return;

    process.env.ROUTE_RATE_LIMIT_MODE = "report";
    resetRateLimitForTests();

    const invalid = await call(
      createInstitution,
      "POST",
      "/api/v1/blog/institutions",
      writeToken,
      { branch: "nonsense" }
    );

    expect(invalid.status).toBe(400);
    expect(invalid.body.error?.code).toBe("VALIDATION_ERROR");

    const rows = await decisionsFor(
      writeCredentialId,
      "blog_content",
      "institutions",
      "create"
    );

    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.decision === "allow")).toBe(true);
  });

  test("a person is unaffected by the posture: the owner creates through the refusing route and the decision log records an allow", async () => {
    if (!ready) return;

    process.env.ROUTE_RATE_LIMIT_MODE = "report";
    resetRateLimitForTests();

    const created = await call(
      createTemplate,
      "POST",
      "/api/v1/email/templates",
      ownerToken,
      templateBody("posture-person")
    );

    expect(created.status).toBeLessThan(300);

    const allowed = (await admin()`
      SELECT count(*)::int AS n FROM awcms_abac_decision_logs
      WHERE tenant_id = ${tenantId} AND module_key = 'email'
        AND activity_code = 'template' AND action = 'create'
        AND decision = 'allow' AND machine_credential_id IS NULL
    `) as { n: number }[];

    expect(allowed[0]!.n).toBeGreaterThan(0);
  });

  test("the posture is about writes only: the same credential still reads through a route that has a refusing sibling", async () => {
    if (!ready) return;

    process.env.ROUTE_RATE_LIMIT_MODE = "report";
    resetRateLimitForTests();

    const listed = await call(
      listTemplates,
      "GET",
      "/api/v1/email/templates",
      writeToken,
      undefined
    );

    expect(listed.status).toBe(200);
  });

  test("a read-only credential keeps its own sentinel and sentence on a refusing route (ADR-0049, unchanged)", async () => {
    if (!ready) return;

    process.env.ROUTE_RATE_LIMIT_MODE = "report";
    resetRateLimitForTests();

    const refused = await call(
      createTemplate,
      "POST",
      "/api/v1/email/templates",
      readOnlyToken,
      templateBody("posture-readonly")
    );

    expect(refused.status).toBe(403);
    expect(refused.body.error?.message).toBe(READ_ONLY_REFUSAL);

    const rows = await decisionsFor(
      readOnlyCredentialId,
      "email",
      "template",
      "create"
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]!.decision).toBe("deny");
    expect(rows[0]!.matched_policy).toBe("machine_credential_readonly");
  });

  test("the SSO provider routes (inline checks before #2184) refuse a write-class credential at the guard: POST, PATCH and DELETE are all 403 with the sentinel", async () => {
    if (!ready) return;

    process.env.ROUTE_RATE_LIMIT_MODE = "report";
    resetRateLimitForTests();

    const id = "00000000-0000-4000-8000-0000000000dd";
    const results = [
      await call(
        createSsoProvider,
        "POST",
        "/api/v1/auth/sso-providers",
        writeToken,
        { providerKey: "provider-a" }
      ),
      await call(
        patchSsoProvider,
        "PATCH",
        "/api/v1/auth/sso-providers/[id]",
        writeToken,
        { displayName: "x" },
        { id }
      ),
      // `delete` is outside the ADR-0092 ceiling: refused with or without the
      // option, and the inline check this replaces was unreachable.
      await call(
        deleteSsoProvider,
        "DELETE",
        "/api/v1/auth/sso-providers/[id]",
        writeToken,
        { reason: "x" },
        { id }
      )
    ];

    for (const result of results) {
      expect(result.status).toBe(403);
      expect(result.body.error?.code).toBe("ACCESS_DENIED");
    }

    for (const action of ["create", "update", "delete"]) {
      const rows = await decisionsFor(
        writeCredentialId,
        "identity_access",
        "sso_providers",
        action
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]!.decision).toBe("deny");
      expect(rows[0]!.matched_policy).toBe(
        "machine_credential_write_forbidden"
      );
    }

    const providers = (await admin()`
      SELECT count(*)::int AS n FROM awcms_auth_providers WHERE tenant_id = ${tenantId}
    `) as { n: number }[];

    expect(providers[0]!.n).toBe(0);
  });

  // Routes that declare `machineWrite: "refuse"` (owner decision 2026-12-17).
  // One table, one assertion shape.
  const SAMPLE_ID = "00000000-0000-4000-8000-0000000000ee";
  const REFUSING_ROUTES: {
    handler: Parameters<typeof invoke>[0];
    method: string;
    pattern: string;
    body: unknown;
    params?: Record<string, string>;
    guard: [moduleKey: string, activityCode: string, action: string];
  }[] = [
    {
      handler: issueMachineCredential,
      method: "POST",
      pattern: "/api/v1/access/machine-credentials",
      body: {
        name: "minted",
        tenantUserId: SAMPLE_ID,
        allowedPermissionKeys: ["email.template.read"],
        expiresAt: new Date(Date.now() + 86_400_000).toISOString()
      },
      guard: ["identity_access", "machine_credentials", "create"]
    },
    {
      handler: issueMachineCredential,
      method: "POST",
      pattern: "/api/v1/access/machine-credentials",
      body: {
        name: "minted write",
        tenantUserId: SAMPLE_ID,
        allowedPermissionKeys: ["email.template.read"],
        allowedWriteActions: ["create"],
        allowedIpCidrs: ["127.0.0.0/8"],
        expiresAt: new Date(Date.now() + 86_400_000).toISOString()
      },
      guard: ["identity_access", "machine_credentials_write", "create"]
    },
    {
      handler: createInvitation,
      method: "POST",
      pattern: "/api/v1/invitations",
      body: {},
      guard: ["identity_access", "invitations", "create"]
    },
    {
      handler: resendInvitation,
      method: "POST",
      pattern: "/api/v1/invitations/[id]/resend",
      body: {},
      params: { id: SAMPLE_ID },
      guard: ["identity_access", "invitations", "create"]
    },
    {
      handler: createUserGroup,
      method: "POST",
      pattern: "/api/v1/user-groups",
      body: {},
      guard: ["identity_access", "user_groups", "create"]
    },
    {
      handler: updateUserGroup,
      method: "PATCH",
      pattern: "/api/v1/user-groups/[id]",
      body: {},
      params: { id: SAMPLE_ID },
      guard: ["identity_access", "user_groups", "update"]
    },
    {
      handler: registerPartner,
      method: "POST",
      pattern: "/api/v1/partners",
      body: {},
      guard: ["identity_access", "partner_registry", "create"]
    },
    {
      handler: provisionTenant,
      method: "POST",
      pattern: "/api/v1/tenants",
      body: {},
      guard: ["tenant_admin", "tenant_provisioning", "create"]
    },
    {
      handler: recordWhatsappConsent,
      method: "POST",
      pattern: "/api/v1/whatsapp/consents",
      body: {},
      guard: ["whatsapp_delivery", "consents", "create"]
    },
    {
      handler: createWhatsappSuppression,
      method: "POST",
      pattern: "/api/v1/whatsapp/suppressions",
      body: {},
      guard: ["whatsapp_delivery", "suppressions", "create"]
    },
    {
      handler: updateSiteProfile,
      method: "PUT",
      pattern: "/api/v1/site-profile",
      body: {},
      guard: ["site_profile", "profile", "update"]
    },
    {
      handler: recordRestriction,
      method: "POST",
      pattern: "/api/v1/data-lifecycle/processing-restrictions",
      body: {
        profileId: SAMPLE_ID,
        receivedAt: "2026-12-01T00:00:00Z",
        note: "Asked by letter."
      },
      guard: ["data_lifecycle", "processing_restriction", "create"]
    },
    {
      handler: decideRestriction,
      method: "POST",
      pattern: "/api/v1/data-lifecycle/processing-restrictions/[id]/decide",
      body: { decision: "apply", reason: "The request is complete." },
      params: { id: SAMPLE_ID },
      guard: ["data_lifecycle", "processing_restriction", "approve"]
    },
    {
      handler: recordRestrictionInformed,
      method: "POST",
      pattern: "/api/v1/data-lifecycle/processing-restrictions/[id]/informed",
      body: { informedAt: "2026-12-01T00:00:00Z" },
      params: { id: SAMPLE_ID },
      guard: ["data_lifecycle", "processing_restriction", "approve"]
    },
    {
      handler: liftRestriction,
      method: "POST",
      pattern: "/api/v1/data-lifecycle/processing-restrictions/[id]/lift",
      body: { cause: "person_ended", reason: "Ended by letter." },
      params: { id: SAMPLE_ID },
      guard: ["data_lifecycle", "processing_restriction", "release"]
    }
  ];

  test("every route that declares refuse refuses a write-class credential inside its CIDR: 403, a deny row with the sentinel, never an allow row", async () => {
    if (!ready) return;

    process.env.ROUTE_RATE_LIMIT_MODE = "report";
    resetRateLimitForTests();

    for (const [index, route] of REFUSING_ROUTES.entries()) {
      const label = `${route.method} ${route.pattern} #${index + 1}`;
      const result = await call(
        route.handler,
        route.method,
        route.pattern,
        writeToken,
        route.body,
        route.params
      );

      expect([label, result.status]).toEqual([label, 403]);
      expect([label, result.body.error?.code]).toEqual([
        label,
        "ACCESS_DENIED"
      ]);

      const rows = await decisionsFor(writeCredentialId, ...route.guard);

      // The two minting bodies hit different guards, every other route one.
      expect([label, rows.length >= 1]).toEqual([label, true]);
      for (const row of rows) {
        expect(row.decision).toBe("deny");
        expect(row.matched_policy).toBe("machine_credential_write_forbidden");
      }
    }

    const allows = (await admin()`
      SELECT count(*)::int AS n FROM awcms_abac_decision_logs
      WHERE tenant_id = ${tenantId}
        AND machine_credential_id = ${writeCredentialId}
        AND module_key IN ('identity_access', 'tenant_admin', 'whatsapp_delivery', 'site_profile', 'data_lifecycle')
        AND decision = 'allow'
    `) as { n: number }[];

    expect(allows[0]!.n).toBe(0);
  });

  test("a malformed body from a machine credential on a function-form refuse route is decided by the guard: 403 and a deny row, never the held 4xx; a person still gets the 4xx", async () => {
    if (!ready) return;

    process.env.ROUTE_RATE_LIMIT_MODE = "report";
    resetRateLimitForTests();

    const pattern = "/api/v1/access/machine-credentials";
    const before = (
      await decisionsFor(
        writeCredentialId,
        "identity_access",
        "machine_credentials_write",
        "create"
      )
    ).length;

    for (const token of [writeToken, readOnlyToken]) {
      for (const body of [{}, { name: 7 }, "not an object"]) {
        const result = await call(
          issueMachineCredential,
          "POST",
          pattern,
          token,
          body
        );

        expect(result.status).toBe(403);
        expect(result.body.error?.code).toBe("ACCESS_DENIED");
      }
    }

    const rows = await decisionsFor(
      writeCredentialId,
      "identity_access",
      "machine_credentials_write",
      "create"
    );

    // Three malformed bodies from the write-class credential, three new rows.
    expect(rows.length - before).toBe(3);
    for (const row of rows) {
      expect(row.decision).toBe("deny");
      expect(row.matched_policy).toBe("machine_credential_write_forbidden");
    }

    const person = await call(
      issueMachineCredential,
      "POST",
      pattern,
      ownerToken,
      {}
    );

    expect(person.status).toBe(422);
  });

  test("refuse means no machine credential at all: a body that resolves to a READ guard on a refuse route is refused too, and the same read on a route that declares nothing is not", async () => {
    if (!ready) return;

    process.env.ROUTE_RATE_LIMIT_MODE = "report";
    resetRateLimitForTests();

    for (const [token, credentialId] of [
      [writeToken, writeCredentialId],
      [readOnlyToken, readOnlyCredentialId]
    ] as const) {
      const result = await call(
        submitOperation,
        "POST",
        "/api/v1/omes/operations",
        token,
        { operation: "status" }
      );

      expect(result.status).toBe(403);
      expect(result.body.error?.code).toBe("ACCESS_DENIED");

      const rows = await decisionsFor(
        credentialId,
        "omes_control",
        "deployments",
        "read"
      );

      expect(rows.length).toBeGreaterThanOrEqual(1);
      expect(rows.every((row) => row.decision === "deny")).toBe(true);
      expect(
        rows.every(
          (row) => row.matched_policy === "machine_credential_write_forbidden"
        )
      ).toBe(true);
    }

    // The default (an undeclared route) never refuses a read.
    const listed = await call(
      listOperations,
      "GET",
      "/api/v1/omes/operations",
      writeToken,
      undefined
    );

    expect(listed.status).not.toBe(403);
  });
});
