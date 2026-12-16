/**
 * #1641 (S3 of #1531), owner decision 2026-12-01 option A:
 * - a LOGIN lockout ends no session; it notifies the person (rate-limited);
 * - the current-password check has its own per-session budget and never
 *   writes the login counter;
 * - a CORRECT password on an inactive identity/membership is not a failure.
 *
 * Pure: recording fakes. Behaviour against PostgreSQL:
 * `tests/integration/reauth-failure-budget.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { validateEnv } from "../scripts/validate-env";
import {
  countLoginFailure,
  LOCKOUT_NOTICE_AUDIT_ACTION
} from "../src/modules/identity-access/application/lockout-containment";
import { recordPrincipalLoginFailure } from "../src/modules/identity-access/application/principal-store";
import {
  REAUTH_FAILURE_BUDGET_BOUNDS,
  REAUTH_FAILURE_BUDGET_ENV,
  resolveReauthFailureBudget
} from "../src/modules/identity-access/application/current-password";
import { evaluateLoginAttempt } from "../src/modules/identity-access/domain/login-policy";
import type {
  AuthNotificationPort,
  AuthNotificationRequest
} from "../src/modules/_shared/ports/auth-notification-port";

type Call = { sql: string; values: unknown[] };

function recordingTx(responses: unknown[][]) {
  const calls: Call[] = [];
  let index = 0;
  const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    calls.push({ sql: strings.join(" ? "), values });
    return Promise.resolve(responses[index++] ?? []);
  }) as unknown as Bun.SQL;
  return { tx, calls };
}

function stubPort(enqueued = true) {
  const sent: AuthNotificationRequest[] = [];
  const port: AuthNotificationPort = {
    enqueueAuthNotification: async (_tx, request) => {
      sent.push(request);
      return { enqueued };
    },
    enqueueAuthAddressNotification: async () => ({ enqueued: false })
  };
  return { port, sent };
}

const NOW = new Date("2026-12-01T00:00:00.000Z");
const CANDIDATE = new Date("2026-12-01T00:15:00.000Z");

function code(path: string): string {
  return readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, " ");
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

describe("a login lockout ends no session", () => {
  test("the store's lock statement does not touch the credential epoch", async () => {
    const { tx, calls } = recordingTx([[{ locked_out: true }]]);

    expect(await recordPrincipalLoginFailure(tx, "p-1", 5, CANDIDATE)).toEqual({
      lockedOut: true
    });
    expect(calls[0]!.sql).not.toContain("credential_epoch");
    expect(calls[0]!.sql).toContain("RETURNING failed_login_count >=");
  });

  test("no login path revokes a session or advances the epoch", () => {
    for (const path of [
      "src/modules/identity-access/application/lockout-containment.ts",
      "src/pages/api/v1/auth/login.ts"
    ]) {
      const source = code(path);
      expect(source).not.toContain("advancePrincipalCredentialEpoch");
      expect(source).not.toMatch(/UPDATE awcms_sessions[\s\S]{0,80}revoked_at/);
    }
  });
});

describe("the lockout notice", () => {
  const scope = (port: AuthNotificationPort) => ({
    tenantId: "tenant-a",
    identityId: "identity-a",
    now: NOW,
    notifications: port,
    accountUrl: "https://app.example/admin/account"
  });

  test("no lock: nothing is sent and nothing is audited", async () => {
    const { port, sent } = stubPort();
    const { tx, calls } = recordingTx([[{ locked_out: false }]]);

    expect(
      await countLoginFailure(tx, {
        principalId: "p-1",
        maxFailedAttempts: 5,
        lockoutCandidateAt: CANDIDATE,
        tenant: scope(port)
      })
    ).toEqual({ lockedOut: false, notice: null });
    expect(sent).toHaveLength(0);
    expect(calls).toHaveLength(1);
  });

  test("a lock sends one security notice with the account link and no IP, and audits it", async () => {
    const { port, sent } = stubPort();
    const { tx, calls } = recordingTx([
      [{ locked_out: true }],
      [],
      [],
      [{ id: "tenant-user-a" }],
      []
    ]);

    const result = await countLoginFailure(tx, {
      principalId: "p-1",
      maxFailedAttempts: 5,
      lockoutCandidateAt: CANDIDATE,
      tenant: scope(port)
    });

    expect(result).toEqual({ lockedOut: true, notice: "enqueued" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      tenantId: "tenant-a",
      templateKey: "system.security_notice",
      recipientTenantUserId: "tenant-user-a"
    });
    expect(sent[0]!.variables.eventDescription).toContain(
      "https://app.example/admin/account"
    );
    expect(sent[0]!.variables.eventDescription).toContain("5 failed");
    expect(sent[0]!.variables.ipAddress).toBe("-");

    expect(calls[1]!.sql).toContain("pg_advisory_xact_lock");
    expect(calls[2]!.sql).toContain("attributes->>'outcome' <> 'rate_limited'");
    const audit = calls.at(-1)!;
    expect(audit.sql).toContain("INSERT INTO awcms_audit_events");
    const row = (audit.values[0] as Record<string, unknown>[])[0]!;
    expect(row).toMatchObject({
      action: LOCKOUT_NOTICE_AUDIT_ACTION,
      resource_id: "identity-a",
      attributes: { outcome: "enqueued", attempts: 5 }
    });
  });

  test("a recent notice rate-limits the next one, and it is still audited", async () => {
    const { port, sent } = stubPort();
    const { tx, calls } = recordingTx([
      [{ locked_out: true }],
      [],
      [{ 1: 1 }],
      []
    ]);

    const result = await countLoginFailure(tx, {
      principalId: "p-1",
      maxFailedAttempts: 5,
      lockoutCandidateAt: CANDIDATE,
      tenant: scope(port)
    });

    expect(result.notice).toBe("rate_limited");
    expect(sent).toHaveLength(0);
    expect(calls.at(-1)!.sql).toContain("INSERT INTO awcms_audit_events");
  });

  test("no active template: not sent, still audited as no_template", async () => {
    const { port } = stubPort(false);
    const { tx } = recordingTx([
      [{ locked_out: true }],
      [],
      [],
      [{ id: "tenant-user-a" }],
      []
    ]);

    expect(
      (
        await countLoginFailure(tx, {
          principalId: "p-1",
          maxFailedAttempts: 5,
          lockoutCandidateAt: CANDIDATE,
          tenant: scope(port)
        })
      ).notice
    ).toBe("no_template");
  });

  test("tenantless: the lock counts, no notice", async () => {
    const { tx, calls } = recordingTx([[{ locked_out: true }]]);

    expect(
      await countLoginFailure(tx, {
        principalId: "p-1",
        maxFailedAttempts: 5,
        lockoutCandidateAt: CANDIDATE,
        tenant: null
      })
    ).toEqual({ lockedOut: true, notice: null });
    expect(calls).toHaveLength(1);
  });
});

describe("a correct password on an inactive identity or membership is not a failure", () => {
  for (const [label, status, tenantUser] of [
    ["identity inactive", "inactive", "active"],
    ["membership inactive", "active", "inactive"],
    ["no membership", "active", null]
  ] as const) {
    test(label, () => {
      const result = evaluateLoginAttempt({
        now: NOW,
        tenantStatus: "active",
        identity: { status, failedLoginCount: 4, lockedUntil: null },
        tenantUserStatus: tenantUser,
        passwordMatches: true,
        maxFailedAttempts: 5,
        lockoutMinutes: 15
      });

      expect(result).toEqual({
        outcome: "deny",
        reason: "invalid_credentials"
      });
    });
  }

  test("a wrong password on an active identity still counts", () => {
    const result = evaluateLoginAttempt({
      now: NOW,
      tenantStatus: "active",
      identity: { status: "active", failedLoginCount: 0, lockedUntil: null },
      tenantUserStatus: "active",
      passwordMatches: false,
      maxFailedAttempts: 5,
      lockoutMinutes: 15
    });

    expect(result).toMatchObject({ countFailedAttempt: true });
  });
});

describe("the current-password check has its own budget", () => {
  test("it never writes the login counter", () => {
    const source = code(
      "src/modules/identity-access/application/current-password.ts"
    );

    expect(source).not.toContain("recordPrincipalLoginFailure");
    expect(source).not.toContain("countLoginFailure");
    expect(source).not.toContain("failed_login_count");
    expect(source).toContain("reauth_failed_count");
  });

  test("session callers pass their session; only the grant path passes null", () => {
    expect(
      code("src/modules/identity-access/application/password-change.ts")
    ).toContain("budget: { tokenHash }");
    const reauth = code(
      "src/modules/identity-access/application/mfa-enrollment-reauth.ts"
    );
    expect(reauth.match(/\{ tokenHash \}/g)).toHaveLength(1);
    // The grant path has no session: budget `null`, then the proof (#1962).
    expect(reauth).toMatch(/now,\s*null,\s*proof\s*\)/);
  });

  test("the budget defaults to 3 and refuses values outside [1, 10]", () => {
    const saved = process.env[REAUTH_FAILURE_BUDGET_ENV];
    try {
      delete process.env[REAUTH_FAILURE_BUDGET_ENV];
      expect(resolveReauthFailureBudget()).toBe(3);
      process.env[REAUTH_FAILURE_BUDGET_ENV] = "5";
      expect(resolveReauthFailureBudget()).toBe(5);
      for (const bad of ["0", "11", "abc", "2.5"]) {
        process.env[REAUTH_FAILURE_BUDGET_ENV] = bad;
        expect(resolveReauthFailureBudget()).toBe(3);
      }
    } finally {
      if (saved === undefined) delete process.env[REAUTH_FAILURE_BUDGET_ENV];
      else process.env[REAUTH_FAILURE_BUDGET_ENV] = saved;
    }
  });

  test("config:validate enforces the same bounds", () => {
    const base = {
      APP_ENV: "development",
      APP_URL: "http://localhost:4321",
      DATABASE_URL: "postgres://awcms:awcms_password@localhost:5432/awcms"
    } as Record<string, string | undefined>;
    const { min, max } = REAUTH_FAILURE_BUDGET_BOUNDS;
    const name = REAUTH_FAILURE_BUDGET_ENV;

    expect(validateEnv({ ...base, [name]: String(min) })).toEqual([]);
    expect(validateEnv({ ...base, [name]: String(max) })).toEqual([]);
    expect(validateEnv({ ...base, [name]: String(min - 1) }).join()).toContain(
      name
    );
    expect(validateEnv({ ...base, [name]: String(max + 1) }).join()).toContain(
      name
    );
  });

  test("recordPrincipalLoginFailure is called only by lockout-containment.ts", () => {
    const callers = walk("src")
      .filter((path) => /\.(ts|astro)$/.test(path))
      .filter((path) => code(path).includes("recordPrincipalLoginFailure("))
      .filter((path) => !path.endsWith("principal-store.ts"));

    expect(callers).toEqual([
      "src/modules/identity-access/application/lockout-containment.ts"
    ]);
  });
});
