/**
 * ADR-0193 step 1: the default per-principal route rate limit, DB-free.
 * The factory wiring is pinned at source in `route-rate-limit-factory-wiring.test.ts`.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import {
  getMetricsPort,
  resetMetricsPortForTests,
  setMetricsPort,
  type MetricLabels
} from "../src/lib/observability/metrics-port";
import {
  checkSharedRateLimit,
  resetRateLimitForTests
} from "../src/lib/security/rate-limit";
import {
  applyRouteRateLimit,
  chargeFactoryRouteRateLimit,
  checkRouteRateLimit,
  principalFromAuth,
  readEffectiveRouteRateLimitSettings,
  readRouteRateLimitSettings,
  setRouteRateLimitFenceGapForTests,
  resolveRouteRateClass,
  routeRateLimitBudgetProblems,
  routeRateLimitKey,
  parseStrictIsoDate,
  type RouteRateLimitDeps,
  type RouteRateLimitInput,
  type RouteRateLimitSettings
} from "../src/modules/_shared/route-rate-limit";

const TX = {
  savepoint: async (callback: (sp: unknown) => Promise<unknown>) => callback(TX)
} as unknown as Bun.TransactionSQL;
const failingClient = {
  async send(): Promise<unknown> {
    throw new Error("redis down");
  }
};

function settings(
  overrides: Partial<RouteRateLimitSettings> = {}
): RouteRateLimitSettings {
  return { ...readRouteRateLimitSettings({}), ...overrides };
}

/** A shared-limiter `check` over a chosen (failing or absent) Redis client. */
function checkOver(
  client: typeof failingClient | null
): RouteRateLimitDeps["check"] {
  return (key, config, now, options) =>
    checkSharedRateLimit(key, config, now, { ...options, client });
}

function input(
  overrides: Partial<RouteRateLimitInput> = {}
): RouteRateLimitInput {
  return {
    tenantId: "t1",
    principal: { kind: "user", id: "11111111-aaaa" },
    class: "write",
    method: "POST",
    routeTemplate: "/api/v1/things",
    clientIp: "203.0.113.9",
    tx: TX,
    ...overrides
  };
}

let counts: Array<{ labels: MetricLabels; value: number }> = [];

beforeEach(() => {
  resetRateLimitForTests();
  counts = [];
  resetMetricsPortForTests();
  setMetricsPort({
    incrementCounter(name, labels, value) {
      if (name === "route_rate_limit_decisions_total") {
        counts.push({ labels, value });
      }
    },
    observeHistogram() {},
    setGauge() {}
  });
});

describe("settings", () => {
  test("defaults are the owner-accepted starting budgets, in report mode", () => {
    const s = readRouteRateLimitSettings({});
    expect(s.mode).toBe("report");
    expect(s.windowSec).toBe(60);
    expect(s.budgets).toEqual({
      write: 120,
      sensitive_write: 20,
      costly_write: 10,
      heavy_read: 30,
      machine_bulk: 600
    });
  });

  test("a typo in the mode reads as report (refuses nothing)", () => {
    expect(
      readRouteRateLimitSettings({ ROUTE_RATE_LIMIT_MODE: "enfroce" }).mode
    ).toBe("report");
    expect(
      readRouteRateLimitSettings({ ROUTE_RATE_LIMIT_MODE: "enforce" }).mode
    ).toBe("enforce");
  });

  test("a costly ceiling above the write ceiling is a problem", () => {
    const s = readRouteRateLimitSettings({ ROUTE_WRITE_RATE_LIMIT_MAX: "5" });
    expect(routeRateLimitBudgetProblems(s).length).toBe(2);
    expect(
      routeRateLimitBudgetProblems(readRouteRateLimitSettings({}))
    ).toEqual([]);
  });
});

