/**
 * ADR-0193 migration step 4, wave 1: the hand-rolled write routes that now reach
 * the limiter, pinned at source (DB-free), plus the helper ledger gate in both
 * failure directions. The behavior through the real handlers is in
 * `tests/integration/route-rate-limit-step4-wave1.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  FACTORY_CHARGED,
  FACTORY_COSTLY_WRITE,
  FACTORY_RATE_LIMITED,
  reaches
} from "../scripts/lib/route-handler-graph";
import { evaluateRateLimitHelperLedger } from "../scripts/lib/route-rate-limit-gate";
import { ROUTE_RATE_LIMIT_HELPER_LEDGER } from "../scripts/lib/route-rate-limit-ledger";

const ROOT = path.resolve(import.meta.dir, "..");
const API = path.join(ROOT, "src/pages/api/v1");
const read = (relative: string) =>
  readFileSync(path.join(ROOT, relative), "utf8");

/** [file under src/pages/api/v1, method, class] of every route the wave limits. */
const WAVE: ReadonlyArray<
  readonly [string, string, "write" | "sensitive_write" | "costly_write"]
> = [
  ["reports/exports/index.ts", "POST", "write"],
  ["reports/exports/[id]/disable.ts", "POST", "write"],
  ["reports/projections/[key]/rebuild/index.ts", "POST", "costly_write"],
  ["reports/projections/[key]/rebuild/cancel.ts", "POST", "write"],
  ["reports/projections/[key]/reconcile.ts", "POST", "write"],
  ["site-search/index/rebuild.ts", "POST", "costly_write"],
  ["site-search/index/reconcile.ts", "POST", "write"],
  ["site-search/settings.ts", "PUT", "write"],
  ["email/announcements/index.ts", "POST", "costly_write"],
  ["auth/mfa/admin/reset.ts", "POST", "sensitive_write"],
  ["auth/sso-providers/index.ts", "POST", "sensitive_write"],
  ["auth/sso-providers/[id].ts", "PATCH", "sensitive_write"],
  ["auth/sso-providers/[id].ts", "DELETE", "write"],
  ["reports/exports/trigger.ts", "POST", "costly_write"]
];

describe("the wave routes reach a limiter, with the class the ADR assigns", () => {
  for (const [file, method, rateClass] of WAVE) {
    test(`${method} ${file} is limited as ${rateClass}`, () => {
      const full = path.join(API, file);

      expect(reaches(FACTORY_RATE_LIMITED, full, method)).toBe(true);
      expect(reaches(FACTORY_COSTLY_WRITE, full, method)).toBe(
        rateClass === "costly_write"
      );

      const declaresSensitive =
        /rateLimit:\s*\{\s*class:\s*"sensitive_write"/.test(
          read(`src/pages/api/v1/${file}`)
        );

      // A sensitive_write is declared per route; no other wave route is.
      if (file.startsWith("auth/sso-providers/[id]") && method === "DELETE") {
        expect(declaresSensitive).toBe(true); // the PATCH in the same file
      } else {
        expect(declaresSensitive).toBe(rateClass === "sensitive_write");
      }
    });
  }

  test("every wave route except the helper one is built by a charging factory", () => {
    for (const [file, method] of WAVE) {
      if (file === "reports/exports/trigger.ts") continue;

      expect(reaches(FACTORY_CHARGED, path.join(API, file), method)).toBe(true);
      expect(read(`src/pages/api/v1/${file}`)).not.toMatch(/\bwithTenant\(/);
    }
  });
});

describe("the export trigger charges through the helper at the factory's position", () => {
  const source = read("src/pages/api/v1/reports/exports/trigger.ts");
  const allowed = source.indexOf("if (!auth.allowed)");
  const charge = source.indexOf("checkRouteRateLimit({");
  const held = source.indexOf('held.kind === "refusal"', charge);
  const idempotency = source.indexOf("findIdempotencyRecord(", charge);

  test("after the permission decision, before the held input refusal and the idempotency lookup", () => {
    expect(allowed).toBeGreaterThan(-1);
    expect(charge).toBeGreaterThan(allowed);
    expect(held).toBeGreaterThan(charge);
    expect(idempotency).toBeGreaterThan(held);
  });

  test("it declares the class as a literal and names the caller's tenant and decision", () => {
    expect(source).toMatch(/rateLimit:\s*\{\s*class:\s*"costly_write"\s*\}/);
    expect(source).toContain("auth,");
  });
});

describe("the helper ledger gate fails in both directions", () => {
  const CALL = `
import { checkRouteRateLimit } from "../../_shared/route-rate-limit";
export const POST = async () => {
  const limited = await checkRouteRateLimit({ rateLimit: { class: "costly_write" } });
  return limited;
};
`;
  const entry = {
    issue: 1993,
    reason:
      "The route writes a file between two tenant transactions, a shape the factory does not express."
  };

  test("a call that is not in the ledger fails", () => {
    const result = evaluateRateLimitHelperLedger(
      [{ path: "src/pages/api/v1/x/index.ts", content: CALL }],
      {}
    );

    expect(result.unlisted).toEqual(["src/pages/api/v1/x/index.ts#POST"]);
  });

  test("a ledger entry whose call is gone is stale", () => {
    const result = evaluateRateLimitHelperLedger(
      [
        {
          path: "src/pages/api/v1/x/index.ts",
          content: "export const POST = 1;"
        }
      ],
      { "src/pages/api/v1/x/index.ts#POST": entry }
    );

    expect(result.stale).toEqual(["src/pages/api/v1/x/index.ts#POST"]);
  });

  test("a listed call passes, and a mention in a comment or a string is not a call", () => {
    const result = evaluateRateLimitHelperLedger(
      [
        { path: "src/pages/api/v1/x/index.ts", content: CALL },
        {
          path: "src/pages/api/v1/y/index.ts",
          content:
            '// checkRouteRateLimit( is the helper\nexport const GET = () => "checkRouteRateLimit(";'
        },
        {
          path: "src/modules/_shared/route-rate-limit.ts",
          content: "export async function checkRouteRateLimit(input) {}"
        }
      ],
      { "src/pages/api/v1/x/index.ts#POST": entry }
    );

    expect(result).toEqual({
      unlisted: [],
      stale: [],
      badEntry: [],
      unparseable: []
    });
  });

  test("an entry without an issue, or with a short or placeholder reason, is rejected", () => {
    const result = evaluateRateLimitHelperLedger([], {
      "a#POST": { issue: 0, reason: entry.reason },
      "b#POST": { issue: 1993, reason: "too short" },
      "c#POST": {
        issue: 1993,
        reason:
          "This is a temporary exception that will be removed soon enough."
      }
    });

    expect(result.badEntry.map((b) => b.key).sort()).toEqual([
      "a#POST",
      "b#POST",
      "c#POST"
    ]);
  });

  test("the committed ledger is exactly the routes that call the helper (checked for real by api:tenant-route:check)", () => {
    expect(Object.keys(ROUTE_RATE_LIMIT_HELPER_LEDGER)).toEqual([
      "src/pages/api/v1/reports/exports/trigger.ts#POST",
      "src/pages/api/v1/workflows/tasks/[id]/decisions.ts#POST",
      "src/pages/api/v1/workflows/tasks/[id]/force-decision.ts#POST",
      "src/pages/api/v1/domain-events/consumers/[name]/pause.ts#POST",
      "src/pages/api/v1/domain-events/consumers/[name]/resume.ts#POST",
      "src/pages/api/v1/domain-events/deliveries/[id]/replay.ts#POST",
      "src/pages/api/v1/tenant/domains/[id]/verify.ts#POST"
    ]);
  });
});
