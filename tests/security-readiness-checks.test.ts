/**
 * Unit tests for `scripts/security-readiness.ts` (Issue #142).
 *
 * Scope: the pure, deterministic parts — the secret-scan heuristic, the
 * domain-function-backed checks, and the go-live gate rule. The two checks
 * the issue exists for (`checkRlsEnabled`, `checkAppDbUserNotSuperuser`)
 * are DB-backed and are exercised by `tests/security-readiness-rls.test.ts`
 * against a real PostgreSQL instead — asserting them here would mean
 * stubbing `getDatabaseClient`, which is exactly the shared-module
 * `mock.module` pattern that leaks into every later test file in the same
 * process (PR #157: green locally, 12 failures in CI on the same commit).
 * A fake driver could not prove anything about `relforcerowsecurity`
 * semantics anyway.
 */
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setEnforceFenceGapForTests } from "../src/modules/_shared/route-rate-limit-contract-gap";

import {
  OUT_OF_SCOPE_ITEMS,
  checkAbacDefaultDeny,
  checkEnvConfigValid,
  checkLoginLockoutImplemented,
  checkLoginRateLimitImplemented,
  checkRouteRateLimitMode,
  checkSecurityHeadersBuilt,
  checkSyncHmacSecretNotDefault,
  checkSyncLegacySignaturesRefused,
  printReport,
  checkNoHardcodedSecret,
  scanLineForHardcodedSecret,
  scanSourceForHardcodedSecrets,
  type SecurityCheckResult
} from "../scripts/security-readiness";

describe("scanLineForHardcodedSecret", () => {
  test("flags a literal assigned to a secret-like variable", () => {
    expect(scanLineForHardcodedSecret('const apiKey = "sk-live-abc123";')).toBe(
      "apiKey"
    );
    expect(
      scanLineForHardcodedSecret('  password: "hunter2-real-value",')
    ).toBe("password");
  });

  test("ignores values read from process.env", () => {
    expect(
      scanLineForHardcodedSecret(
        'const secret = process.env.MY_SECRET ?? "fallback-value";'
      )
    ).toBeNull();
  });

  test("ignores documented placeholders", () => {
    expect(
      scanLineForHardcodedSecret('const secret = "change-me";')
    ).toBeNull();
    expect(scanLineForHardcodedSecret('url.password = "****";')).toBeNull();
  });

  test("ignores i18n/error-code lookup keys", () => {
    expect(
      scanLineForHardcodedSecret('  TOKEN_EXPIRED: "error.token_expired",')
    ).toBeNull();
  });

  /**
   * Regression for a REAL false positive this script reported on its own
   * first run against unmodified, already-merged code:
   * `src/lib/security/client-fingerprint.ts` holds the NAME of an env var in
   * a constant whose name contains "SECRET". It blocked go-live for no
   * reason — the failure mode that trains people to ignore the gate.
   */
  test("ignores a constant holding an env var NAME, not a secret", () => {
    expect(
      scanLineForHardcodedSecret(
        'const IP_HASH_SECRET_ENV = "AUTH_IP_HASH_SECRET";'
      )
    ).toBeNull();
  });

  test("still flags a real credential assigned to an _ENV-suffixed name", () => {
    // Narrowness check for the exclusion above: the name ends in `_ENV`, but
    // the value is not env-var-name-shaped, so it must still fire.
    expect(
      scanLineForHardcodedSecret('const API_SECRET_ENV = "AKIAIOSFODNN7EX";')
    ).toBe("API_SECRET_ENV");
  });
});

describe("domain-backed checks", () => {
  test("login lockout check passes against the real policy AND the real route", async () => {
    const result = await checkLoginLockoutImplemented();

    expect(result.status).toBe("pass");
    expect(result.severity).toBe("critical");
  });

  test("ABAC default-deny check passes against the real evaluator", () => {
    const result = checkAbacDefaultDeny();

    expect(result.status).toBe("pass");
    expect(result.severity).toBe("critical");
  });

  test("rate limit check passes against the real limiter", () => {
    expect(checkLoginRateLimitImplemented().status).toBe("pass");
  });

  test("security headers check passes against the real builder", () => {
    const result = checkSecurityHeadersBuilt();

    expect(result.status).toBe("pass");
    expect(result.evidence).toContain("Strict-Transport-Security");
  });
});