describe("runtime fence", () => {
  test("enforce is clamped to report while the 429 gap is open, and passes when it is closed", () => {
    const env = { ROUTE_RATE_LIMIT_MODE: "enforce" };
    expect(readRouteRateLimitSettings(env).mode).toBe("enforce");
    try {
      setRouteRateLimitFenceGapForTests(3);
      expect(readEffectiveRouteRateLimitSettings(env).mode).toBe("report");
      setRouteRateLimitFenceGapForTests(0);
      expect(readEffectiveRouteRateLimitSettings(env).mode).toBe("enforce");
    } finally {
      setRouteRateLimitFenceGapForTests(null);
    }
  });

  test("the committed gap is zero after ADR-0193 step 3, so the real fence is open to enforce", () => {
    expect(
      readEffectiveRouteRateLimitSettings({ ROUTE_RATE_LIMIT_MODE: "enforce" })
        .mode
    ).toBe("enforce");
  });
});

describe("class and key", () => {
  test("class derives from the method; GET is unlimited unless declared", () => {
    expect(resolveRouteRateClass({ method: "GET" })).toBeNull();
    expect(resolveRouteRateClass({ method: "POST" })).toBe("write");
    expect(
      resolveRouteRateClass({ method: "GET", declared: "heavy_read" })
    ).toBe("heavy_read");
    expect(
      resolveRouteRateClass({ method: "POST", declared: "costly_write" })
    ).toBe("costly_write");
  });

  test("a machine principal on a mutation is machine_bulk, keyed apart from a user", () => {
    expect(
      resolveRouteRateClass({ method: "POST", viaMachineCredential: true })
    ).toBe("machine_bulk");
    const base = { tenantId: "t1", method: "POST", routeTemplate: "/x" };
    const user = routeRateLimitKey({
      ...base,
      principal: { kind: "user", id: "p" },
      class: "write"
    });
    const machine = routeRateLimitKey({
      ...base,
      principal: { kind: "machine", id: "p" },
      class: "machine_bulk"
    });
    expect(user).not.toBe(machine);
  });

  test("the key is per class; only costly_write carries the route", () => {
    const base = {
      tenantId: "t1",
      principal: { kind: "user" as const, id: "p" },
      method: "POST"
    };
    const a = routeRateLimitKey({
      ...base,
      class: "write",
      routeTemplate: "/a"
    });
    const b = routeRateLimitKey({
      ...base,
      class: "write",
      routeTemplate: "/b"
    });
    const c = routeRateLimitKey({
      ...base,
      class: "costly_write",
      routeTemplate: "/a"
    });
    const d = routeRateLimitKey({
      ...base,
      class: "costly_write",
      routeTemplate: "/b"
    });
    expect(a).toBe(b);
    expect(c).not.toBe(d);
    expect(a).not.toBe(c);
    expect(a).not.toContain("203.0.113");
  });
});

describe("report mode", () => {
  test("never refuses, counts allowed_report_only", async () => {
    const deps: RouteRateLimitDeps = {
      settings: settings({ budgets: { ...settings().budgets, write: 2 } }),
      check: checkOver(null)
    };
    for (let i = 0; i < 5; i += 1) {
      expect(
        await applyRouteRateLimit(input(), { ...deps, now: 1_000 + i })
      ).toBeUndefined();
    }
    expect(
      counts.filter((c) => c.labels.outcome === "allowed_report_only").length
    ).toBe(3);
    expect(counts.some((c) => c.labels.outcome === "refused")).toBe(false);
  });

  test("a costly_write outage in report mode still serves the request", async () => {
    const response = await applyRouteRateLimit(
      input({ class: "costly_write" }),
      {
        settings: settings(),
        check: checkOver(failingClient)
      }
    );
    expect(response).toBeUndefined();
    expect(counts.map((c) => c.labels.outcome)).toEqual([
      "allowed_report_only"
    ]);
  });
});

