/**
 * The generic topbar-indicator poller (Issue #1782): the rules that decide what
 * it may call and what it will believe, as pure functions, plus the contracts
 * that keep it from becoming a way around authorization.
 *
 * The count endpoint authorizes its own caller; the poller's job is to be a
 * well-behaved, tamper-tolerant display of what that endpoint answers. DOM
 * wiring is exercised in CI (the axe and 360 px sweeps render the shell).
 */
import { describe, expect, test } from "bun:test";

import {
  formatIndicatorCount,
  indicatorAccessibleName,
  isCountPathAllowed,
  isTerminalStatus,
  nextPollDelay,
  parseIndicatorCount,
  TOPBAR_INDICATOR_COUNT_CAP,
  TOPBAR_INDICATOR_INTERVAL_MS,
  TOPBAR_INDICATOR_MAX_BACKOFF_MS
} from "../src/lib/ui/admin-topbar-indicators";
import { TOPBAR_INDICATOR_COUNT_PATH_PATTERN } from "../src/modules/module-management/domain/topbar-indicators";

describe("which path the poller may call", () => {
  test("only a same-origin /api/v1 path", () => {
    expect(isCountPathAllowed("/api/v1/inbox/unread-count")).toBe(true);
    for (const path of [
      undefined,
      "",
      "https://evil.example/api/v1/x",
      "//evil.example/api/v1/x",
      "/api/v1/x?y=1",
      "/api/v1/../admin",
      "/admin/inbox",
      "/api/v2/x",
      "javascript:alert(1)"
    ]) {
      expect(isCountPathAllowed(path), String(path)).toBe(false);
    }
  });

  test("the browser pattern and the build-gate pattern accept exactly the same paths", () => {
    for (const path of [
      "/api/v1/a",
      "/api/v1/a/b-c_d",
      "/api/v1/A",
      "/api/v1",
      "/api/v1/a b",
      "/api/v1/a/",
      "/api/v1/é"
    ]) {
      expect(isCountPathAllowed(path), path).toBe(
        TOPBAR_INDICATOR_COUNT_PATH_PATTERN.test(path)
      );
    }
  });
});

describe("what the poller believes", () => {
  test("only data.count, a non-negative safe integer", () => {
    expect(parseIndicatorCount({ success: true, data: { count: 0 } })).toBe(0);
    expect(parseIndicatorCount({ data: { count: 7, other: "x" } })).toBe(7);

    for (const body of [
      null,
      undefined,
      "7",
      7,
      [],
      {},
      { data: null },
      { data: 5 },
      { data: {} },
      { data: { count: "5" } },
      { data: { count: -1 } },
      { data: { count: 1.5 } },
      { data: { count: Number.NaN } },
      { data: { count: Number.POSITIVE_INFINITY } },
      { data: { count: Number.MAX_SAFE_INTEGER + 2 } },
      { count: 5 }
    ]) {
      expect(parseIndicatorCount(body), JSON.stringify(body)).toBeNull();
    }
  });
});

describe("what the badge says", () => {
  test("nothing at zero, the number up to the cap, then 99+", () => {
    expect(formatIndicatorCount(0)).toBe("");
    expect(formatIndicatorCount(-3)).toBe("");
    expect(formatIndicatorCount(1)).toBe("1");
    expect(formatIndicatorCount(TOPBAR_INDICATOR_COUNT_CAP)).toBe("99");
    expect(formatIndicatorCount(TOPBAR_INDICATOR_COUNT_CAP + 1)).toBe("99+");
    expect(formatIndicatorCount(12345)).toBe("99+");
  });

  test("the accessible name carries the full number, so the state is never colour-only", () => {
    expect(indicatorAccessibleName("Unread messages", 0)).toBe(
      "Unread messages"
    );
    expect(indicatorAccessibleName("Unread messages", 250)).toBe(
      "Unread messages: 250"
    );
  });
});

describe("how politely it polls", () => {
  test("the base interval, doubling per failure, capped", () => {
    expect(nextPollDelay(0)).toBe(TOPBAR_INDICATOR_INTERVAL_MS);
    expect(nextPollDelay(1)).toBe(TOPBAR_INDICATOR_INTERVAL_MS * 2);
    expect(nextPollDelay(2)).toBe(TOPBAR_INDICATOR_INTERVAL_MS * 4);
    expect(nextPollDelay(50)).toBe(TOPBAR_INDICATOR_MAX_BACKOFF_MS);
  });

  test("401, 403 and 404 end polling; other statuses retry", () => {
    for (const status of [401, 403, 404]) {
      expect(isTerminalStatus(status)).toBe(true);
    }
    for (const status of [200, 204, 400, 408, 429, 500, 502, 503]) {
      expect(isTerminalStatus(status)).toBe(false);
    }
  });
});

describe("the poller stays inside the application", () => {
  const strip = (source: string) =>
    source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

  test("it fetches only the validated count path, same-origin, with no body and no beacon", async () => {
    const code = strip(
      await Bun.file("src/lib/ui/admin-topbar-indicators.ts").text()
    );

    expect([...code.matchAll(/\bfetch\s*\(/g)]).toHaveLength(1);
    expect(code).toContain('credentials: "same-origin"');
    expect(code).toContain('method: "GET"');
    expect(code).not.toMatch(/XMLHttpRequest|sendBeacon|WebSocket|EventSource/);
    expect(code).not.toMatch(/localStorage|sessionStorage|document\.cookie/);
    // The path is validated before any request is made.
    expect(code).toMatch(/if \(!isCountPathAllowed\(path\)\)\s*\{\s*return;/);
  });

  test("the shell draws only the composed indicators and loads the poller through its existing script", async () => {
    const layout = await Bun.file("src/layouts/AdminLayout.astro").text();

    expect(layout).toContain("composeTopbarIndicators(listModules()");
    expect(layout).toContain("grantedPermissionKeys: ssr.permissions");
    expect(layout).toContain("topbarIndicators.map(");
    expect(layout).toContain(
      'import { initAdminTopbarIndicators } from "../lib/ui/admin-topbar-indicators"'
    );
    expect(layout).toContain("initAdminTopbarIndicators();");
    expect(layout).not.toMatch(/sikesra/i);
  });
});
