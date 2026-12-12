/**
 * #1642 (S4 of #1531) — configurable session inactivity timeout.
 *
 * Pure: recording fakes stand in for Bun.SQL. The behaviour against a real
 * PostgreSQL (the stamp, the refusal, the env override) is pinned by
 * `tests/integration/session-idle-timeout.integration.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { validateEnv } from "../scripts/validate-env";
import {
  DEFAULT_SESSION_IDLE_MIN,
  resetSessionIdleWarningsForTests,
  resolveSessionIdlePolicy,
  SESSION_ACTIVITY_STAMP_INTERVAL_SEC,
  SESSION_IDLE_BOUNDS_MIN,
  SESSION_IDLE_ENV
} from "../src/modules/identity-access/application/session-idle-policy";
import { sessionCredentialCurrent } from "../src/modules/identity-access/application/session-credential-epoch";
import { resolveActiveSession } from "../src/modules/identity-access/application/session-lookup";
import {
  isBackgroundRequest,
  withoutSessionActivity
} from "../src/modules/identity-access/application/session-activity";
import { readFileSync } from "node:fs";

type Call = { sql: string; values: unknown[] };

function recordingTx(responses: unknown[][] = []) {
  const calls: Call[] = [];
  let index = 0;
  const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join(" ? ");
    calls.push({ sql, values });
    if (sql.includes("awcms:fragment")) return { sql, values };
    return Promise.resolve(responses[index++] ?? []);
  }) as unknown as Bun.SQL;
  return { tx, calls };
}

const statements = (calls: Call[]) =>
  calls.filter((call) => !call.sql.includes("awcms:fragment"));

const saved = { ...process.env };

afterEach(() => {
  for (const name of Object.values(SESSION_IDLE_ENV)) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  resetSessionIdleWarningsForTests();
});

describe("the idle policy", () => {
  test("defaults: one hour at aal2, twelve hours at aal1", () => {
    delete process.env[SESSION_IDLE_ENV.aal1];
    delete process.env[SESSION_IDLE_ENV.aal2];

    expect(resolveSessionIdlePolicy()).toEqual({
      aal1Sec: 720 * 60,
      aal2Sec: 60 * 60
    });
    expect(DEFAULT_SESSION_IDLE_MIN).toEqual({ aal1: 720, aal2: 60 });
  });

  test("an in-range value is honoured", () => {
    process.env[SESSION_IDLE_ENV.aal2] = "15";
    process.env[SESSION_IDLE_ENV.aal1] = "240";

    expect(resolveSessionIdlePolicy()).toEqual({
      aal1Sec: 240 * 60,
      aal2Sec: 15 * 60
    });
  });

  test.each([
    ["61", "above the aal2 ceiling"],
    ["4", "below the floor"],
    ["0", "zero is not 'no limit'"],
    ["-1", "negative"],
    ["30.5", "not an integer"],
    ["abc", "not a number"]
  ])("aal2 = %p (%s) falls back to the default, never to the value", (raw) => {
    process.env[SESSION_IDLE_ENV.aal2] = raw;

    expect(resolveSessionIdlePolicy().aal2Sec).toBe(60 * 60);
  });

  test("aal1 above its ceiling falls back to the default", () => {
    process.env[SESSION_IDLE_ENV.aal1] = "1441";

    expect(resolveSessionIdlePolicy().aal1Sec).toBe(720 * 60);
  });
});

describe("config:validate enforces the same bounds", () => {
  const base = {
    APP_ENV: "development",
    APP_URL: "http://localhost:4321",
    DATABASE_URL: "postgres://awcms:awcms_password@localhost:5432/awcms"
  } as Record<string, string | undefined>;

  for (const level of ["aal1", "aal2"] as const) {
    const name = SESSION_IDLE_ENV[level];
    const { min, max } = SESSION_IDLE_BOUNDS_MIN[level];

    test(`${name}: [${min}, ${max}] accepted, outside refused`, () => {
      expect(validateEnv({ ...base, [name]: String(min) })).toEqual([]);
      expect(validateEnv({ ...base, [name]: String(max) })).toEqual([]);
      expect(
        validateEnv({ ...base, [name]: String(min - 1) }).join("\n")
      ).toContain(name);
      expect(
        validateEnv({ ...base, [name]: String(max + 1) }).join("\n")
      ).toContain(name);
    });
  }
});

describe("every live-session reader refuses an idle session", () => {
  test("the shared fragment compares last_seen_at with the policy, by assurance level", () => {
    process.env[SESSION_IDLE_ENV.aal2] = "30";
    process.env[SESSION_IDLE_ENV.aal1] = "600";

    const { tx, calls } = recordingTx();
    sessionCredentialCurrent(tx);

    const fragment = calls[0]!;
    const sql = fragment.sql.replace(/\s+/g, " ");

    expect(sql).toContain("s.last_seen_at > now() - interval '1 second' *");
    // Only aal1 gets the longer bound; anything else gets the stricter one.
    expect(sql).toMatch(
      /CASE WHEN s\.assurance_level = 'aal1' THEN \? ::int ELSE \? ::int END/
    );
    expect(fragment.values).toEqual([600 * 60, 30 * 60]);
  });
});

describe("the activity stamp slides at most once per interval", () => {
  const NOW = new Date("2026-12-01T10:00:00.000Z");
  const live = (due: boolean) => ({
    id: "session-1",
    tenant_id: "tenant-1",
    identity_id: "identity-1",
    expires_at: new Date(NOW.getTime() + 3_600_000),
    revoked_at: null,
    activity_stamp_due: due,
    credential_current: true
  });

  test("a due session is stamped, without queueing behind a held row", async () => {
    const { tx, calls } = recordingTx([[live(true)], []]);

    expect(
      await resolveActiveSession(tx, "tenant-1", "hash", NOW)
    ).not.toBeNull();

    const sql = statements(calls).map((c) => c.sql.replace(/\s+/g, " "));
    expect(sql).toHaveLength(2);
    expect(sql[0]).toContain("AS activity_stamp_due");
    expect(sql[1]).toContain("UPDATE awcms_sessions SET last_seen_at = now()");
    expect(sql[1]).toContain("FOR UPDATE SKIP LOCKED");
    expect(sql[1]).toContain("revoked_at IS NULL");
    expect(statements(calls)[1]!.values).toContain(
      SESSION_ACTIVITY_STAMP_INTERVAL_SEC
    );
  });

  test("a session stamped within the interval is not written again", async () => {
    const { tx, calls } = recordingTx([[live(false)]]);

    await resolveActiveSession(tx, "tenant-1", "hash", NOW);

    expect(statements(calls)).toHaveLength(1);
  });

  test("a revoked or expired session is never stamped", async () => {
    const revoked = recordingTx([[{ ...live(true), revoked_at: NOW }]]);
    expect(
      await resolveActiveSession(revoked.tx, "tenant-1", "hash", NOW)
    ).toBeNull();
    expect(statements(revoked.calls)).toHaveLength(1);

    const expired = recordingTx([[{ ...live(true), expires_at: NOW }]]);
    expect(
      await resolveActiveSession(expired.tx, "tenant-1", "hash", NOW)
    ).toBeNull();
    expect(statements(expired.calls)).toHaveLength(1);
  });

  test("the interval is one minute", () => {
    expect(SESSION_ACTIVITY_STAMP_INTERVAL_SEC).toBe(60);
  });
});

describe("automatic requests are checked but do not count as activity", () => {
  const NOW = new Date("2026-12-01T10:00:00.000Z");
  const due = {
    id: "session-1",
    tenant_id: "tenant-1",
    identity_id: "identity-1",
    expires_at: new Date(NOW.getTime() + 3_600_000),
    revoked_at: null,
    activity_stamp_due: true,
    credential_current: true
  };

  test("countsAsActivity: false resolves the session without stamping it", async () => {
    const { tx, calls } = recordingTx([[due]]);

    expect(
      await resolveActiveSession(tx, "tenant-1", "hash", NOW, {
        countsAsActivity: false
      })
    ).not.toBeNull();
    expect(statements(calls)).toHaveLength(1);
  });

  test("inside withoutSessionActivity the same holds without an option", async () => {
    const { tx, calls } = recordingTx([[due]]);

    await withoutSessionActivity(() =>
      resolveActiveSession(tx, "tenant-1", "hash", NOW)
    );
    expect(statements(calls)).toHaveLength(1);
  });

  test("only `x-awcms-background: 1` marks a request as background", () => {
    const req = (value?: string) =>
      new Request("http://x.test/", {
        headers: value === undefined ? {} : { "x-awcms-background": value }
      });

    expect(isBackgroundRequest(req("1"))).toBe(true);
    expect(isBackgroundRequest(req())).toBe(false);
    expect(isBackgroundRequest(req("true"))).toBe(false);
  });

  test("the middleware, both SSE factories and the polling clients are wired", () => {
    const read = (path: string) => readFileSync(path, "utf8");

    expect(read("src/middleware.ts")).toMatch(
      /isBackgroundRequest\(context\.request\)\s*\?\s*await withoutSessionActivity/
    );
    expect(read("src/modules/_shared/tenant-route.ts")).toContain(
      "withoutSessionActivity(authorizeAndReadTick)"
    );
    expect(read("src/modules/_shared/progress-sse-route.ts")).toMatch(
      /withoutSessionActivity\(\(\) => \{\s*return withTenant<ProgressTickOutcome>/
    );
    for (const client of [
      "src/lib/ui/delivery-progress-client.ts",
      "src/lib/ui/mission-control/controller.ts",
      "src/pages/admin/omes/orkestrasi-langsung.astro"
    ]) {
      expect(read(client)).toContain('"x-awcms-background": "1"');
    }
  });
});

describe("an idle refusal is stamped revoked", () => {
  const NOW = new Date("2026-12-01T10:00:00.000Z");
  const notCurrent = {
    id: "session-1",
    tenant_id: "tenant-1",
    identity_id: "identity-1",
    expires_at: new Date(NOW.getTime() + 3_600_000),
    revoked_at: null,
    activity_stamp_due: false,
    credential_current: false
  };

  test("a row that is no longer current runs one bounded, SKIP LOCKED revocation of an idle row", async () => {
    const { tx, calls } = recordingTx([[notCurrent], []]);

    expect(await resolveActiveSession(tx, "tenant-1", "hash", NOW)).toBeNull();

    const sql = statements(calls).map((c) => c.sql.replace(/\s+/g, " "));
    expect(sql).toHaveLength(2);
    expect(sql[0]).toContain("AS credential_current");
    expect(sql[1]).toContain("UPDATE awcms_sessions SET revoked_at = now()");
    expect(sql[1]).toContain("revoked_at IS NULL");
    expect(sql[1]).toContain("last_seen_at <= now() - interval '1 second' *");
    expect(sql[1]).toContain("FOR UPDATE SKIP LOCKED");
  });

  test("an unknown credential costs one read and no write", async () => {
    const { tx, calls } = recordingTx([[]]);

    expect(await resolveActiveSession(tx, "tenant-1", "hash", NOW)).toBeNull();

    const sql = statements(calls).map((c) => c.sql.replace(/\s+/g, " "));
    expect(sql).toHaveLength(1);
    expect(sql[0]).toContain("FROM awcms_sessions s");
    expect(sql[0]).not.toContain("UPDATE");
  });
});