describe("enforce mode", () => {
  const enforce = (write = 2) =>
    settings({ mode: "enforce", budgets: { ...settings().budgets, write } });

  test("an exhausted budget returns 429 with Retry-After and no principal or budget in the body", async () => {
    const deps: RouteRateLimitDeps = {
      settings: enforce(),
      check: checkOver(null),
      now: 5_000
    };
    expect(await applyRouteRateLimit(input(), deps)).toBeUndefined();
    expect(await applyRouteRateLimit(input(), deps)).toBeUndefined();
    const refused = await applyRouteRateLimit(input(), deps);
    expect(refused?.status).toBe(429);
    expect(Number(refused?.headers.get("Retry-After"))).toBeGreaterThan(0);
    const text = await refused!.text();
    expect(JSON.parse(text).error.code).toBe("RATE_LIMITED");
    expect(text).not.toContain("11111111");
    expect(text).not.toContain("route-default");
    expect(counts.some((c) => c.labels.outcome === "refused")).toBe(true);
  });

  test("another principal is not affected by the first one's exhaustion", async () => {
    const deps: RouteRateLimitDeps = {
      settings: enforce(1),
      check: checkOver(null),
      now: 5_000
    };
    await applyRouteRateLimit(input(), deps);
    expect((await applyRouteRateLimit(input(), deps))?.status).toBe(429);
    expect(
      await applyRouteRateLimit(
        input({ principal: { kind: "user", id: "other" } }),
        deps
      )
    ).toBeUndefined();
  });

  test("Redis down: write degrades to local, costly_write fails closed with 503", async () => {
    const deps: RouteRateLimitDeps = {
      settings: enforce(),
      check: checkOver(failingClient),
      now: 9_000
    };
    expect(await applyRouteRateLimit(input(), deps)).toBeUndefined();
    expect(counts.some((c) => c.labels.outcome === "degraded_local")).toBe(
      true
    );

    const closed = await applyRouteRateLimit(
      input({ class: "costly_write" }),
      deps
    );
    expect(closed?.status).toBe(503);
    expect(closed?.headers.get("Retry-After")).toBe("5");
    expect(((await closed!.json()) as any).error.code).toBe(
      "RATE_LIMIT_UNAVAILABLE"
    );
    expect(counts.some((c) => c.labels.outcome === "closed_unavailable")).toBe(
      true
    );
  });

  test("a sensitive_write refusal writes one audit event per principal per window; a plain write writes none", async () => {
    const audits: unknown[] = [];
    const seen = new Set<string>();
    const deps: RouteRateLimitDeps = {
      settings: enforce(1),
      check: checkOver(null),
      now: 7_000,
      firstInWindowShared: async (key) => !seen.has(key) && !!seen.add(key),
      recordAudit: (async (_tx: unknown, event: unknown) => {
        audits.push(event);
      }) as RouteRateLimitDeps["recordAudit"]
    };
    const sensitive = input({ class: "sensitive_write" });
    const tight: RouteRateLimitDeps = {
      ...deps,
      settings: settings({
        mode: "enforce",
        budgets: { ...settings().budgets, sensitive_write: 1 }
      })
    };
    await applyRouteRateLimit(sensitive, tight);
    expect((await applyRouteRateLimit(sensitive, tight))?.status).toBe(429);
    expect((await applyRouteRateLimit(sensitive, tight))?.status).toBe(429);
    expect(audits.length).toBe(1);
    expect(
      JSON.stringify((audits[0] as { attributes: unknown }).attributes)
    ).not.toContain("11111111-aaaa");

    audits.length = 0;
    await applyRouteRateLimit(input(), deps);
    expect((await applyRouteRateLimit(input(), deps))?.status).toBe(429);
    expect(audits.length).toBe(0);
  });
});

