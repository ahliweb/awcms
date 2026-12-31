/**
 * Issue #2437, ADR-0209: after a restore, a person whose second factor changed
 * after the backup enrolls a new one before the next sign-in. The SQL is
 * recorded by a stand-in transaction; the same behavior runs against PostgreSQL
 * in `mfa-login-e2e`, `oidc-integration` and the revocation replay suite.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import { generateTotpCode, generateTotpSecret } from "../src/lib/auth/totp";
import { encryptMfaSecret } from "../src/lib/auth/mfa-secret-crypto";
import { replayCredentialChange } from "../src/modules/identity-access/application/credential-change-replay";
import {
  enrollmentBindingHash,
  resolveEnrollAuth,
  resolveEnrollmentGrant,
  verifyMfaChallenge,
  verifyTotpEnrollment
} from "../src/modules/identity-access/application/mfa";
import { evaluateTenantEntry } from "../src/modules/identity-access/application/tenant-entry";

const realDatabaseClient = await import("../src/lib/database/client");
const realTenantContext = await import("../src/lib/database/tenant-context");
const realTenantSso =
  await import("../src/modules/identity-access/application/tenant-sso");
/** Captured before any stub, so that the suites after this one get them back. */
const ORIGINAL = {
  getDatabaseClient: realDatabaseClient.getDatabaseClient,
  withTenant: realTenantContext.withTenant,
  withTenantOrThrow: realTenantContext.withTenantOrThrow,
  completeTenantSsoCallback: realTenantSso.completeTenantSsoCallback
};

const TENANT = "11111111-1111-4111-8111-111111111111";
const IDENTITY = "22222222-2222-4222-8222-222222222222";
const PRINCIPAL = "33333333-3333-4333-8333-333333333333";
const ENC_KEY = Buffer.alloc(32, 42);
const SET_MARK = "SET mfa_reenrollment_required_at = clock_timestamp()";
const CLEAR_MARK = "SET mfa_reenrollment_required_at = NULL";

type Statement = { text: string; values: unknown[] };

/** Answers each statement by the first rule whose fragment it contains. */
function fakeTx(rules: [string, unknown[]][]) {
  const statements: Statement[] = [];
  const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("$").replace(/\s+/g, " ").trim();
    statements.push({ text, values });

    const rule = rules.find(([fragment]) => text.includes(fragment));

    return Promise.resolve(rule ? rule[1] : []);
  }) as unknown as Bun.SQL;

  return {
    tx,
    statements,
    ran: (fragment: string) =>
      statements.filter((statement) => statement.text.includes(fragment))
  };
}

const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const name of [
    "AUTH_MFA_ENABLED",
    "AUTH_MFA_SECRET_ENCRYPTION_KEY",
    "AUTH_MFA_RECOVERY_PEPPER_KEYS",
    "AUTH_SSO_ENABLED"
  ]) {
    saved[name] = process.env[name];
  }
  process.env.AUTH_MFA_ENABLED = "true";
  process.env.AUTH_MFA_SECRET_ENCRYPTION_KEY = ENC_KEY.toString("base64");
  process.env.AUTH_MFA_RECOVERY_PEPPER_KEYS = `k1:${Buffer.from(
    Array.from({ length: 32 }, (_, index) => (index * 7 + 3) % 256)
  ).toString("base64")}`;
  delete process.env.AUTH_SSO_ENABLED;
});

afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("the replay of a changed second factor", () => {
  const lock: [string, unknown[]][] = [
    ["FOR NO KEY UPDATE", [{ id: PRINCIPAL, password_hash: "x" }]]
  ];

  test("marks the person, after the restored factor is disabled", async () => {
    const fake = fakeTx(lock);

    await replayCredentialChange(
      fake.tx,
      TENANT,
      "mfa_changed",
      PRINCIPAL,
      new Date()
    );

    const [mark] = fake.ran(SET_MARK);

    expect(mark?.values).toContain(PRINCIPAL);
    expect(fake.ran("SET status = 'disabled'")).toHaveLength(1);
    expect(
      fake.ran("DELETE FROM awcms_principal_mfa_recovery_codes")
    ).toHaveLength(1);
    expect(fake.statements.indexOf(mark!)).toBeGreaterThan(
      fake.statements.indexOf(fake.ran("SET status = 'disabled'")[0]!)
    );
  });

  test("does not mark a person whose password alone changed", async () => {
    const fake = fakeTx(lock);

    await replayCredentialChange(
      fake.tx,
      TENANT,
      "password_changed",
      PRINCIPAL,
      new Date()
    );

    expect(fake.ran("mfa_reenrollment_required_at")).toHaveLength(0);
  });
});

describe("entering a tenant with the mark", () => {
  const member = (required: boolean, activeFactor = false) =>
    fakeTx([
      ["FROM awcms_tenants", [{ status: "active" }]],
      [
        "SELECT id, status FROM awcms_identities",
        [{ id: IDENTITY, status: "active" }]
      ],
      [
        "SELECT id, status FROM awcms_tenant_users",
        [{ id: "tu", status: "active" }]
      ],
      [
        "mfa_reenrollment_required_at IS NOT NULL",
        required ? [{ required: true }] : []
      ],
      ["SELECT principal_id", [{ principal_id: PRINCIPAL }]],
      [
        "SELECT id, secret_ciphertext",
        activeFactor ? [{ id: "f", secret_ciphertext: "c" }] : []
      ]
    ]);
  const enter = (tx: Bun.SQL) =>
    evaluateTenantEntry(tx, {
      tenantId: TENANT,
      principalId: PRINCIPAL,
      now: new Date(),
      grantOrigin: "login"
    });

  test("answers with an enrollment grant although no tenant policy asks for MFA", async () => {
    const fake = member(true);
    const outcome = await enter(fake.tx);

    expect(outcome).toMatchObject({ ok: false, kind: "mfa_enrollment" });
    expect(fake.ran("INSERT INTO awcms_mfa_challenges")[0]!.values).toContain(
      "login"
    );
  });

  test("does not accept a factor in its place", async () => {
    const outcome = await enter(member(true, true).tx);

    expect(outcome).toMatchObject({ ok: false, kind: "mfa_enrollment" });
  });

  test("refuses where enrollment is turned off", async () => {
    process.env.AUTH_MFA_ENABLED = "false";

    try {
      const fake = member(true);

      expect(await enter(fake.tx)).toEqual({
        ok: false,
        kind: "mfa_reenrollment_unavailable"
      });
      expect(fake.ran("INSERT INTO")).toHaveLength(0);
    } finally {
      process.env.AUTH_MFA_ENABLED = "true";
    }
  });

  test("lets a person without the mark in as before", async () => {
    expect(await enter(member(false).tx)).toMatchObject({ ok: true });
  });

  test("sees a replay that commits while it waits for the person's row", async () => {
    // The replay holds this row while it marks the person, so here the mark is
    // readable only after the row lock has been granted.
    const fake = member(false);
    let locked = false;
    const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("$").replace(/\s+/g, " ").trim();

      if (text.includes("FOR NO KEY UPDATE")) {
        locked = values.includes(PRINCIPAL);
      }

      if (locked && text.includes("mfa_reenrollment_required_at IS NOT NULL")) {
        return Promise.resolve([{ required: true }]);
      }

      return fake.tx(strings, ...values);
    }) as unknown as Bun.SQL;

    expect(await enter(tx)).toMatchObject({
      ok: false,
      kind: "mfa_enrollment"
    });
  });
});

