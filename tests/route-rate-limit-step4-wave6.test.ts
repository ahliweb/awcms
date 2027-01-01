/**
 * ADR-0193 migration step 4, wave 6 (the workflow routes): the hand-rolled
 * routes that now reach the limiter, pinned at source (DB-free). The behavior
 * through the real handlers is in
 * `tests/integration/route-rate-limit-step4-wave6.integration.test.ts`.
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

/** Factory writes: file, method, class. */
const WRITES: ReadonlyArray<readonly [string, string, RateClass]> = [
  ["definitions/index.ts", "POST", "write"],
  ["definitions/[id].ts", "PUT", "write"],
  ["definitions/[id].ts", "DELETE", "write"],
  ["definitions/[id]/new-version.ts", "POST", "write"],
  ["definitions/[id]/publish.ts", "POST", "write"],
  ["definitions/[id]/retire.ts", "POST", "write"],
  ["delegations/index.ts", "POST", "sensitive_write"],
  ["delegations/[id]/revoke.ts", "POST", "write"],
  ["instances/[id]/cancel.ts", "POST", "write"],
  ["tasks/[id]/reassign.ts", "POST", "sensitive_write"]
];

/** A read guard on a POST: limited as a write, no machine posture. */
const DRY_RUN = "definitions/[id]/validate.ts";

const READS: ReadonlyArray<readonly [string, string]> = [
  ["definitions/index.ts", "GET"],
  ["definitions/[id].ts", "GET"],
  ["delegations/index.ts", "GET"],
  ["instances/[id].ts", "GET"],
  ["tasks/index.ts", "GET"]
];

/** The guard reads the task row first, so these use the helper. */
const HELPER: ReadonlyArray<readonly [string, RateClass]> = [
  ["tasks/[id]/decisions.ts", "write"],
  ["tasks/[id]/force-decision.ts", "sensitive_write"]
];

const FILES = [
  ...new Set([...WRITES.map(([f]) => f), ...READS.map(([f]) => f), DRY_RUN])
];

const source = (file: string) => read(`src/pages/api/v1/workflows/${file}`);
const full = (file: string) => path.join(API, "workflows", file);
const postureOf = (file: string, method: string) =>
  extractMachineWritePostures(file, source(file)).routes.find((route) =>
    route.where.endsWith(`(${method})`)
  );

describe("the wave 6 write routes reach a limiter", () => {
  for (const [file, method] of [
    ...WRITES,
    [DRY_RUN, "POST"] as const,
    ...HELPER.map(([f]) => [f, "POST"] as const)
  ]) {
    test(`${method} ${file} is limited`, () => {
      expect(reaches(FACTORY_RATE_LIMITED, full(file), method)).toBe(true);
      expect(reaches(FACTORY_COSTLY_WRITE, full(file), method)).toBe(false);
    });
  }

  test("sensitive_write is declared exactly where a seat or quorum changes", () => {
    const declared = /rateLimit:\s*\{\s*class:\s*"sensitive_write"/g;

    for (const file of [...FILES, ...HELPER.map(([f]) => f)]) {
      const expected = [
        ...WRITES.filter(([f]) => f === file).map(([, , c]) => c),
        ...HELPER.filter(([f]) => f === file).map(([, c]) => c)
      ].filter((c) => c === "sensitive_write").length;

      expect(`${file}: ${source(file).match(declared)?.length ?? 0}`).toBe(
        `${file}: ${expected}`
      );
    }
  });

  test("the factory files open no transaction of their own", () => {
    expect(FILES).toHaveLength(12);

    for (const file of FILES) {
      expect(source(file)).not.toMatch(/\bwithTenant(OrThrow)?\s*[<(]/);
    }
  });

  test("the read handlers are not charged", () => {
    for (const [file, method] of READS) {
      expect(reaches(FACTORY_CHARGED, full(file), method)).toBe(false);
    }
  });
});

describe("machine callers", () => {
  test("every factory write states its posture at the guard", () => {
    for (const [file, method] of WRITES) {
      expect(postureOf(file, method)?.declaration?.kind).toBe("refuse");
    }
  });

  test("the reads and the dry run declare nothing", () => {
    for (const [file, method] of [...READS, [DRY_RUN, "POST"] as const]) {
      expect(postureOf(file, method)).toBeDefined();
      expect(postureOf(file, method)?.declaration).toBeUndefined();
    }
  });
});

describe("what stays as it was", () => {
  test("only the two helper routes are left on the ratchet ledger", () => {
    const ledger = read("scripts/tenant-route-factory-check.ts");

    for (const file of FILES) {
      expect(ledger).not.toContain(`"src/pages/api/v1/workflows/${file}"`);
    }

    for (const [file] of HELPER) {
      expect(ledger).toContain(`"src/pages/api/v1/workflows/${file}"`);
    }
  });

  test("the idempotency scopes and audit rows are kept", () => {
    const scopes: ReadonlyArray<readonly [string, string]> = [
      ["definitions/[id].ts", '"workflow_definition_delete"'],
      ["definitions/[id]/publish.ts", '"workflow_definition_publish"'],
      ["definitions/[id]/retire.ts", '"workflow_definition_retire"'],
      ["delegations/index.ts", '"workflow_delegation_create"'],
      ["delegations/[id]/revoke.ts", '"workflow_delegation_revoke"'],
      ["instances/[id]/cancel.ts", '"workflow_instance_cancel"'],
      ["tasks/[id]/reassign.ts", '"workflow_task_reassign"'],
      ["tasks/[id]/decisions.ts", '"workflow_task_decision"'],
      ["tasks/[id]/force-decision.ts", '"workflow_task_force_decision"']
    ];

    for (const [file, scope] of scopes) {
      expect(source(file)).toContain(scope);
      expect(source(file)).toContain("findIdempotencyRecord(");
      expect(source(file)).toContain("saveIdempotencyRecord(");
      expect(source(file)).toContain("recordAuditEvent(");
    }
  });
});