describe("factory wrapper", () => {
  const base = {
    request: new Request("https://x.test/api/v1/things/9", { method: "POST" }),
    routePattern: "/api/v1/things/[id]",
    clientAddress: "203.0.113.9",
    tenantId: "t1",
    tx: TX
  };
  const user = async () => ({ kind: "user" as const, id: "p" });

  test("an opt-out and an unlimited method never resolve a principal or touch the limiter", async () => {
    let resolved = 0;
    let calls = 0;
    const deps: RouteRateLimitDeps = {
      settings: settings({ mode: "enforce" }),
      check: async () => {
        calls += 1;
        return { allowed: true };
      }
    };
    const resolvePrincipal = async () => {
      resolved += 1;
      return { kind: "user" as const, id: "p" };
    };
    await chargeFactoryRouteRateLimit(
      { ...base, config: { optOut: "incident action" }, resolvePrincipal },
      deps
    );
    await chargeFactoryRouteRateLimit(
      {
        ...base,
        request: new Request("https://x.test/a"),
        config: undefined,
        resolvePrincipal
      },
      deps
    );
    expect([resolved, calls]).toEqual([0, 0]);
    await chargeFactoryRouteRateLimit(
      { ...base, config: undefined, resolvePrincipal },
      deps
    );
    expect([resolved, calls]).toEqual([1, 1]);
  });

  test("no principal (unauthenticated) means no charge", async () => {
    let calls = 0;
    await chargeFactoryRouteRateLimit(
      { ...base, config: undefined, resolvePrincipal: async () => null },
      { check: async () => ((calls += 1), { allowed: true }) }
    );
    expect(calls).toBe(0);
  });

  test("report mode never fails a request, even when the limiter or the principal lookup throws", async () => {
    const throwing: RouteRateLimitDeps = {
      settings: settings({ mode: "report" }),
      check: async () => {
        throw new Error("boom");
      }
    };
    expect(
      await chargeFactoryRouteRateLimit(
        { ...base, config: undefined, resolvePrincipal: user },
        throwing
      )
    ).toBeUndefined();
    expect(
      await chargeFactoryRouteRateLimit(
        {
          ...base,
          config: undefined,
          resolvePrincipal: async () => {
            throw new Error("db");
          }
        },
        throwing
      )
    ).toBeUndefined();
  });

  test("enforce mode: a throwing limiter fails closed only for costly_write", async () => {
    const throwing: RouteRateLimitDeps = {
      settings: settings({ mode: "enforce" }),
      check: async () => {
        throw new Error("boom");
      }
    };
    expect(
      await chargeFactoryRouteRateLimit(
        { ...base, config: undefined, resolvePrincipal: user },
        throwing
      )
    ).toBeUndefined();
    const closed = await chargeFactoryRouteRateLimit(
      { ...base, config: { class: "costly_write" }, resolvePrincipal: user },
      throwing
    );
    expect(closed?.status).toBe(503);
  });

  test("an identity principal is never written to the tenant-user audit column", async () => {
    const audits: any[] = [];
    const deps: RouteRateLimitDeps = {
      settings: settings({
        mode: "enforce",
        budgets: { ...settings().budgets, sensitive_write: 1 }
      }),
      check: checkOver(null),
      now: 4_000,
      firstInWindowShared: async () => true,
      recordAudit: (async (_tx: unknown, event: unknown) => {
        audits.push(event);
      }) as RouteRateLimitDeps["recordAudit"]
    };
    const request = input({
      class: "sensitive_write",
      principal: { kind: "identity", id: "idid-1234567" }
    });
    await applyRouteRateLimit(request, deps);
    await applyRouteRateLimit(request, deps);
    expect(audits[0].actorTenantUserId).toBeUndefined();
    expect(audits[0].attributes.principalKind).toBe("identity");
  });

  test("a failing audit insert does not change the 429 and runs in a savepoint", async () => {
    let savepoints = 0;
    const tx = {
      savepoint: async (cb: (sp: unknown) => Promise<unknown>) => {
        savepoints += 1;
        return cb(tx);
      }
    } as unknown as Bun.TransactionSQL;
    const deps: RouteRateLimitDeps = {
      settings: settings({
        mode: "enforce",
        budgets: { ...settings().budgets, sensitive_write: 1 }
      }),
      check: checkOver(null),
      now: 3_000,
      firstInWindowShared: async () => true,
      recordAudit: (async () => {
        throw new Error("insert failed");
      }) as RouteRateLimitDeps["recordAudit"]
    };
    const request = input({ class: "sensitive_write", tx });
    await applyRouteRateLimit(request, deps);
    expect((await applyRouteRateLimit(request, deps))?.status).toBe(429);
    expect(savepoints).toBe(1);
  });
});