describe("the enrollment grant of a single sign-on", () => {
  const grant = (origin: string | null, otherTenant = false) =>
    fakeTx([
      ["SELECT principal_id", [{ principal_id: PRINCIPAL }]],
      ["awcms_principal_has_other_tenant_identity", [{ other: otherTenant }]],
      [
        "FROM awcms_mfa_challenges",
        [
          {
            id: "c",
            identity_id: IDENTITY,
            expires_at: new Date(Date.now() + 60_000),
            consumed_at: null,
            enrollment_origin: origin
          }
        ]
      ]
    ]);
  const resolve = (origin: string | null, otherTenant = false) =>
    resolveEnrollAuth(
      grant(origin, otherTenant).tx,
      TENANT,
      null,
      "token",
      new Date()
    );

  test("needs no password, which such an account may not have", async () => {
    expect(await resolve("sso")).toMatchObject({
      grantOrigin: "sso",
      requiresReauthentication: false
    });
  });

  test("needs the password of a person who is also in another tenant", async () => {
    expect(await resolve("sso", true)).toMatchObject({
      requiresReauthentication: true
    });
  });

  test("names the origin of the session each grant ends in", async () => {
    for (const [origin, sessionOrigin] of [
      ["login", "password"],
      ["switch", "switch"],
      ["sso", "sso"],
      [null, "handoff"]
    ] as const) {
      expect(await resolve(origin)).toMatchObject({
        grantSessionOriginAuth: sessionOrigin
      });
    }
  });

  test("leaves the other origins as they were", async () => {
    expect(await resolve("login")).toMatchObject({
      grantOrigin: "login",
      requiresReauthentication: false
    });
    expect(await resolve("switch")).toMatchObject({
      grantOrigin: "switch",
      requiresReauthentication: true
    });
  });
});

describe("enrolling a new factor", () => {
  test("clears the mark, and a wrong code does not", async () => {
    const secret = generateTotpSecret();
    const binding = enrollmentBindingHash("grant:c");
    const rules: [string, unknown[]][] = [
      ["SELECT principal_id", [{ principal_id: PRINCIPAL }]],
      [
        "status = 'pending' FOR UPDATE",
        [
          {
            id: "f",
            secret_ciphertext: encryptMfaSecret(secret, ENC_KEY),
            enrollment_binding_hash: binding,
            failed_verify_count: 0,
            fresh: true
          }
        ]
      ],
      ["SET status = 'active'", [{ id: "f" }]],
      ["SET failed_verify_count", [{ failed_verify_count: 1 }]]
    ];
    const now = new Date();
    const good = generateTotpCode(secret, now.getTime(), {
      periodSec: 30,
      digits: 6
    });
    const confirm = (tx: Bun.SQL, code: string) =>
      verifyTotpEnrollment(
        tx,
        TENANT,
        IDENTITY,
        code,
        process.env,
        now,
        binding
      );
    const refused = fakeTx(rules);

    expect(await confirm(refused.tx, "not-a-code")).toMatchObject({
      ok: false
    });
    expect(refused.ran(CLEAR_MARK)).toHaveLength(0);

    const accepted = fakeTx(rules);

    expect(await confirm(accepted.tx, good)).toMatchObject({ ok: true });
    expect(accepted.ran(CLEAR_MARK)[0]?.values).toContain(PRINCIPAL);
  });

  test("takes the person's row before the factor, as the replay does", async () => {
    const fake = fakeTx([
      ["SELECT principal_id", [{ principal_id: PRINCIPAL }]]
    ]);

    await verifyTotpEnrollment(
      fake.tx,
      TENANT,
      IDENTITY,
      "000000",
      process.env,
      new Date(),
      "binding"
    );

    const [lock] = fake.ran("FOR NO KEY UPDATE");
    const [factor] = fake.ran("status = 'pending' FOR UPDATE");

    expect(lock?.values).toContain(PRINCIPAL);
    expect(fake.statements.indexOf(lock!)).toBeLessThan(
      fake.statements.indexOf(factor!)
    );
  });
});