describe("checkSyncHmacSecretNotDefault", () => {
  test("is informational when sync is disabled", () => {
    const result = checkSyncHmacSecretNotDefault({
      AWCMS_SYNC_ENABLED: "false"
    });

    expect(result.severity).toBe("info");
    expect(result.status).toBe("pass");
  });

  test("fails when sync is enabled but the secret is still the placeholder", () => {
    const result = checkSyncHmacSecretNotDefault({
      AWCMS_SYNC_ENABLED: "true",
      AWCMS_SYNC_HMAC_SECRET: "change-me"
    });

    expect(result.status).toBe("fail");
    expect(result.severity).toBe("warning");
  });

  test("passes when sync is enabled with a changed secret", () => {
    const result = checkSyncHmacSecretNotDefault({
      AWCMS_SYNC_ENABLED: "true",
      AWCMS_SYNC_HMAC_SECRET: "a-real-rotated-secret"
    });

    expect(result.status).toBe("pass");
  });
});

describe("checkSyncLegacySignaturesRefused", () => {
  const enabled = {
    AWCMS_SYNC_ENABLED: "true",
    SYNC_HMAC_ALLOW_LEGACY: "true"
  };

  test("fails as critical when production sync accepts v1 signatures", () => {
    const result = checkSyncLegacySignaturesRefused({
      ...enabled,
      APP_ENV: "production"
    });

    expect(result.severity).toBe("critical");
    expect(result.status).toBe("fail");
  });

  test("warns outside production", () => {
    const result = checkSyncLegacySignaturesRefused(enabled);

    expect(result.severity).toBe("warning");
    expect(result.status).toBe("fail");
  });

  test("passes when v1 is refused or sync is off", () => {
    for (const env of [
      { APP_ENV: "production", AWCMS_SYNC_ENABLED: "true" },
      { ...enabled, APP_ENV: "production", SYNC_HMAC_ALLOW_LEGACY: "false" },
      { ...enabled, APP_ENV: "production", AWCMS_SYNC_ENABLED: "false" }
    ]) {
      expect(checkSyncLegacySignaturesRefused(env).status).toBe("pass");
    }
  });
});

describe("checkEnvConfigValid", () => {
  test("reports the same problems validate-env would", () => {
    const result = checkEnvConfigValid({
      APP_ENV: "development",
      APP_URL: "http://localhost:4321",
      DATABASE_URL: "not-a-postgres-url"
    });

    expect(result.status).toBe("fail");
    expect(result.severity).toBe("critical");
    expect(result.evidence).toContain("DATABASE_URL");
  });
});

describe("printReport gate rule", () => {
  function result(
    severity: SecurityCheckResult["severity"],
    status: SecurityCheckResult["status"]
  ): SecurityCheckResult {
    return { name: `${severity}-${status}`, severity, status, evidence: "x" };
  }

  test("a critical failure blocks go-live", () => {
    expect(printReport([result("critical", "fail")])).toBe(false);
  });

  test("a warning failure does NOT block go-live", () => {
    expect(
      printReport([result("warning", "fail"), result("info", "fail")])
    ).toBe(true);
  });

  test("all passing does not block go-live", () => {
    expect(
      printReport([result("critical", "pass"), result("warning", "pass")])
    ).toBe(true);
  });
});

describe("out-of-scope items", () => {
  test("every item carries a reason", () => {
    expect(OUT_OF_SCOPE_ITEMS.length).toBeGreaterThan(0);

    for (const item of OUT_OF_SCOPE_ITEMS) {
      expect(item.name.length).toBeGreaterThan(0);
      expect(item.reason.length).toBeGreaterThan(20);
    }
  });
});

