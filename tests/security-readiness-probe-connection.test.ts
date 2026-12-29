/**
 * Issue #2421: the privileged probe login of `security:readiness`.
 *
 * No database. The behaviour against a real PostgreSQL is in
 * `tests/integration/security-readiness-probe-login.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

import {
  openProbeConnection,
  probeConnection,
  redactProbeSecrets
} from "../scripts/lib/readiness-probe-connection";
import { readinessProbeLoginProblems } from "../scripts/validate-env";

const NAME = "SECURITY_READINESS_PROBE_DATABASE_URL";
const MODULE = "scripts/lib/readiness-probe-connection.ts";

/** Fixture credentials, assembled so that no line looks like a real secret. */
const SECRET = ["fixture", "p%40ss", "word"].join("-");
const URL_VALUE = `postgres://probe_login:${SECRET}@127.0.0.1:1/awcms`;

describe("redactProbeSecrets", () => {
  test("removes the URL and the password, encoded and decoded", () => {
    const env = { [NAME]: URL_VALUE };
    const text = `${URL_VALUE} | ${SECRET} | ${decodeURIComponent(SECRET)}`;

    expect(redactProbeSecrets(text, env)).toBe(
      "[redacted] | [redacted] | [redacted]"
    );
  });

  test("an unparsable value is still removed", () => {
    expect(redactProbeSecrets("x not-a-url y", { [NAME]: "not-a-url" })).toBe(
      "x [redacted] y"
    );
  });

  test("a password that cannot be decoded is still removed as written", () => {
    const raw = ["bad", "%zz", "escape"].join("-");
    const env = { [NAME]: `postgres://probe_login:${raw}@db.invalid/awcms` };

    expect(redactProbeSecrets(`failed for ${raw}`, env)).toBe(
      "failed for [redacted]"
    );
  });

  test("the password query parameter is removed", () => {
    const raw = ["query", "fixture%21"].join("-");
    const env = {
      [NAME]: `postgres://probe_login@db.invalid/awcms?password=${raw}`
    };

    expect(redactProbeSecrets(`${raw} ${decodeURIComponent(raw)}`, env)).toBe(
      "[redacted] [redacted]"
    );
    expect(redactProbeSecrets("?password=anything&x=1", env)).toBe(
      "?password=[redacted]&x=1"
    );
  });

  test("a short password does not rewrite an existing marker", () => {
    const env = { [NAME]: "postgres://probe_login:act@db.invalid/awcms" };

    expect(redactProbeSecrets("[redacted] act", env)).toBe(
      "[redacted] [redacted]"
    );
  });

  test("unset: the text is unchanged", () => {
    expect(redactProbeSecrets("evidence", {})).toBe("evidence");
  });
});

describe("unset probe login", () => {
  test("opens nothing and hands every probe its own connection", async () => {
    const fallback = {} as Bun.SQL;
    const primary = () => {
      throw new Error("the application connection must not be touched");
    };

    expect(await openProbeConnection(primary, {})).toBeNull();
    expect(await openProbeConnection(primary, { [NAME]: "  " })).toBeNull();
    expect(probeConnection(fallback)).toBe(fallback);
  });

  test("a login that cannot be used is not kept, and no secret is echoed", async () => {
    const env = { [NAME]: URL_VALUE };
    const fallback = {} as Bun.SQL;
    const login = await openProbeConnection(() => fallback, env);

    expect(login?.usable).toBe(false);
    expect(login?.evidence).not.toContain(SECRET);
    expect(login?.evidence).not.toContain(URL_VALUE);
    expect(probeConnection(fallback)).toBe(fallback);
  }, 20_000);
});

describe("config:validate", () => {
  test("refuses a runtime login and a URL without a user", () => {
    expect(
      readinessProbeLoginProblems({
        DATABASE_URL: "postgres://awcms_app@db.invalid/awcms",
        [NAME]: "postgres://awcms_app@db.invalid/awcms"
      })
    ).toHaveLength(1);
    expect(
      readinessProbeLoginProblems({ [NAME]: "postgres://db.invalid/awcms" })
    ).toHaveLength(1);
    expect(
      readinessProbeLoginProblems({
        DATABASE_URL: "postgres://awcms_app@db.invalid/awcms",
        [NAME]: "postgres://postgres@db.invalid/awcms"
      })
    ).toEqual([]);
  });
});

