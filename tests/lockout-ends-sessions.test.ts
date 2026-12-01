/**
 * #1641 (S3 of #1531) — a login lockout ends the person's live sessions.
 *
 * Pure: a recording fake stands in for Bun.SQL. The behaviour against real
 * PostgreSQL (two tenants, K concurrent failures) is pinned by
 * `tests/integration/lockout-ends-sessions.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  countLoginFailure,
  LOCKOUT_SESSIONS_ENDED_AUDIT_ACTION
} from "../src/modules/identity-access/application/lockout-containment";
import { recordPrincipalLoginFailure } from "../src/modules/identity-access/application/principal-store";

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

const NOW = new Date("2026-12-01T00:00:00.000Z");
const CANDIDATE = new Date("2026-12-01T00:15:00.000Z");
const SCOPE = { tenantId: "tenant-a", identityId: "identity-a", now: NOW };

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

describe("the lock and the epoch bump are one statement", () => {
  test("the store advances credential_epoch on the same threshold that sets locked_until", async () => {
    const { tx, calls } = recordingTx([[{ locked_out: true }]]);

    expect(await recordPrincipalLoginFailure(tx, "p-1", 5, CANDIDATE)).toEqual({
      lockedOut: true
    });
    expect(calls).toHaveLength(1);

    const sql = calls[0]!.sql.replace(/\s+/g, " ");

    expect(sql).toContain("UPDATE awcms_principals");
    expect(sql).toContain("failed_login_count = failed_login_count + 1");
    expect(sql).toMatch(
      /credential_epoch = credential_epoch \+ \(failed_login_count \+ 1 >= \? \)::int/
    );
    expect(sql).toContain("RETURNING failed_login_count >=");
    // The threshold bound to the lock, the epoch and the RETURNING is one value.
    expect(calls[0]!.values.filter((v) => v === 5)).toHaveLength(3);
  });

  test("a failure below the threshold reports no lock", async () => {
    const { tx } = recordingTx([[{ locked_out: false }]]);

    expect(await recordPrincipalLoginFailure(tx, "p-1", 5, CANDIDATE)).toEqual({
      lockedOut: false
    });
  });
});

describe("countLoginFailure contains the lock in the tenant it happened in", () => {
  test("no lock: nothing is revoked and nothing is audited", async () => {
    const { tx, calls } = recordingTx([[{ locked_out: false }]]);

    expect(
      await countLoginFailure(tx, {
        principalId: "p-1",
        maxFailedAttempts: 5,
        lockoutCandidateAt: CANDIDATE,
        tenant: SCOPE
      })
    ).toEqual({ lockedOut: false, revokedCount: 0 });
    expect(calls).toHaveLength(1);
  });

  test("lock: the identity's live sessions in THIS tenant are revoked and audited", async () => {
    const { tx, calls } = recordingTx([
      [{ locked_out: true }],
      [{ id: "s-1" }, { id: "s-2" }],
      []
    ]);

    expect(
      await countLoginFailure(tx, {
        principalId: "p-1",
        maxFailedAttempts: 5,
        lockoutCandidateAt: CANDIDATE,
        tenant: SCOPE
      })
    ).toEqual({ lockedOut: true, revokedCount: 2 });

    const update = calls[1]!;
    expect(update.sql).toContain("UPDATE awcms_sessions");
    expect(update.sql).toContain("tenant_id =");
    expect(update.sql).toContain("identity_id =");
    expect(update.sql).toContain("revoked_at IS NULL");
    expect(update.values).toContain("tenant-a");
    expect(update.values).toContain("identity-a");

    const audit = calls[2]!;
    expect(audit.sql).toContain("INSERT INTO awcms_audit_events");
    const row = (audit.values[0] as Record<string, unknown>[])[0]!;
    expect(row).toMatchObject({
      tenant_id: "tenant-a",
      module_key: "identity_access",
      action: LOCKOUT_SESSIONS_ENDED_AUDIT_ACTION,
      resource_type: "identity",
      resource_id: "identity-a",
      severity: "warning"
    });
    expect(row.attributes).toEqual({
      revokedCount: 2,
      revokedSessionIds: ["s-1", "s-2"],
      revokedSessionIdsTruncated: false,
      allTenantsInvalidated: true
    });
  });

  test("tenantless: the epoch is the only lever, and nothing tenant-scoped is written", async () => {
    const { tx, calls } = recordingTx([[{ locked_out: true }]]);

    expect(
      await countLoginFailure(tx, {
        principalId: "p-1",
        maxFailedAttempts: 5,
        lockoutCandidateAt: CANDIDATE,
        tenant: null
      })
    ).toEqual({ lockedOut: true, revokedCount: 0 });
    expect(calls).toHaveLength(1);
  });
});

describe("no path can count a failure and skip the containment", () => {
  test("recordPrincipalLoginFailure is called only by lockout-containment.ts", () => {
    const callers = walk("src")
      .filter((path) => /\.(ts|astro)$/.test(path))
      .filter((path) => code(path).includes("recordPrincipalLoginFailure("))
      .filter((path) => !path.endsWith("principal-store.ts"));

    expect(callers).toEqual([
      "src/modules/identity-access/application/lockout-containment.ts"
    ]);
  });

  test("every failure-counting path goes through countLoginFailure", () => {
    const login = code("src/pages/api/v1/auth/login.ts");
    const current = code(
      "src/modules/identity-access/application/current-password.ts"
    );

    // Tenant login and tenantless login.
    expect(login.match(/countLoginFailure\(/g)).toHaveLength(2);
    expect(current.match(/countLoginFailure\(/g)).toHaveLength(1);
  });

  test("the tenant paths hand over their tenant scope; only tenantless passes null", () => {
    const login = code("src/pages/api/v1/auth/login.ts");
    const current = code(
      "src/modules/identity-access/application/current-password.ts"
    );

    expect(login.match(/tenant: null/g)).toHaveLength(1);
    expect(login).toMatch(
      /tenant: \{\s*tenantId,\s*identityId: identityRow\.id/
    );
    expect(current).toMatch(
      /tenant: \{\s*tenantId: input\.tenantId,\s*identityId: input\.identityId/
    );
  });
});
