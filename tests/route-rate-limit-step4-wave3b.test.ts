/**
 * ADR-0193 migration step 4, wave 3b (the news-portal admin routes: ad
 * placements and homepage sections): the hand-rolled routes that now reach the
 * limiter, pinned at source (DB-free).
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
 * Every write is the default `write` class: the routes configure what the
 * public pages show (an editorial arrangement and ad slots), they confer no
 * access, send nothing and build nothing. Removal is containment (the owner
 * decision of 2026-12-17), so it is not `sensitive_write` either.
 */
const WRITES: ReadonlyArray<readonly [string, string]> = [
  ["news-portal/ad-placements/index.ts", "POST"],
  ["news-portal/ad-placements/[id].ts", "PATCH"],
  ["news-portal/ad-placements/[id].ts", "DELETE"],
  ["news-portal/homepage-sections/index.ts", "POST"],
  ["news-portal/homepage-sections/[id].ts", "PATCH"],
  ["news-portal/homepage-sections/[id].ts", "DELETE"]
];

const READS: ReadonlyArray<readonly [string, string]> = [
  ["news-portal/ad-placements/index.ts", "GET"],
  ["news-portal/homepage-sections/index.ts", "GET"]
];

const FILES = [
  ...new Set([...WRITES.map(([f]) => f), ...READS.map(([f]) => f)])
];

describe("the wave 3b write routes reach a limiter as the default write class", () => {
  for (const [file, method] of WRITES) {
    test(`${method} ${file} is limited`, () => {
      const full = path.join(API, file);

      expect(reaches(FACTORY_RATE_LIMITED, full, method)).toBe(true);
      expect(reaches(FACTORY_CHARGED, full, method)).toBe(true);
      expect(reaches(FACTORY_COSTLY_WRITE, full, method)).toBe(false);
    });
  }

  test("no wave 3b file opens its own tenant transaction any more", () => {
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

  test("the read handlers are not charged", () => {
    for (const [file, method] of READS) {
      expect(reaches(FACTORY_CHARGED, path.join(API, file), method)).toBe(
        false
      );
    }
  });
});

describe("machine credentials", () => {
  test('every write route declares machineWrite: "refuse", stated at the guard even though `configure` is outside the ADR-0092 ceiling', () => {
    for (const [file, method] of WRITES) {
      const source = read(`src/pages/api/v1/${file}`);
      const route = extractMachineWritePostures(file, source).routes.find((r) =>
        r.where.endsWith(`(${method})`)
      );

      expect(route).toBeDefined();
      expect(route?.guardActions).toEqual(["configure"]);
      expect(route?.declaration?.kind).toBe("refuse");
    }
  });

  test("the read handlers declare nothing: a read-only credential may still read", () => {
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

  test("the edge-cache purge and audit rows of each write are kept", () => {
    for (const [file] of WRITES) {
      expect(read(`src/pages/api/v1/${file}`)).toContain(
        "enqueueModuleContentPurge("
      );
    }

    for (const file of [
      "news-portal/homepage-sections/index.ts",
      "news-portal/homepage-sections/[id].ts"
    ]) {
      expect(read(`src/pages/api/v1/${file}`)).toContain("recordAuditEvent(");
    }
  });

  test("every write route still holds its input refusal until after the permission answer", () => {
    for (const [file] of WRITES) {
      expect(read(`src/pages/api/v1/${file}`)).toContain("prepare:");
    }
  });
});