describe("the probe login serves the probes and nothing else (static gate)", () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? walk(`${dir}/${entry.name}`)
        : /\.(ts|astro|mjs)$/.test(entry.name)
          ? [`${dir}/${entry.name}`]
          : []
    );

  /** Top-level functions of a file: name and source. */
  function functions(path: string): { name: string; body: string }[] {
    return [
      ...readFileSync(path, "utf8").matchAll(
        /^(?:export )?(?:async )?function (\w+)[\s\S]*?^\}$/gm
      )
    ].map((match) => ({ name: match[1]!, body: match[0] }));
  }

  const sources = [
    "scripts/security-readiness.ts",
    ...walk("scripts/lib").filter(
      (path) =>
        path !== MODULE && path !== "scripts/lib/readiness-probe-skips.ts"
    )
  ];

  /**
   * The one caller that is not a probe: it asks the probe login which dedicated
   * roles it can assume, to report which probes ran.
   */
  const REPORTER = "checkDedicatedRoleProbesRan";

  test("every function that can skip a probe takes the probe connection, and no other does", () => {
    const missing: string[] = [];
    const extra: string[] = [];

    for (const path of sources) {
      for (const { name, body } of functions(path)) {
        const skips = body.includes("skipProbe(");
        const takes = body.includes("probeConnection(");

        if (skips && !takes) missing.push(`${path}: ${name}`);
        if (takes && !skips && name !== REPORTER) {
          extra.push(`${path}: ${name}`);
        }
      }
    }

    expect(missing).toEqual([]);
    expect(extra).toEqual([]);
  });

  /**
   * The shapes by which a probe decides whether this connection may probe, or
   * assumes the right to: each must take the probe connection AND record a skip.
   */
  const PRIVILEGE_SHAPE =
    /FROM pg_roles WHERE rolname = current_user|pg_has_role\(current_user|has_\w+_privilege\(current_user|SET LOCAL (ROLE|session_replication_role)/;

  /**
   * Not probes: they judge the login itself, report which probes ran, or ask
   * before an owner-only write of another command (`mayWriteOutboundHold`).
   */
  const JUDGES_A_LOGIN = [
    "checkAppDbUserNotSuperuser",
    "mayWriteOutboundHold",
    REPORTER
  ];

  test("no function decides on privilege without the probe connection and a recorded skip", () => {
    const silent: string[] = [];

    for (const path of sources) {
      for (const { name, body } of functions(path)) {
        const code = body.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");

        if (!PRIVILEGE_SHAPE.test(code) || JUDGES_A_LOGIN.includes(name)) {
          continue;
        }

        if (
          !code.includes("probeConnection(") ||
          !code.includes("skipProbe(")
        ) {
          silent.push(`${path}: ${name}`);
        }
      }
    }

    expect(silent).toEqual([]);
  });

  test("only the probe connection module reads the variable", () => {
    const readers = [...walk("scripts"), ...walk("src")].filter((path) =>
      /env(\.|\[["'])SECURITY_READINESS_PROBE_DATABASE_URL/.test(
        readFileSync(path, "utf8")
      )
    );

    expect(readers.sort()).toEqual([MODULE, "scripts/validate-env.ts"]);
  });

  test("application code never imports the probe connection", () => {
    const importers = walk("src").filter((path) =>
      readFileSync(path, "utf8").includes("readiness-probe-connection")
    );

    expect(importers).toEqual([]);
  });

  test("no job container receives the variable", () => {
    for (const file of [
      "ops/awcms-jobs.env-global",
      "ops/awcms-jobs.env-scoped"
    ]) {
      expect(readFileSync(file, "utf8")).not.toContain(NAME);
    }
  });
});
