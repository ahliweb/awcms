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
  checkRefreshScopes,
  maxRefreshFailures,
  parseBoundedSeconds
} from "../src/modules/channel-accounts/domain/channel-token-refresh";
import type { ChannelTokenRefresher } from "../src/modules/channel-accounts/domain/channel-token-refresh";
import { withStatusClassMetric } from "../src/modules/social-publishing/infrastructure/social-token-http";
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

  test("the attempt cap covers the whole window, never below five, never above a thousand", () => {
    expect(maxRefreshFailures(14 * 86_400, 3600)).toBe(336);
    expect(maxRefreshFailures(600, 120)).toBe(5);
    expect(maxRefreshFailures(60, 3600)).toBe(5);
    expect(maxRefreshFailures(180 * 86_400, 60)).toBe(1000);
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

describe("the composition", () => {
  const refresher = (
    allowedScopes: readonly string[]
  ): ChannelTokenRefresher => ({
    provider: "youtube",
    allowedScopes,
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

  test("no refresher is registered by this slice: the composition is empty", () => {
    expect(TOKEN_REFRESHER_FACTORIES).toHaveLength(0);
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
    totals: { ...totals, ...extra }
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
