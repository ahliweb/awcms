/**
 * ADR-0193 migration step 4, wave 3a (the access-control family): the
 * hand-rolled routes that now reach the limiter, pinned at source (DB-free).
 * The behavior through the real handlers (machine credentials, budgets,
 * unchanged answers) is in
 * `tests/integration/route-rate-limit-step4-wave3a.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { extractMachineWritePostures } from "../scripts/lib/machine-write-posture-gate";
import {
  FACTORY_CHARGED,
  FACTORY_COSTLY_WRITE,
  FACTORY_RATE_LIMITED,
  reaches
} from "../scripts/lib/route-handler-graph";

const ROOT = path.resolve(import.meta.dir, "..");
const API = path.join(ROOT, "src/pages/api/v1");
const read = (relative: string) =>
  readFileSync(path.join(ROOT, relative), "utf8");

type RateClass = "write" | "sensitive_write";

/**
 * [file under src/pages/api/v1, method, class]. Revocation and containment are
 * `write` (owner decision on #2173); a route that confers a grant, or can lift
 * a restriction, is `sensitive_write`.
 */
const WRITES: ReadonlyArray<readonly [string, string, RateClass]> = [
  ["abac/policies/index.ts", "POST", "write"],
  ["abac/policies/[id].ts", "PATCH", "sensitive_write"],
  ["access/assignments.ts", "POST", "sensitive_write"],
  ["access/assignments.ts", "DELETE", "write"],
  ["access/policies/index.ts", "POST", "write"],
  ["access/policies/[id].ts", "PUT", "sensitive_write"],
  ["access/policies/[id]/disable.ts", "POST", "sensitive_write"],
  ["access/policies/[id]/enable.ts", "POST", "write"],
  ["access/policies/simulate.ts", "POST", "write"],
  ["identity/business-scope/assignments/index.ts", "POST", "sensitive_write"],
  ["identity/business-scope/assignments/[id]/revoke.ts", "POST", "write"],
  ["identity/business-scope/exceptions/index.ts", "POST", "write"],
  [
    "identity/business-scope/exceptions/[id]/approve.ts",
    "POST",
    "sensitive_write"
  ],
  ["identity/business-scope/exceptions/[id]/reject.ts", "POST", "write"],
  ["identity/business-scope/exceptions/[id]/revoke.ts", "POST", "write"],
  ["roles/index.ts", "POST", "write"],
  ["roles/[id].ts", "PATCH", "write"],
  ["roles/[id].ts", "DELETE", "write"],
  ["roles/[id]/permissions.ts", "POST", "sensitive_write"],
  ["roles/[id]/permissions.ts", "DELETE", "write"],
  ["roles/[id]/restore.ts", "POST", "sensitive_write"],
  ["users/[id].ts", "PATCH", "write"]
];

/** The migrated read handlers: not charged, and they keep read-only machine access. */
const READS: ReadonlyArray<readonly [string, string]> = [
  ["abac/policies/index.ts", "GET"],
  ["access/modules.ts", "GET"],
  ["access/policies/index.ts", "GET"],
  ["access/policies/[id].ts", "GET"],
  ["identity/business-scope/assignments/index.ts", "GET"],
  ["identity/business-scope/conflicts/index.ts", "GET"],
  ["identity/business-scope/exceptions/index.ts", "GET"],
  ["roles/index.ts", "GET"],
  ["users/index.ts", "GET"]
];

const FILES = [
  ...new Set([...WRITES.map(([f]) => f), ...READS.map(([f]) => f)])
];

/**
 * The machine-write posture a route file declares for the exported handler
 * `method` (issue #2184), read by the same lexer `api:tenant-route:check` uses.
 */
function declaredPosture(file: string, method: string): string | undefined {
  const source = read(`src/pages/api/v1/${file}`);
  const route = extractMachineWritePostures(file, source).routes.find((r) =>
    r.where.endsWith(`(${method})`)
  );

  if (!route) throw new Error(`no ${method} route in ${file}`);

  return route.declaration?.kind;
}