describe("checkRouteRateLimitMode (ADR-0193)", () => {
  const now = new Date("2027-03-01T00:00:00Z");

  test("outside production, report mode is not a finding", () => {
    expect(
      checkRouteRateLimitMode({ APP_ENV: "development" }, now).status
    ).toBe("pass");
  });

  test("production in report mode before the deadline passes, after it fails", () => {
    const env = {
      APP_ENV: "production",
      ROUTE_RATE_LIMIT_REPORT_UNTIL: "2027-04-01"
    };
    expect(checkRouteRateLimitMode(env, now).status).toBe("pass");
    expect(
      checkRouteRateLimitMode(
        { ...env, ROUTE_RATE_LIMIT_REPORT_UNTIL: "2027-02-01" },
        now
      ).status
    ).toBe("fail");
  });

  test("production in report mode with no deadline is a finding; enforce is fenced", () => {
    expect(checkRouteRateLimitMode({ APP_ENV: "production" }, now).status).toBe(
      "fail"
    );
    // The fence (ADR-0193 amendment): enforce while factory-limited operations
    // lack 429 is a critical finding; with none left (step 3) it passes.
    const env = { APP_ENV: "production", ROUTE_RATE_LIMIT_MODE: "enforce" };
    setEnforceFenceGapForTests(3);
    try {
      const enforce = checkRouteRateLimitMode(env, now);
      expect(enforce.status).toBe("fail");
      expect(enforce.severity).toBe("critical");
    } finally {
      setEnforceFenceGapForTests(null);
    }
    expect(checkRouteRateLimitMode(env, now).status).toBe("pass");
  });

  test("a stale report mode is a warning, never a go-live blocker", () => {
    expect(
      checkRouteRateLimitMode({ APP_ENV: "production" }, now).severity
    ).toBe("warning");
  });
});

describe("scanLineForHardcodedSecret exclusions for names and labels", () => {
  const notSecrets = [
    '  const tokensPath = "/src/styles/tokens.css";',
    'export const SOCIAL_TOKEN_ROLE_NAME = "awcms_social_token";',
    '  job: SocialTokenJob = "social-publishing:token-exchange"',
    '  secretId: "account-mfa-secret"',
    '  passwordReset: "password_reset",',
    '  api_token: "api_token",',
    '  bot_token: "bot_token",',
    'export const CHANNEL_SECRET_AAD_PURPOSE_PREFIX = "channel_secret:v1:";',
    '  legacyTokenField: "turnstileToken",',
    ' * Composed only when `SOCIAL_TOKEN_FACEBOOK_EXCHANGE_ENABLED="true"` (default',
    'export const REDACTED_TOKEN = "[redacted-token]";',
    "/** A source's token: `wes1.<tenantId>.<sourceId>.<secret>`. */",
    'export const SOURCE_TOKEN_VERSION = "wes1";',
    '      const enrolTargets = { qrId: "enrol-qr", secretId: "enrol-secret" };'
  ];

  test.each(notSecrets)("does not flag %s", (line) => {
    expect(scanLineForHardcodedSecret(line)).toBeNull();
  });

  // Each line has the look of one exclusion and must still fire.
  const secrets: [string, string][] = [
    ['secretId: "00000000-0000-1000-a000-000000000000",', "secretId"],
    ['secretId: "correct-horse-battery-staple",', "secretId"],
    ['DB_PASSWORD_VERSION = "abc1";', "DB_PASSWORD_VERSION"],
    ['SOURCE_TOKEN_VERSION = "hunter2";', "SOURCE_TOKEN_VERSION"],
    ['adminPassword: "admin_password",', "adminPassword"],
    ['adminPassword1: "admin_password1",', "adminPassword1"],
    ['password123: "password123",', "password123"],
    ['apiKeys: "api_keys",', "apiKeys"],
    ['const clientSecret = "client_secret";', "clientSecret"],
    ['const api_token = "api_token";', "api_token"],
    ['apiTokenField: "xYzAbCdEfGhIjKlMnOp",', "apiTokenField"],
    [
      'const tokenPath = "/calendar/ical/private-9f3c2ab1/basic.ics";',
      "tokenPath"
    ],
    ['const SMTP_PASSWORD = "k9<Tz>4!xQw";', "SMTP_PASSWORD"],
    ['token: "sk_live_51H8x<tenantId>",', "token"],
    ['const apiKey: ApiKey = "prod:hunter";', "ApiKey"],
    ['const apiSecret: TokenJob = "prod:hunter";', "TokenJob"],
    [
      'DB_PASSWORD_ROLE_NAME = "drill_app_role_password";',
      "DB_PASSWORD_ROLE_NAME"
    ],
    [
      'CHANNEL_SECRET_PREFIX = "channel_secret:v1:9f3c2ab1";',
      "CHANNEL_SECRET_PREFIX"
    ],
    ['const password = "[redactedhunter]";', "password"],
    ['password: "true\'Xy9$kq",', "password"]
  ];

  test.each(secrets)("still flags %s", (line, name) => {
    expect(scanLineForHardcodedSecret(line)).toBe(name);
  });

  test("an excluded first entry does not hide a second one", () => {
    expect(
      scanLineForHardcodedSecret(
        '{ secretId: "enrol-secret", apiKey: "aaaa-1111" }'
      )
    ).toBe("apiKey");
  });

  test("the scanned files of this repository have no finding", async () => {
    const result = await checkNoHardcodedSecret();

    expect(result.evidence).not.toContain("Suspicious literal");
    expect(result.status).toBe("pass");
    // It reads every tracked source file, which is slow on a busy server.
  }, 300_000);
});

