/**
 * ADR-0174 slice S3 (Issue #1473), the parts that need no database:
 *
 *   - the scope allow-list rule (audit L4), the bounded configuration values
 *     and the attempt cap that covers a refresh window;
 *   - the composition: no refresher is registered today, a connector that
 *     declares no allow-list is refused, and each connector's HTTP is keyed by
 *     its own breaker family;
 *   - the provider HTTP status class counter on the token jobs' HTTP
 *     (`provider_call_http_class_total`, Issue #1412): a closed class, the
 *     provider family only, nothing from the response on a label;
 *   - the start-up refusals of the REAL entry point, in a child process: a
 *     login configured next to another database login is refused BEFORE
 *     anything connects, even while nothing is composed; an invalid window is
 *     refused; and with nothing to do the job does nothing;
 *   - the exit code.
 *
 * The state machine and the swap on a real login as the role are
 * `tests/integration/social-token-refresh.integration.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { createInMemoryMetricsPort } from "../src/lib/observability/in-memory-metrics-port";
import {
  resetMetricsPortForTests,
  setMetricsPort
} from "../src/lib/observability/metrics-port";
import {
  DEFAULT_REFRESH_RETRY_SECONDS,
  DEFAULT_REFRESH_WINDOW_SECONDS,
  MAX_REFRESH_RETRY_SECONDS,
  MAX_REFRESH_WINDOW_SECONDS,
  MIN_REFRESH_RETRY_SECONDS,
  MIN_REFRESH_WINDOW_SECONDS,
  MAX_DECLARED_FAILURE_CODES,
  MAX_REFRESH_CALLS_PER_LEASE,
  REFRESH_CALL_DEADLINE_MS,
  REFRESH_LEASE_MARGIN_SECONDS,
  RESERVED_REFRESH_FAILURE_CODES,
  auditedFailureCode,
  checkRefreshScopes,
  failureCodesProblem,
  maxRefreshFailures,
  parseBoundedSeconds,
  refreshLeaseSeconds
} from "../src/modules/channel-accounts/domain/channel-token-refresh";
import { sqlstateOf } from "../src/modules/channel-accounts/application/token-refresh-run";
import { REFRESH_LEASE_SECONDS } from "../src/modules/channel-accounts/domain/channel-accounts-constants";
import type { ChannelTokenRefresher } from "../src/modules/channel-accounts/domain/channel-token-refresh";
import {
  SOCIAL_TOKEN_CALL_TIMEOUT_MS,
  withStatusClassMetric
} from "../src/modules/social-publishing/infrastructure/social-token-http";
import {
  TOKEN_REFRESHER_FACTORIES,
  composeTokenRefreshers,
  resolveRefreshPolicy,
  type TokenRefresherFactory
} from "../src/modules/social-publishing/infrastructure/social-token-refreshers";
import { tokenRefreshExitCode } from "../scripts/social-publishing-token-refresh";

afterEach(() => resetMetricsPortForTests());

describe("the scope allow-list (audit L4)", () => {
  const allowed = ["a", "b", "c"];

  test("a grant inside the list, with no reported scopes, is fine", () => {
    expect(checkRefreshScopes(allowed, ["a", "b"], null)).toEqual({ ok: true });
  });

  test("a scope outside the list is refused before the call, whatever is reported", () => {
    expect(checkRefreshScopes(allowed, ["a", "ads"], null)).toEqual({
      ok: false,
      code: "SCOPE_NOT_ALLOWED"
    });
    expect(checkRefreshScopes(allowed, ["a", "ads"], ["a", "ads"])).toEqual({
      ok: false,
      code: "SCOPE_NOT_ALLOWED"
    });
  });

  test("an empty allow-list admits nothing", () => {
    expect(checkRefreshScopes([], ["a"], null)).toEqual({
      ok: false,
      code: "SCOPE_NOT_ALLOWED"
    });
  });

  test("a wider reported set is WIDENED even when the extra scope is on the list", () => {
    expect(checkRefreshScopes(allowed, ["a"], ["a", "b"])).toEqual({
      ok: false,
      code: "SCOPE_WIDENED"
    });
  });

  test("a narrower reported set is REDUCED", () => {
    expect(checkRefreshScopes(allowed, ["a", "b"], ["a"])).toEqual({
      ok: false,
      code: "SCOPE_REDUCED"
    });
  });

  test("order and repeats carry no meaning", () => {
    expect(checkRefreshScopes(allowed, ["a", "b"], ["b", "a", "a"])).toEqual({
      ok: true
    });
  });
});

describe("the bounded values", () => {
  test("a whole number inside the bounds, else null", () => {
    expect(parseBoundedSeconds("14", 1, 180)).toBe(14);
    expect(parseBoundedSeconds(" 14 ", 1, 180)).toBe(14);
    for (const bad of ["0", "181", "1.5", "-3", "1e2", "", "abc", "0x10"]) {
      expect(parseBoundedSeconds(bad, 1, 180), bad).toBeNull();
    }

    expect(parseBoundedSeconds(undefined, 1, 180)).toBeNull();
  });

  test("the attempt cap covers the whole window, never below five; seven days with a refresh token (ADR-0205)", () => {
    expect(maxRefreshFailures(14 * 86_400, 3600)).toBe(336);
    expect(maxRefreshFailures(600, 120)).toBe(5);
    expect(maxRefreshFailures(60, 3600)).toBe(5);
    expect(maxRefreshFailures(3600, 3600, true)).toBe(7 * 24);
    expect(maxRefreshFailures(14 * 86_400, 3600, true)).toBe(336);
    // Seven days at the shortest interval; a cap of a thousand would end a
    // grant after 17 hours there.
    expect(maxRefreshFailures(1800, 60, true)).toBe(10_080);
    expect(maxRefreshFailures(180 * 86_400, 60)).toBe(10_080);
  });

  test("the policy defaults to the owner's initial values (Q7) and refuses a value outside its bounds", () => {
    expect(resolveRefreshPolicy({})).toEqual({
      policy: {
        windowSeconds: DEFAULT_REFRESH_WINDOW_SECONDS,
        retrySeconds: DEFAULT_REFRESH_RETRY_SECONDS
      },
      problems: []
    });
    expect(DEFAULT_REFRESH_WINDOW_SECONDS).toBe(14 * 86_400);
    expect(DEFAULT_REFRESH_RETRY_SECONDS).toBe(3600);
    expect(
      resolveRefreshPolicy({
        SOCIAL_TOKEN_REFRESH_WINDOW_DAYS: "7",
        SOCIAL_TOKEN_REFRESH_RETRY_MINUTES: "30"
      })
    ).toEqual({
      policy: { windowSeconds: 7 * 86_400, retrySeconds: 1800 },
      problems: []
    });

    const bad = resolveRefreshPolicy({
      SOCIAL_TOKEN_REFRESH_WINDOW_DAYS: "0",
      SOCIAL_TOKEN_REFRESH_RETRY_MINUTES: "500"
    });

    expect(bad.problems).toHaveLength(2);
    expect(bad.problems.join(" ")).toContain(
      "SOCIAL_TOKEN_REFRESH_WINDOW_DAYS"
    );
    expect(bad.problems.join(" ")).toContain(
      "SOCIAL_TOKEN_REFRESH_RETRY_MINUTES"
    );
  });
});

describe("the declared failure vocabulary (issue #1778, audit L3)", () => {
  test("a sound vocabulary is accepted; an empty, malformed, oversized or reserved one is refused", () => {
    expect(failureCodesProblem(["INVALID_GRANT", "PROVIDER_DOWN"])).toBeNull();
    expect(failureCodesProblem(undefined)).not.toBeNull();
    expect(failureCodesProblem([])).not.toBeNull();
    // The shape of the audit policy: upper case, digits and underscore, 2..64.
    for (const bad of ["lower", "A", "1ABC", "HAS SPACE", "A".repeat(65), ""]) {
      expect(failureCodesProblem([bad]), bad).not.toBeNull();
    }

    expect(
      failureCodesProblem(
        Array.from(
          { length: MAX_DECLARED_FAILURE_CODES + 1 },
          (_, i) => `CODE_${i}`
        )
      )
    ).not.toBeNull();

    for (const reserved of RESERVED_REFRESH_FAILURE_CODES) {
      expect(failureCodesProblem([reserved]), reserved).toContain(reserved);
    }
  });

  test("only a declared code is audited; anything else, a token-shaped one included, becomes REFRESH_CODE_UNDECLARED", () => {
    const declared = ["INVALID_GRANT", "PROVIDER_DOWN"];

    expect(auditedFailureCode(declared, "INVALID_GRANT")).toBe("INVALID_GRANT");
    expect(auditedFailureCode(declared, "EAAGTOKENFRAGMENT0123")).toBe(
      "REFRESH_CODE_UNDECLARED"
    );
    expect(auditedFailureCode(declared, "invalid_grant")).toBe(
      "REFRESH_CODE_UNDECLARED"
    );
    expect(auditedFailureCode(declared, "")).toBe("REFRESH_CODE_UNDECLARED");
    expect(auditedFailureCode(declared, 42)).toBe("REFRESH_CODE_UNDECLARED");
    expect(auditedFailureCode(declared, null)).toBe("REFRESH_CODE_UNDECLARED");
    expect(auditedFailureCode([], "INVALID_GRANT")).toBe(
      "REFRESH_CODE_UNDECLARED"
    );
  });
});

describe("the time of an attempt against its lease (issue #1778, audit L5)", () => {
  test("the lease outlives every call of the attempt plus the margin", () => {
    const worstCaseMs = MAX_REFRESH_CALLS_PER_LEASE * REFRESH_CALL_DEADLINE_MS;

    expect(MAX_REFRESH_CALLS_PER_LEASE).toBe(2);
    expect(refreshLeaseSeconds() * 1000).toBeGreaterThanOrEqual(
      worstCaseMs + REFRESH_LEASE_MARGIN_SECONDS * 1000
    );

    for (const deadline of [50, 1_000, 15_000, REFRESH_CALL_DEADLINE_MS]) {
      expect(
        refreshLeaseSeconds(deadline) * 1000,
        String(deadline)
      ).toBeGreaterThanOrEqual(
        MAX_REFRESH_CALLS_PER_LEASE * deadline +
          REFRESH_LEASE_MARGIN_SECONDS * 1000
      );
    }
  });

  test("the old 30 s lease did NOT cover two 15 s calls; the new one does with margin", () => {
    expect(
      MAX_REFRESH_CALLS_PER_LEASE * SOCIAL_TOKEN_CALL_TIMEOUT_MS
    ).toBeGreaterThanOrEqual(REFRESH_LEASE_SECONDS * 1000);
    // A literal margin, not the constant under test: a constant lowered to
    // zero must not pass its own test.
    expect(refreshLeaseSeconds() * 1000).toBeGreaterThanOrEqual(
      MAX_REFRESH_CALLS_PER_LEASE * SOCIAL_TOKEN_CALL_TIMEOUT_MS + 90_000
    );
    expect(REFRESH_LEASE_MARGIN_SECONDS).toBeGreaterThanOrEqual(90);
  });

  test("issue #1825 (L-b): the margin covers the worst case WITH room, not exactly (30 s + 2 calls + 30 s, and 30 s for the pool)", () => {
    // The lease-and-decrypt transaction and the swap transaction can each run
    // to the 30 s `transaction_timeout`; the calls take their deadline each.
    // The first margin (60 s) summed to exactly 100 s and left nothing for a
    // pooled connection to wait.
    const TRANSACTION_TIMEOUT_MS = 30_000;
    const worstCaseMs =
      2 * TRANSACTION_TIMEOUT_MS +
      MAX_REFRESH_CALLS_PER_LEASE * REFRESH_CALL_DEADLINE_MS;

    expect(worstCaseMs).toBe(100_000);
    expect(refreshLeaseSeconds() * 1000).toBeGreaterThanOrEqual(
      worstCaseMs + 30_000
    );
  });

  test("the per-call deadline is above the transport timeout, and the lease is inside the guard's two hours", () => {
    expect(REFRESH_CALL_DEADLINE_MS).toBeGreaterThan(
      SOCIAL_TOKEN_CALL_TIMEOUT_MS
    );
    expect(refreshLeaseSeconds()).toBeLessThan(2 * 60 * 60);
  });
});

describe("the SQLSTATE of an error (issue #1778, audit L6)", () => {
  test("a five-character SQLSTATE in errno is kept; everything else is `none`, never text", () => {
    expect(sqlstateOf({ errno: "23514", message: "token EAAG" })).toBe("23514");
    expect(sqlstateOf({ errno: "42P01" })).toBe("42P01");

    for (const other of [
      new Error("boom EAAGTOKEN"),
      { errno: "23514 and a token" },
      { errno: 23514 },
      { errno: "abc12" },
      { code: "23514" },
      "23514",
      null,
      undefined
    ]) {
      expect(sqlstateOf(other)).toBe("none");
    }
  });
});

describe("the composition", () => {
  const refresher = (
    allowedScopes: readonly string[]
  ): ChannelTokenRefresher => ({
    provider: "youtube",
    allowedScopes,
    failureCodes: ["X_X"],
    rotatesRefreshToken: false,
    async refresh() {
      return {
        outcome: "failed",
        code: "X_X",
        permanent: true,
        unknown: false
      };
    }
  });
  const http = (() => {
    throw new Error("not called");
  }) as never;

  test("the one registered factory (Instagram, Issue #1147) composes nothing while its switch is off", () => {
    expect(TOKEN_REFRESHER_FACTORIES.map((f) => f.provider)).toEqual([
      "instagram"
    ]);
    expect(composeTokenRefreshers(() => http, {})).toEqual({
      refreshers: [],
      refused: []
    });
  });

  test("a factory is given HTTP keyed by its own breaker family and its env", () => {
    const seen: string[] = [];
    const factory: TokenRefresherFactory = {
      provider: "youtube",
      compose(_http, env) {
        seen.push(String(env.MARKER));

        return { refresher: refresher(["a"]) };
      }
    };
    const keys: string[] = [];
    const composed = composeTokenRefreshers(
      (key) => {
        keys.push(key);

        return http;
      },
      { MARKER: "m" } as NodeJS.ProcessEnv,
      [factory]
    );

    expect(keys).toEqual(["social-refresh-youtube"]);
    expect(seen).toEqual(["m"]);
    expect(composed.refreshers.map((r) => r.provider)).toEqual(["youtube"]);
    expect(composed.refused).toEqual([]);
  });

  test("a refresher with no scope allow-list is refused, never composed", () => {
    const composed = composeTokenRefreshers(() => http, {}, [
      { provider: "youtube", compose: () => ({ refresher: refresher([]) }) }
    ]);

    expect(composed.refreshers).toEqual([]);
    expect(composed.refused).toHaveLength(1);
    expect(composed.refused[0]).toContain("scope allow-list");
  });

  test("a refresher whose window or retry lies outside the bounds is refused at composition (audit L4 of PR #1777)", () => {
    const withTiming = (timing: {
      windowSeconds?: number;
      retrySeconds?: number;
    }) =>
      composeTokenRefreshers(() => http, {}, [
        {
          provider: "youtube",
          compose: () => ({ refresher: { ...refresher(["a"]), ...timing } })
        }
      ]);

    // Inside the bounds, at both edges: composed.
    for (const timing of [
      {},
      { windowSeconds: MIN_REFRESH_WINDOW_SECONDS },
      { windowSeconds: MAX_REFRESH_WINDOW_SECONDS },
      { retrySeconds: MIN_REFRESH_RETRY_SECONDS },
      { retrySeconds: MAX_REFRESH_RETRY_SECONDS }
    ]) {
      expect(withTiming(timing).refreshers).toHaveLength(1);
      expect(withTiming(timing).refused).toEqual([]);
    }

    // Outside, not an integer, or not a finite number: refused, never composed.
    // A retry past two hours would make the lease the guard caps at two hours
    // unwritable, so a failed refresh would never back off or be counted.
    for (const timing of [
      { retrySeconds: MAX_REFRESH_RETRY_SECONDS + 1 },
      { retrySeconds: MIN_REFRESH_RETRY_SECONDS - 1 },
      { retrySeconds: 0 },
      { retrySeconds: -5 },
      { retrySeconds: 90.5 },
      { retrySeconds: Number.NaN },
      { retrySeconds: Number.POSITIVE_INFINITY },
      { windowSeconds: MAX_REFRESH_WINDOW_SECONDS + 1 },
      { windowSeconds: MIN_REFRESH_WINDOW_SECONDS - 1 },
      { windowSeconds: 0 },
      { windowSeconds: Number.NaN }
    ]) {
      const composed = withTiming(timing);

      expect(composed.refreshers).toEqual([]);
      expect(composed.refused).toHaveLength(1);
      expect(composed.refused[0]).toMatch(/youtube: .*(window|retry)/);
    }
  });

  test("a refresher with no, malformed or reserved failure codes is refused, never composed (issue #1778, L3)", () => {
    const withCodes = (failureCodes: readonly string[] | undefined) =>
      composeTokenRefreshers(() => http, {}, [
        {
          provider: "youtube",
          compose: () => ({
            refresher: { ...refresher(["a"]), failureCodes } as never
          })
        }
      ]);

    expect(withCodes(["PROVIDER_DOWN"]).refreshers).toHaveLength(1);

    for (const bad of [
      undefined,
      [],
      ["lower"],
      ["EXPIRY_OUT_OF_BOUNDS"],
      ["REFRESH_CODE_UNDECLARED"]
    ]) {
      const composed = withCodes(bad as never);

      expect(composed.refreshers, JSON.stringify(bad)).toEqual([]);
      expect(composed.refused).toHaveLength(1);
      expect(composed.refused[0]).toMatch(/^youtube: /);
    }
  });

  test("a factory's refusal is carried with its provider, and a switched-off one is silent", () => {
    const composed = composeTokenRefreshers(() => http, {}, [
      { provider: "tiktok", compose: () => ({ refused: "not ready" }) },
      { provider: "youtube", compose: () => null }
    ]);

    expect(composed).toEqual({
      refreshers: [],
      refused: ["tiktok: not ready"]
    });
  });
});

describe("provider_call_http_class_total on the token jobs' HTTP", () => {
  const answer = (status: number) =>
    (async () => ({
      ok: true,
      response: new Response("{}", { status })
    })) as never;

  test("an answered request counts its closed class under the provider family only", async () => {
    const port = createInMemoryMetricsPort();

    setMetricsPort(port);

    for (const status of [503, 429, 404, 200, 302]) {
      await withStatusClassMetric(answer(status), "social-refresh-youtube")(
        "https://example.test/token",
        {
          method: "POST",
          body: "grant_type=refresh_token&refresh_token=SECRETVALUE"
        }
      );
    }

    const counters = port.getSnapshot().counters;

    expect(counters).toEqual({
      "provider_call_http_class_total{provider=social-refresh-youtube,statusClass=5xx}": 1,
      "provider_call_http_class_total{provider=social-refresh-youtube,statusClass=429}": 1,
      "provider_call_http_class_total{provider=social-refresh-youtube,statusClass=4xx}": 1
    });
    expect(JSON.stringify(counters)).not.toContain("SECRETVALUE");
  });

  test("a request that never got an answer counts nothing, and the result passes through unchanged", async () => {
    const port = createInMemoryMetricsPort();

    setMetricsPort(port);

    const refusal = { ok: false, reason: "request_failed" } as const;
    const result = await withStatusClassMetric(
      (async () => refusal) as never,
      "social-refresh-youtube"
    )("https://example.test/token");

    expect(result).toBe(refusal);
    expect(port.getSnapshot().counters).toEqual({});
  });
});

describe("the exit code", () => {
  const totals = {
    attempted: 0,
    refreshed: 0,
    failed: 0,
    reauthorisationRequired: 0,
    leaseLost: 0,
    providersSkipped: 0,
    errors: 0
  };
  const summary = (extra: Partial<typeof totals>, failedTenants = 0) => ({
    tenants: 1,
    failedTenants,
    totals: { ...totals, ...extra },
    expiry: new Map(),
    probeFailures: 0
  });

  test("provider refusals, ended grants and skipped providers are ordinary outcomes", () => {
    expect(
      tokenRefreshExitCode(
        summary({
          attempted: 5,
          failed: 2,
          reauthorisationRequired: 1,
          leaseLost: 1,
          providersSkipped: 1
        }),
        0
      )
    ).toBe(0);
  });

  test("a failed expiry probe is not an ordinary outcome: monitoring is blind", () => {
    expect(tokenRefreshExitCode({ ...summary({}), probeFailures: 1 }, 0)).toBe(
      1
    );
  });

  test("an unexpected error, a failed tenant or a refused connector is not", () => {
    expect(tokenRefreshExitCode(summary({ errors: 1 }), 0)).toBe(1);
    expect(tokenRefreshExitCode(summary({}, 1), 0)).toBe(1);
    expect(tokenRefreshExitCode(summary({}), 1)).toBe(1);
  });
});

const CLOSED = "127.0.0.1:1";
const SECRET_VALUE = "fixture-secret-value-s3-1473";

function run(env: Record<string, string>) {
  const result = Bun.spawnSync(
    ["bun", "scripts/social-publishing-token-refresh.ts"],
    {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        APP_ENV: "test",
        ...env
      },
      stdout: "pipe",
      stderr: "pipe"
    }
  );

  return {
    code: result.exitCode,
    output: `${result.stdout.toString()}${result.stderr.toString()}`
  };
}

describe("social-publishing:token-refresh, the real entry point", () => {
  for (const name of [
    "DATABASE_URL",
    "WORKER_DATABASE_URL",
    "SETUP_DATABASE_URL",
    "SOCIAL_PUBLISHING_DATABASE_URL",
    "TELEGRAM_ENGAGEMENT_DATABASE_URL"
  ]) {
    test(`refuses ${name} next to its own login before connecting`, () => {
      const { code, output } = run({
        SOCIAL_PUBLISHING_ENABLED: "true",
        SOCIAL_TOKEN_DATABASE_URL: `postgres://awcms_social_token:${SECRET_VALUE}@${CLOSED}/awcms`,
        [name]: `postgres://someone:${SECRET_VALUE}@${CLOSED}/awcms`
      });

      expect(code, output).toBe(1);
      expect(output).toContain("social-publishing:token-refresh REFUSED");
      expect(output).toContain("refuses to run with another database login");
      expect(output).toContain(name);
      expect(output).not.toContain(SECRET_VALUE);
    }, 30_000);
  }

  test("refuses a window or a retry interval outside its bounds", () => {
    const { code, output } = run({
      SOCIAL_PUBLISHING_ENABLED: "true",
      SOCIAL_TOKEN_REFRESH_WINDOW_DAYS: "0",
      SOCIAL_TOKEN_REFRESH_RETRY_MINUTES: "9999"
    });

    expect(code, output).toBe(1);
    expect(output).toContain("SOCIAL_TOKEN_REFRESH_WINDOW_DAYS must be");
    expect(output).toContain("SOCIAL_TOKEN_REFRESH_RETRY_MINUTES must be");
  }, 30_000);

  test("does nothing, and opens no connection, while the module is off or no refresher is composed", () => {
    const off = run({
      [`DATABASE_URL`]: `postgres://someone:x@${CLOSED}/awcms`
    });
    const idle = run({
      SOCIAL_PUBLISHING_ENABLED: "true",
      SOCIAL_TOKEN_DATABASE_URL: `postgres://awcms_social_token:x@${CLOSED}/awcms`
    });

    expect(off.code, off.output).toBe(0);
    expect(off.output).toContain("SOCIAL_PUBLISHING_ENABLED is not true");
    expect(idle.code, idle.output).toBe(0);
    expect(idle.output).toContain("no refresher is composed");
  }, 30_000);
});

describe("social-publishing:token-refresh through the injection seam (issue #1778, audit L7)", () => {
  const runEntry = (env: Record<string, string>) => {
    const result = Bun.spawnSync(
      ["bun", "tests/fixtures/social-token-refresh-entry.ts"],
      {
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? "",
          APP_ENV: "test",
          SOCIAL_PUBLISHING_ENABLED: "true",
          ...env
        },
        stdout: "pipe",
        stderr: "pipe"
      }
    );

    return {
      code: result.exitCode,
      output: `${result.stdout.toString()}${result.stderr.toString()}`
    };
  };

  test("with a connector composed the run goes PAST the 'no refresher' skip and is refused at the connection, not skipped", () => {
    const { code, output } = runEntry({
      SOCIAL_TOKEN_DATABASE_URL: `postgres://awcms_social_token:${SECRET_VALUE}@${CLOSED}/awcms`
    });

    expect(code, output).toBe(1);
    expect(output).toContain("social-publishing:token-refresh REFUSED");
    expect(output).not.toContain("no refresher is composed");
    expect(output).not.toContain(SECRET_VALUE);
  }, 30_000);

  test("with no token login at all the composed run is refused for the missing login", () => {
    const { code, output } = runEntry({});

    expect(code, output).toBe(1);
    expect(output).toContain("social-publishing:token-refresh REFUSED");
    expect(output).toContain("SOCIAL_TOKEN_DATABASE_URL is required");
  }, 30_000);

  test("the seam is an argument: nothing in the environment turns a connector on in the real script", () => {
    const { code, output } = run({
      SOCIAL_PUBLISHING_ENABLED: "true",
      SOCIAL_TOKEN_DATABASE_URL: `postgres://awcms_social_token:x@${CLOSED}/awcms`,
      SOCIAL_TOKEN_REFRESH_FACTORIES: "youtube",
      TOKEN_REFRESH_SEAM: "youtube"
    });

    expect(code, output).toBe(0);
    expect(output).toContain("no refresher is composed");
  }, 30_000);
});