describe("the wave 3a write routes reach a limiter, with the class the ADR assigns", () => {
  for (const [file, method, rateClass] of WRITES) {
    test(`${method} ${file} is limited as ${rateClass}`, () => {
      const full = path.join(API, file);

      expect(reaches(FACTORY_RATE_LIMITED, full, method)).toBe(true);
      expect(reaches(FACTORY_CHARGED, full, method)).toBe(true);
      expect(reaches(FACTORY_COSTLY_WRITE, full, method)).toBe(false);
    });
  }

  test("no wave 3a file opens its own tenant transaction any more", () => {
    for (const file of FILES) {
      expect(read(`src/pages/api/v1/${file}`)).not.toMatch(
        /\bwithTenant(OrThrow)?\s*[<(]/
      );
    }
  });

  test("the sensitive_write routes declare it, and the others keep the method default", () => {
    for (const file of FILES) {
      const source = read(`src/pages/api/v1/${file}`);
      const sensitiveHandlers = WRITES.filter(
        ([f, , c]) => f === file && c === "sensitive_write"
      ).length;
      const declared = source.match(
        /rateLimit:\s*\{\s*class:\s*"sensitive_write"/g
      );

      expect(declared?.length ?? 0).toBe(sensitiveHandlers);
      expect(source).not.toMatch(/rateLimit:\s*\{\s*optOut/);
      expect(source).not.toMatch(/rateLimit:\s*\{\s*class:\s*"costly_write"/);
    }
  });

  test("the read handlers are not charged", () => {
    for (const [file, method] of READS) {
      expect(reaches(FACTORY_CHARGED, path.join(API, file), method)).toBe(
        false
      );
    }
  });
});

describe("machine credentials: every migrated write route refuses them at the guard (#2184)", () => {
  for (const [file, method] of WRITES) {
    test(`${method} ${file} declares machineWrite: "refuse"`, () => {
      expect(declaredPosture(file, method)).toBe("refuse");
    });
  }

  for (const [file, method] of READS) {
    test(`${method} ${file} declares nothing: a read-only credential may still read`, () => {
      expect(declaredPosture(file, method)).toBeUndefined();
    });
  }

  test("no migrated file keeps a handler-level machine refusal: the guard owns it", () => {
    for (const file of FILES) {
      expect(read(`src/pages/api/v1/${file}`)).not.toContain(
        "refuseMachineWrite"
      );
    }
  });
});

describe("what stays as it was", () => {
  test("access/evaluate.ts stays hand-rolled: it has no permission guard and its machine behavior must not move", () => {
    const source = read("src/pages/api/v1/access/evaluate.ts");

    expect(source).not.toMatch(
      /defineTenantRoute|defineSelfServiceTenantRoute/
    );

    const ledger = read("scripts/tenant-route-factory-check.ts");

    expect(ledger).toContain('"src/pages/api/v1/access/evaluate.ts"');
  });

  test("every policy write refreshes the local policy cache inside the handler", () => {
    for (const file of [
      "abac/policies/index.ts",
      "abac/policies/[id].ts",
      "access/policies/index.ts",
      "access/policies/[id].ts",
      "access/policies/[id]/disable.ts",
      "access/policies/[id]/enable.ts"
    ]) {
      expect(read(`src/pages/api/v1/${file}`)).toContain(
        "invalidatePolicyCache("
      );
    }
  });

  test("the self-assignment and granter-bound refusals are still caught inside the transaction, so their audit rows commit", () => {
    const source = read("src/pages/api/v1/access/assignments.ts");

    expect(source).toContain("SelfAssignmentError");
    expect(source).toContain("RoleNotWithinHoldingsError");
  });

  test("the exception approval keeps its second, rule-named gate through the chokepoint", () => {
    const source = read(
      "src/pages/api/v1/identity/business-scope/exceptions/[id]/approve.ts"
    );

    expect(source.match(/authorizeInTransaction\(/g)?.length).toBe(1);
  });
});