describe("after the replay, what was issued before it", () => {
  test("ends a pending tenant selection, for either change", async () => {
    for (const kind of ["mfa_changed", "password_changed"] as const) {
      const fake = fakeTx([
        ["FOR NO KEY UPDATE", [{ id: PRINCIPAL, password_hash: "x" }]]
      ]);

      await replayCredentialChange(
        fake.tx,
        TENANT,
        kind,
        PRINCIPAL,
        new Date()
      );

      expect(fake.ran("selection_token_hash = NULL")[0]?.values).toContain(
        PRINCIPAL
      );
    }
  });

  test("refuses an enrollment grant older than the mark", async () => {
    const rules = (older: boolean): [string, unknown[]][] => [
      ["SELECT principal_id", [{ principal_id: PRINCIPAL }]],
      ["mfa_reenrollment_required_at > $", older ? [{ required: true }] : []],
      [
        "FROM awcms_mfa_challenges",
        [
          {
            id: "c",
            identity_id: IDENTITY,
            expires_at: new Date(Date.now() + 60_000),
            consumed_at: null,
            enrollment_origin: "login",
            issued_at: "2026-12-31 10:00:00.000001+00"
          }
        ]
      ]
    ];
    const resolve = (older: boolean) =>
      resolveEnrollmentGrant(
        fakeTx(rules(older)).tx,
        TENANT,
        "token",
        new Date()
      );

    expect(await resolve(true)).toBeNull();
    expect(await resolve(false)).toMatchObject({ challengeId: "c" });
  });

  test("accepts no MFA challenge while the mark is set", async () => {
    const secret = generateTotpSecret();
    const now = new Date();
    const code = generateTotpCode(secret, now.getTime(), {
      periodSec: 30,
      digits: 6
    });
    const member = (marked: boolean) =>
      fakeTx([
        ["SELECT principal_id", [{ principal_id: PRINCIPAL }]],
        ["mfa_reenrollment_required_at IS NOT NULL", marked ? [{}] : []],
        ["FOR NO KEY UPDATE", [{ id: PRINCIPAL }]],
        [
          "FROM awcms_mfa_challenges",
          [
            {
              id: "c",
              identity_id: IDENTITY,
              expires_at: new Date(now.getTime() + 60_000),
              consumed_at: null,
              failed_attempts: 0
            }
          ]
        ],
        [
          "SELECT id, secret_ciphertext",
          [
            {
              id: "f",
              secret_ciphertext: encryptMfaSecret(secret, ENC_KEY),
              last_used_step: -1
            }
          ]
        ],
        ["FOR UPDATE", [{ failed_verify_count: 0, locked_until: null }]],
        ["SET last_used_step", [{ id: "f" }]]
      ]);
    const verify = (tx: Bun.SQL) =>
      verifyMfaChallenge(tx, TENANT, "token", { code }, process.env, 5, now);
    const refused = member(true);

    expect(await verify(refused.tx)).toEqual({
      ok: false,
      code: "MFA_CHALLENGE_INVALID"
    });
    expect(refused.ran("SET last_used_step")).toHaveLength(0);
    expect(await verify(member(false).tx)).toMatchObject({ ok: true });
  });
});

