/**
 * ADR-0193 step 1: pins WHERE the factories charge, and the 429 contract ratchet.
 * The ordering is the security argument (ADR section 5), so it is pinned at source.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";

import {
  FACTORY_RATE_LIMITED,
  RATE_LIMITED,
  discoverRouteHandlers,
  reaches
} from "../scripts/lib/route-handler-graph";

const ROOT = path.resolve(import.meta.dir, "..");
const source = readFileSync(
  path.join(ROOT, "src/modules/_shared/tenant-route.ts"),
  "utf8"
);

describe("defineTenantRoute charges after authorization and before the handler", () => {
  const body = source.slice(
    source.indexOf("export function defineTenantRoute<")
  );
  const allowed = body.indexOf("const auth = selectAnyAllowed(results)");
  const denied = body.indexOf("return auth.denied");
  const charge = body.indexOf("chargeFactoryRouteRateLimit(");
  const held = body.indexOf("return heldPrepareRefusal;", charge);
  const handler = body.indexOf("return config.handler({");

  test("a denied request returns before the charge (it never consumes budget)", () => {
    expect(denied).toBeGreaterThan(allowed);
    expect(charge).toBeGreaterThan(denied);
  });

  test("the charge precedes the handler and the idempotency work inside it", () => {
    expect(charge).toBeLessThan(handler);
    expect(held).toBeGreaterThan(charge);
  });

  test("the second pass of outside work does not charge again", () => {
    expect(body.slice(charge - 200, charge)).toContain("proof === undefined");
  });

  test("the principal is never the token or its hash", () => {
    const call = body.slice(charge, charge + 900);
    expect(call).not.toContain('principal: { kind: "user", id: tokenHash');
    expect(call).toContain("auth.context.tenantUserId");
  });
});

test("all three factories carry the step and the rateLimit config type", () => {
  expect(source.match(/chargeFactoryRouteRateLimit\(/g)?.length).toBe(3);
  expect(source.match(/rateLimit\?: RouteRateLimitConfig;/g)?.length).toBe(3);
});

test("the walker treats the factory as a boundary, not as a limiter helper", () => {
  const handler = discoverRouteHandlers(ROOT).find(
    (h) =>
      h.method === "POST" &&
      reaches(FACTORY_RATE_LIMITED, h.file, "POST") &&
      !reaches(RATE_LIMITED, h.file, "POST")
  );
  expect(handler).toBeDefined();
});

describe("429 contract ratchet for factory-limited operations (migration plan step 3)", () => {
  // Operations whose handler is limited ONLY by the factory and whose OpenAPI
  // response set lacks 429, measured when step 1 landed. The factory refuses
  // nothing in report mode, so this is not yet a claim the contract is wrong;
  // it must only go DOWN, to zero, before any class is promoted to enforce.
  const CEILING = 249;

  test("the count of factory-limited operations without 429 never grows", () => {
    const bundle = parse(
      readFileSync(
        path.join(ROOT, "openapi/awcms-public-api.openapi.yaml"),
        "utf8"
      )
    ) as any;
    const missing: string[] = [];

    for (const h of discoverRouteHandlers(ROOT)) {
      const op = bundle.paths?.[h.template]?.[h.method.toLowerCase()];
      if (!op) continue;
      if (
        reaches(FACTORY_RATE_LIMITED, h.file, h.method) &&
        !reaches(RATE_LIMITED, h.file, h.method) &&
        !op.responses?.["429"]
      ) {
        missing.push(h.key);
      }
    }

    expect(missing.length).toBeLessThanOrEqual(CEILING);
  }, 60_000);
});
