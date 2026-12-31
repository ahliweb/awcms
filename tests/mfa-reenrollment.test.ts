/**
 * Issue #2437, ADR-0209: after a restore, a person whose second factor changed
 * after the backup enrolls a new one before the next sign-in. The SQL is
 * recorded by a stand-in transaction; the same behavior runs against PostgreSQL
 * in `mfa-login-e2e`, `oidc-integration` and the revocation replay suite.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { generateTotpCode, generateTotpSecret } from "../src/lib/auth/totp";
import { encryptMfaSecret } from "../src/lib/auth/mfa-secret-crypto";
import { replayCredentialChange } from "../src/modules/identity-access/application/credential-change-replay";
import {
  enrollmentBindingHash,
  resolveEnrollAuth,
  verifyTotpEnrollment
} from "../src/modules/identity-access/application/mfa";
import { evaluateTenantEntry } from "../src/modules/identity-access/application/tenant-entry";

const TENANT = "11111111-1111-4111-8111-111111111111";
const IDENTITY = "22222222-2222-4222-8222-222222222222";
const PRINCIPAL = "33333333-3333-4333-8333-333333333333";
const ENC_KEY = Buffer.alloc(32, 42);
const SET_MARK = "SET mfa_reenrollment_required_at = $";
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
});

describe("the enrollment grant of a single sign-on", () => {
  const grant = (origin: string) =>
    fakeTx([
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
  const resolve = (origin: string) =>
    resolveEnrollAuth(grant(origin).tx, TENANT, null, "token", new Date());

  test("needs no password, which such an account may not have", async () => {
    expect(await resolve("sso")).toMatchObject({
      grantOrigin: "sso",
      requiresReauthentication: false
    });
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
});