/** The route handlers themselves, over the stand-in transaction. */
describe("the routes of a single sign-on", () => {
  let current: Bun.SQL;

  beforeAll(() => {
    mock.module("../src/lib/database/client", () => ({
      ...realDatabaseClient,
      getDatabaseClient: () => ({}) as Bun.SQL
    }));
    mock.module("../src/lib/database/tenant-context", () => ({
      ...realTenantContext,
      withTenant: (
        _sql: unknown,
        _tenantId: string,
        fn: (tx: Bun.SQL) => Promise<unknown>
      ) => fn(current),
      withTenantOrThrow: (
        _sql: unknown,
        _tenantId: string,
        fn: (tx: Bun.SQL) => Promise<unknown>
      ) => fn(current)
    }));
    mock.module(
      "../src/modules/identity-access/application/tenant-sso",
      () => ({
        ...realTenantSso,
        completeTenantSsoCallback: async () => ({
          outcome: "session_ready",
          tenantId: TENANT,
          identityId: IDENTITY,
          provisioned: false,
          redirectAfter: null
        })
      })
    );
  });

  // `mock.module` outlives the suite, so put the real functions back.
  afterAll(() => {
    mock.module("../src/lib/database/client", () => ({
      ...realDatabaseClient,
      getDatabaseClient: ORIGINAL.getDatabaseClient
    }));
    mock.module("../src/lib/database/tenant-context", () => ({
      ...realTenantContext,
      withTenant: ORIGINAL.withTenant,
      withTenantOrThrow: ORIGINAL.withTenantOrThrow
    }));
    mock.module(
      "../src/modules/identity-access/application/tenant-sso",
      () => ({
        ...realTenantSso,
        completeTenantSsoCallback: ORIGINAL.completeTenantSsoCallback
      })
    );
  });

  const cookies = {
    get: () => undefined,
    set: () => {},
    delete: () => {}
  };

  async function startEnrollment(otherTenant: boolean, ip: string) {
    const fake = fakeTx([
      ["SELECT principal_id", [{ principal_id: PRINCIPAL }]],
      ["awcms_principal_has_other_tenant_identity", [{ other: otherTenant }]],
      [
        "FROM awcms_mfa_challenges",
        [
          {
            id: "c",
            identity_id: IDENTITY,
            expires_at: new Date(Date.now() + 60_000),
            consumed_at: null,
            enrollment_origin: "sso",
            issued_at: "2026-12-31 10:00:00+00"
          }
        ]
      ]
    ]);
    current = fake.tx;

    const { POST } =
      await import("../src/pages/api/v1/auth/mfa/totp/enroll/start");
    const response = (await POST({
      request: new Request("https://awcms.test/api/v1/route", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-awcms-tenant-id": TENANT,
          "x-awcms-mfa-enrollment-token": `grant-${ip}`
        },
        body: "{}"
      }),
      cookies,
      clientAddress: ip,
      locals: {}
    } as never)) as Response;

    return {
      fake,
      status: response.status,
      body: (await response.json()) as { error?: { code: string } }
    };
  }

  test("starts no enrollment from one tenant's sign-on for a person who is in two", async () => {
    const refused = await startEnrollment(true, "198.51.100.71");

    expect(refused.status).toBe(400);
    expect(refused.body.error?.code).toBe("PASSWORD_REQUIRED");
    expect(
      refused.fake.ran("INSERT INTO awcms_principal_mfa_factors")
    ).toHaveLength(0);
    expect(refused.fake.ran(CLEAR_MARK)).toHaveLength(0);

    // A person of one tenant still needs none.
    expect((await startEnrollment(false, "198.51.100.72")).status).toBe(200);
  });

  test("mints no session for a person marked since the callback was judged", async () => {
    const saved = process.env.AUTH_SSO_ENABLED;
    process.env.AUTH_SSO_ENABLED = "true";

    const callback = async (marked: boolean, ip: string) => {
      const fake = fakeTx([
        ["SELECT principal_id", [{ principal_id: PRINCIPAL }]],
        ["mfa_reenrollment_required_at IS NOT NULL", marked ? [{}] : []],
        ["FOR NO KEY UPDATE", [{ id: PRINCIPAL }]]
      ]);
      current = fake.tx;

      const { GET } =
        await import("../src/pages/api/v1/auth/sso/[providerKey]/callback");
      const url = new URL(
        "https://awcms.test/api/v1/auth/sso/okta/callback?state=s&code=c"
      );
      const response = (await GET({
        request: new Request(url),
        url,
        params: { providerKey: "okta" },
        cookies,
        clientAddress: ip,
        locals: {}
      } as never)) as Response;

      return { fake, status: response.status };
    };

    try {
      const refused = await callback(true, "198.51.100.73");

      expect(refused.status).toBe(403);
      expect(refused.fake.ran("INSERT INTO awcms_sessions")).toHaveLength(0);

      const accepted = await callback(false, "198.51.100.74");

      expect(accepted.status).toBe(302);
      expect(accepted.fake.ran("INSERT INTO awcms_sessions")).toHaveLength(1);
    } finally {
      if (saved === undefined) delete process.env.AUTH_SSO_ENABLED;
      else process.env.AUTH_SSO_ENABLED = saved;
    }
  });
});
