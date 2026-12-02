/**
 * #1650 — the end-everywhere definer re-checks the caller's inactivity itself
 * (sql/580). Pure: source text and a recording fake. The behaviour against a
 * real PostgreSQL, and the mutations that make it fail, are in
 * `tests/integration/end-sessions-everywhere.integration.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { endOwnSessionsEverywhere } from "../src/modules/identity-access/application/end-sessions-everywhere";
import {
  DEFAULT_SESSION_IDLE_MIN,
  SESSION_IDLE_BOUNDS_MIN,
  SESSION_IDLE_ENV
} from "../src/modules/identity-access/application/session-idle-policy";

const migration = readFileSync(
  "sql/580_awcms_end_everywhere_idle_check.sql",
  "utf8"
).replace(/--.*$/gm, "");

describe("sql/580 keeps the definer's attributes and replaces the old overload", () => {
  test("the (text, text) overload of sql/485 is dropped, not left beside the new one", () => {
    expect(migration).toContain(
      "DROP FUNCTION IF EXISTS awcms_end_own_sessions_everywhere(text, text);"
    );
  });

  test("SECURITY DEFINER, search_path pinned, EXECUTE for awcms_app only, same owner", () => {
    expect(migration).toContain("SECURITY DEFINER");
    expect(migration).toContain("SET search_path = public, pg_temp");
    expect(migration).toContain(
      "REVOKE ALL ON FUNCTION awcms_end_own_sessions_everywhere(text, text, integer, integer) FROM PUBLIC;"
    );
    expect(migration).toContain(
      "GRANT EXECUTE ON FUNCTION awcms_end_own_sessions_everywhere(text, text, integer, integer) TO awcms_app;"
    );
    expect(migration).toContain("OWNER TO awcms_session_containment;");
  });

  test("the caller lookup refuses an idle session with the sessionCredentialCurrent rule", () => {
    expect(migration).toMatch(
      /AND s\.last_seen_at > now\(\) - interval '1 second' \* \(\s*CASE WHEN s\.assurance_level = 'aal1'\s*THEN v_idle_aal1 ELSE v_idle_aal2 END\s*\)/
    );
  });

  test("the owner role gains column SELECT on the two columns the predicate reads, nothing more", () => {
    expect(migration).toContain(
      "GRANT SELECT (assurance_level, last_seen_at)\n  ON awcms_sessions TO awcms_session_containment;"
    );
    expect(migration).not.toMatch(/GRANT (?:UPDATE|INSERT|DELETE|ALL)/);
  });
});

describe("the SQL bounds are the application's bounds", () => {
  const sec = (minutes: number) => minutes * 60;

  test("ranges and defaults in the function match session-idle-policy.ts", () => {
    const { aal1, aal2 } = SESSION_IDLE_BOUNDS_MIN;

    expect(migration).toContain(
      `WHEN p_idle_aal1_sec BETWEEN ${sec(aal1.min)} AND ${sec(aal1.max)} THEN p_idle_aal1_sec`
    );
    expect(migration).toContain(
      `ELSE ${sec(DEFAULT_SESSION_IDLE_MIN.aal1)} END`
    );
    expect(migration).toContain(
      `WHEN p_idle_aal2_sec BETWEEN ${sec(aal2.min)} AND ${sec(aal2.max)} THEN p_idle_aal2_sec`
    );
    expect(migration).toContain(
      `ELSE ${sec(DEFAULT_SESSION_IDLE_MIN.aal2)} END`
    );
  });
});

describe("the TypeScript caller hands the operator's bounds to the function", () => {
  const saved = process.env[SESSION_IDLE_ENV.aal2];

  afterEach(() => {
    if (saved === undefined) delete process.env[SESSION_IDLE_ENV.aal2];
    else process.env[SESSION_IDLE_ENV.aal2] = saved;
  });

  test("the call carries both idle bounds in seconds, from the resolved policy", async () => {
    process.env[SESSION_IDLE_ENV.aal2] = "15";

    const calls: { sql: string; values: unknown[] }[] = [];
    const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join(" ? ");
      calls.push({ sql, values });
      if (sql.includes("awcms:fragment")) return { sql, values };
      return Promise.resolve(
        sql.includes("awcms_end_own_sessions_everywhere")
          ? [{ tenant_count: 1, revoked_count: 0 }]
          : []
      );
    }) as unknown as Bun.SQL;

    await endOwnSessionsEverywhere(tx, {
      tenantId: "t",
      tokenHash: "hash",
      caller: { identityId: "i", principalId: "p", tenantUserId: "u" },
      now: new Date(),
      correlationId: "c"
    });

    const call = calls.find((c) =>
      c.sql.includes("awcms_end_own_sessions_everywhere")
    )!;

    expect(call.sql).toContain("::int");
    expect(call.values).toEqual(["hash", "c", 720 * 60, 15 * 60]);
  });
});
