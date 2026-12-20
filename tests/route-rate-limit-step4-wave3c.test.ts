/**
 * ADR-0193 migration step 4, wave 3c (the theming admin routes): the
 * hand-rolled routes that now reach the limiter, pinned at source (DB-free).
 * The behavior through the real handlers (machine credentials, budgets,
 * idempotency, unchanged answers) is in
 * `tests/integration/route-rate-limit-step4-wave3c.integration.test.ts`.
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

/**
 * Every write is the default `write` class: theming arranges what public pages
 * look like, confers no access, sends nothing and builds nothing. Retire and
 * rollback are containment and recovery (the owner decision of 2026-12-17), so
 * none is `sensitive_write`. `validate` is a read-only dry run on a POST, so
 * it takes the method default and declares no machine posture.
 */
const WRITES: ReadonlyArray<
  readonly [string, string, "refuse" | undefined, string[]]
> = [
  ["theming/draft.ts", "PUT", "refuse", ["update"]],
  ["theming/publish.ts", "POST", "refuse", ["publish"]],
  ["theming/retire.ts", "POST", "refuse", ["archive"]],
  ["theming/rollback.ts", "POST", "refuse", ["restore"]],
  ["theming/preview.ts", "POST", "refuse", ["create"]],
  ["theming/validate.ts", "POST", undefined, ["read"]]
];

const READS: ReadonlyArray<readonly [string, string]> = [
  ["theming/index.ts", "GET"]
];

const FILES = [
  ...new Set([...WRITES.map(([f]) => f), ...READS.map(([f]) => f)])
];

describe("the wave 3c write routes reach a limiter as the default write class", () => {
  for (const [file, method] of WRITES) {
    test(`${method} ${file} is limited`, () => {
      const full = path.join(API, file);

      expect(reaches(FACTORY_RATE_LIMITED, full, method)).toBe(true);
      expect(reaches(FACTORY_CHARGED, full, method)).toBe(true);
      expect(reaches(FACTORY_COSTLY_WRITE, full, method)).toBe(false);
    });
  }

  test("no wave 3c file opens its own tenant transaction any more", () => {
    for (const file of FILES) {
      expect(read(`src/pages/api/v1/${file}`)).not.toMatch(
        /\bwithTenant(OrThrow)?\s*[<(]/
      );
    }
  });

  test("none declares a class or an opt-out: the method default applies", () => {
    for (const file of FILES) {
      expect(read(`src/pages/api/v1/${file}`)).not.toMatch(/rateLimit:/);
    }
  });

  test("the read handler is not charged", () => {
    for (const [file, method] of READS) {
      expect(reaches(FACTORY_CHARGED, path.join(API, file), method)).toBe(
        false
      );
    }
  });
});

describe("machine credentials", () => {
  test("every write route states its posture at the guard", () => {
    for (const [file, method, posture, actions] of WRITES) {
      const source = read(`src/pages/api/v1/${file}`);
      const route = extractMachineWritePostures(file, source).routes.find((r) =>
        r.where.endsWith(`(${method})`)
      );

      expect(route).toBeDefined();
      expect(route?.guardActions).toEqual(actions);
      expect(route?.declaration?.kind).toBe(posture);
    }
  });

  test("the read handler declares nothing: a read-only credential may still read", () => {
    for (const [file, method] of READS) {
      const source = read(`src/pages/api/v1/${file}`);
      const route = extractMachineWritePostures(file, source).routes.find((r) =>
        r.where.endsWith(`(${method})`)
      );

      expect(route?.declaration).toBeUndefined();
    }
  });

  test("no handler-level machine refusal is left behind", () => {
    for (const file of FILES) {
      expect(read(`src/pages/api/v1/${file}`)).not.toContain(
        "refuseMachineWrite"
      );
    }
  });
});

describe("what stays as it was", () => {
  test("the migrated files are off the ratchet ledger", () => {
    const ledger = read("scripts/tenant-route-factory-check.ts");

    for (const file of FILES) {
      expect(ledger).not.toContain(`"src/pages/api/v1/${file}"`);
    }
  });

  test("the idempotency scopes, audit rows and cache purges of each write are kept", () => {
    for (const file of [
      "theming/draft.ts",
      "theming/publish.ts",
      "theming/retire.ts",
      "theming/rollback.ts"
    ]) {
      const source = read(`src/pages/api/v1/${file}`);

      expect(source).toContain("findIdempotencyRecord(");
      expect(source).toContain("saveIdempotencyRecord(");
      expect(source).toContain("recordAuditEvent(");
    }

    for (const file of ["theming/publish.ts", "theming/rollback.ts"]) {
      expect(read(`src/pages/api/v1/${file}`)).toContain(
        "enqueueModuleContentPurge("
      );
    }

    expect(read("src/pages/api/v1/theming/preview.ts")).toContain(
      "recordAuditEvent("
    );
  });

  test("every route that reads a body still holds its refusal until after the permission answer", () => {
    for (const file of [
      "theming/draft.ts",
      "theming/rollback.ts",
      "theming/preview.ts",
      "theming/validate.ts"
    ]) {
      expect(read(`src/pages/api/v1/${file}`)).toContain("prepare:");
    }
  });
});