describe("parseStrictIsoDate", () => {
  test("accepts a real calendar date and nothing looser", () => {
    expect(parseStrictIsoDate("2027-03-01")).toBe(Date.UTC(2027, 2, 1));
    for (const bad of [
      "2027",
      "soon",
      "2027-3-1",
      "2027-02-30",
      "2027-03-01T00:00:00Z",
      ""
    ]) {
      expect(parseStrictIsoDate(bad)).toBeNull();
    }
  });
});

test("metrics port restore", () => {
  expect(getMetricsPort()).toBeDefined();
});

describe("checkRouteRateLimit (hand-rolled routes, ADR-0193 step 4)", () => {
  const user = { context: { tenantUserId: "user-1", correlationId: "c-1" } };
  const base = {
    request: new Request("https://x.test/api/v1/reports/exports/trigger", {
      method: "POST"
    }),
    routePattern: "/api/v1/reports/exports/trigger",
    clientAddress: "203.0.113.9",
    tenantId: "t1",
    auth: user,
    tx: TX
  };

  test("the principal is the tenant user, or the machine credential id, never a token", () => {
    expect(principalFromAuth(user)).toEqual({ kind: "user", id: "user-1" });
    expect(
      principalFromAuth({
        context: {
          tenantUserId: "user-1",
          viaMachineCredential: true,
          machineCredentialId: "cred-9"
        }
      })
    ).toEqual({ kind: "machine", id: "cred-9" });
  });

  test("report mode counts what it would refuse and refuses nothing", async () => {
    const deps: RouteRateLimitDeps = {
      settings: settings({
        mode: "report",
        budgets: { ...settings().budgets, costly_write: 1 }
      })
    };
    const call = () =>
      checkRouteRateLimit(
        { ...base, rateLimit: { class: "costly_write" } },
        deps
      );

    expect(await call()).toBeUndefined();
    expect(await call()).toBeUndefined();
    expect(counts.map((c) => c.labels)).toEqual([
      { class: "costly_write", outcome: "allowed_report_only" }
    ]);
  });

  test("enforce mode refuses over budget with 429 and Retry-After, through the same key as a factory route", async () => {
    const keys: string[] = [];
    const deps: RouteRateLimitDeps = {
      settings: settings({
        mode: "enforce",
        budgets: { ...settings().budgets, costly_write: 1 }
      }),
      check: (key, config, now, options) => {
        keys.push(key);
        return checkSharedRateLimit(key, config, now, options);
      },
      firstInWindowShared: async () => false
    };
    const call = () =>
      checkRouteRateLimit(
        { ...base, rateLimit: { class: "costly_write" } },
        deps
      );

    expect(await call()).toBeUndefined();

    const refused = await call();

    expect(refused?.status).toBe(429);
    expect(Number(refused?.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await refused?.json()).toMatchObject({
      error: { code: "RATE_LIMITED" }
    });
    expect(keys[0]).toBe(
      routeRateLimitKey({
        tenantId: "t1",
        principal: { kind: "user", id: "user-1" },
        class: "costly_write",
        method: "POST",
        routeTemplate: "/api/v1/reports/exports/trigger"
      })
    );
  });

  test("costly_write fails closed with 503 when the shared limiter is down, a write degrades to local", async () => {
    const deps = (): RouteRateLimitDeps => ({
      settings: settings({ mode: "enforce" }),
      check: checkOver(failingClient)
    });
    const costly = await checkRouteRateLimit(
      { ...base, rateLimit: { class: "costly_write" } },
      deps()
    );
    const plain = await checkRouteRateLimit({ ...base }, deps());

    expect(costly?.status).toBe(503);
    expect(costly?.headers.get("Retry-After")).toBeTruthy();
    expect(plain).toBeUndefined();
  });

  test("an opt-out and an unlimited method do not charge", async () => {
    let calls = 0;
    const deps: RouteRateLimitDeps = {
      settings: settings({ mode: "enforce" }),
      check: async () => ((calls += 1), { allowed: true })
    };

    await checkRouteRateLimit(
      { ...base, rateLimit: { optOut: "a reason for the test" } },
      deps
    );
    await checkRouteRateLimit(
      { ...base, request: new Request("https://x.test/a") },
      deps
    );
    expect(calls).toBe(0);
  });
});
