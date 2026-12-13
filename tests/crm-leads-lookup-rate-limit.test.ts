/**
 * Per-principal budget of the lead contact lookup
 * (`POST /api/v1/crm-leads/leads/lookup`, issue #1992). No database.
 *
 * The lookup is an exact keyed-hash match, so without a budget one credential
 * could test any number of contact values and use the answer as a membership
 * oracle. Proven here: the budget is spent at maxAttempts + 1 with a
 * `Retry-After`, it is counted per principal and per tenant, and the route
 * reaches the limiter before it reaches the directory.
 */
import { readFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { resetRateLimitForTests } from "../src/lib/security/rate-limit";
import {
  LOOKUP_RATE_LIMIT,
  lookupRateLimit
} from "../src/modules/crm-leads/application/lookup-rate-limit";

describe("lookupRateLimit: a budget per authenticated principal", () => {
  beforeEach(() => resetRateLimitForTests());
  afterEach(() => resetRateLimitForTests());

  async function spend(tenant: string, user: string, times: number) {
    let last: Response | null = null;

    for (let i = 0; i < times; i += 1) {
      last = await lookupRateLimit(tenant, user);
    }

    return last;
  }

  test("the budget is spent at maxAttempts + 1, with a Retry-After", async () => {
    expect(await spend("t1", "u1", LOOKUP_RATE_LIMIT.maxAttempts)).toBeNull();

    const refused = await lookupRateLimit("t1", "u1");

    expect(refused?.status).toBe(429);
    expect(Number(refused!.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(((await refused!.json()) as any).error.code).toBe("RATE_LIMITED");
  });

  test("another principal and another tenant have their own budget", async () => {
    await spend("t1", "u1", LOOKUP_RATE_LIMIT.maxAttempts + 1);

    expect(await lookupRateLimit("t1", "u2")).toBeNull();
    expect(await lookupRateLimit("t2", "u1")).toBeNull();
  });

  test("the budget is 60 per minute", () => {
    expect(LOOKUP_RATE_LIMIT).toEqual({ maxAttempts: 60, windowMs: 60_000 });
  });
});

describe("the lookup route", () => {
  const source = readFileSync(
    "src/pages/api/v1/crm-leads/leads/lookup.ts",
    "utf8"
  );

  test("takes the budget from the authenticated context, not the tenant header", () => {
    expect(source).toContain("context.auth.context.tenantId");
    expect(source).toContain("context.auth.context.tenantUserId");
    expect(source).not.toMatch(/x-awcms-tenant-id/i);
  });

  test("reaches the limiter before the directory lookup", () => {
    const limiterAt = source.indexOf("lookupRateLimit(");
    const lookupAt = source.indexOf("lookupByContact(");

    expect(limiterAt).toBeGreaterThan(-1);
    expect(lookupAt).toBeGreaterThan(limiterAt);
  });
});