// Every fixture is assembled from parts, so that no line of this file looks like
// a credential to the history scanner.
const FAKE = ["hunter2", "real", "value"].join("-");
const quoted = (text: string) => `"${text}"`;

/** Runs the check over a throwaway repository holding exactly `files`. */
async function scanRepository(files: Record<string, string>) {
  const root = await mkdtemp(path.join(tmpdir(), "secret-scan-"));

  try {
    for (const [file, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), content);
    }

    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "-A"], { cwd: root });

    return await checkNoHardcodedSecret(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("the files the hardcoded secret check reads", () => {
  test.each([
    "src/top.ts",
    "src/top.astro",
    "src/top.mjs",
    "scripts/top.ts",
    "scripts/top.mjs",
    "src/a/b/deep.ts",
    "scripts/lib/deep.ts"
  ])("reads %s", async (file) => {
    const result = await scanRepository({
      [file]: `const apiKey = ${quoted(FAKE)};\n`
    });

    expect(result.status).toBe("fail");
    expect(result.evidence).toContain(`${file}:1`);
    expect(result.evidence).not.toContain(FAKE);
  });

  test("reads a quoted key of package.json", async () => {
    const result = await scanRepository({
      "package.json": `{\n  ${quoted("password")}: ${quoted(FAKE)}\n}\n`
    });

    expect(result.evidence).toContain("package.json:2");
  });

  test("a reviewed fixture is accepted only in its own file", async () => {
    const line = `const APP_PASSWORD = ${quoted("drill_app_role_password")};\n`;

    expect(
      (await scanRepository({ "scripts/restore-drill.ts": line })).status
    ).toBe("pass");
    expect((await scanRepository({ "scripts/other.ts": line })).status).toBe(
      "fail"
    );
  });
});

describe("hardcoded secret shapes beyond a plain assignment", () => {
  const flagged: [string, string][] = [
    [`const apiKey: string = ${quoted(FAKE)};`, "apiKey"],
    [`  clientSecret?: string | null = ${quoted(FAKE)};`, "clientSecret"],
    [`  ${quoted("password")}: ${quoted(FAKE)},`, "password"],
    [`  ${quoted("x-api-key")}: ${quoted(FAKE)},`, "x-api-key"],
    [`headers[${quoted("x-auth-token")}] = ${quoted(FAKE)};`, "x-auth-token"]
  ];

  test.each(flagged)("flags %s", (line, name) => {
    expect(scanLineForHardcodedSecret(line)).toBe(name);
  });

  const notSecrets = [
    `  const field = visible ? ${quoted("password")} : ${quoted("text-input")};`,
    `export const TOKEN_SWEEP_LOCK_NAME = ${quoted("social-publishing:token-refresh")};`,
    `const TOKENS_FILE = ${quoted("src/styles/tokens.css")};`,
    `export const RUNNER_SECRET_FILE_END = ${quoted("# END GENERATED: job-only secret files")};`,
    "      `    JOB_SECRET_REQUIRED=" + quoted("${names.join(' ')}") + "`,"
  ];

  const more = [
    `export const CHANNEL_SECRET_READER_ROLE = ${quoted("awcms_channel_secret_reader")};`,
    `const GENERIC_TOKEN_MESSAGE = ${quoted("This link is invalid or has expired.")};`,
    `const DUMMY_PASSWORD_HASH = ${quoted("$argon2id$v=19$" + "abc")};`,
    ` * (\`buildTokenHttp\`: \`safeFetch\`, no redirects)`
  ];

  test.each([...notSecrets, ...more])("does not flag %s", (line) => {
    expect(scanLineForHardcodedSecret(line)).toBeNull();
  });

  test.each([
    [`const SMTP_PASSWORD_MESSAGE = ${quoted(FAKE)};`, "SMTP_PASSWORD_MESSAGE"],
    [`const DB_PASSWORD_ROLE = ${quoted(FAKE)};`, "DB_PASSWORD_ROLE"],
    [`TOKEN_LOCK_NAME = ${quoted(FAKE)};`, "TOKEN_LOCK_NAME"],
    [`const TOKENS_FILE = ${quoted(FAKE)};`, "TOKENS_FILE"],
    [`SECRET_FILE_END = ${quoted(FAKE)};`, "SECRET_FILE_END"],
    [`const apiSecret = ${quoted("${" + FAKE)};`, "apiSecret"]
  ])("still flags %s", (line, name) => {
    expect(scanLineForHardcodedSecret(line)).toBe(name);
  });

  test("flags a literal wrapped to the next line", () => {
    for (const head of [
      "const apiKey =",
      "  clientSecret:",
      `  ${quoted("password")}:`,
      "const authToken: string ="
    ]) {
      const source = `// intro\n${head}\n    ${quoted(FAKE)};\n`;

      expect(
        scanSourceForHardcodedSecrets(source).map((hit) => hit.line)
      ).toEqual([2]);
    }
  });

  test("ignores a wrapped value that is read from the environment", () => {
    const source = `const apiKey =\n  ${quoted("a")} + process.env.KEY;\n`;

    expect(scanSourceForHardcodedSecrets(source)).toEqual([]);
  });
});

describe("hardcoded secret exclusions do not hide a literal", () => {
  const shell = (value: string) =>
    "const run = `JOB_PASSWORD=" + quoted(value) + "`;";

  test.each([
    ["a literal suffix", "${p}-" + FAKE],
    ["a literal fallback", "${x ?? '" + FAKE + "'}"],
    ["an unclosed interpolation", "${" + "hunter2"]
  ])("flags an interpolation with %s", (_label, value) => {
    const source = shell(value);

    expect(scanSourceForHardcodedSecrets(source)).toHaveLength(1);
  });

  test("a stray backtick in a comment exempts nothing", () => {
    const line = `// a \` mark, password: ${quoted("${p} " + FAKE)}`;

    expect(scanLineForHardcodedSecret(line)).toBe("password");
  });

  test("reads a literal nested in an excluded quoted-key value", () => {
    const line =
      `  ${quoted("x-auth-token")}: \`\${sign({ secret: ` +
      `${quoted(FAKE)} })}\``;

    expect(scanLineForHardcodedSecret(line)).toBe("secret");
  });

  test("keeps a first-line finding when the next line reads the environment", () => {
    const source =
      `const apiKey = ${quoted(FAKE)}, authToken =\n` +
      `  ${quoted("a")} + process.env.KEY;\n`;

    expect(scanSourceForHardcodedSecrets(source)).toEqual([
      { line: 1, name: "apiKey" }
    ]);
  });

  test("a reviewed fixture must end at its own closing quote", () => {
    const value = "drill_app_role_password" + "'" + FAKE;

    expect(
      scanLineForHardcodedSecret(
        `const APP_PASSWORD = ${quoted(value)};`,
        "scripts/restore-drill.ts"
      )
    ).toBe("APP_PASSWORD");
  });
});
