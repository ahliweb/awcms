/**
 * ADR-0193 migration step 4, wave 4 (the SEO admin routes): the hand-rolled
 * routes that now reach the limiter, pinned at source (DB-free). The behavior
 * through the real handlers is in
 * `tests/integration/route-rate-limit-step4-wave4.integration.test.ts`.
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
 * Every write is the default `write` class: redirect and discovery settings
 * arrange how public pages are found, confer no access, send nothing to a
 * provider and start no build. `validate` is a read-only dry run on a POST, so
 * it takes the method default and declares no machine posture.
 */
const WRITES: ReadonlyArray<readonly [string, string, "refuse" | undefined]> = [
  ["seo/config.ts", "PUT", "refuse"],
  ["seo/not-found/[id].ts", "POST", "refuse"],
  ["seo/not-found/[id].ts", "DELETE", "refuse"],
  ["seo/redirects/index.ts", "POST", "refuse"],
  ["seo/redirects/[id].ts", "PUT", "refuse"],
  ["seo/redirects/[id].ts", "DELETE", "refuse"],
  ["seo/redirects/[id]/lifecycle.ts", "POST", "refuse"],
  ["seo/redirects/capture-url-change.ts", "POST", "refuse"],
  ["seo/redirects/import.ts", "POST", "refuse"],
  ["seo/redirects/settings.ts", "PUT", "refuse"],
  ["seo/redirects/validate.ts", "POST", undefined]
];

const READS: ReadonlyArray<readonly [string, string]> = [
  ["seo/config.ts", "GET"],
  ["seo/not-found/index.ts", "GET"],
  ["seo/redirects/index.ts", "GET"],
  ["seo/redirects/[id].ts", "GET"],
  ["seo/redirects/settings.ts", "GET"]
];

const FILES = [
  ...new Set([...WRITES.map(([f]) => f), ...READS.map(([f]) => f)])
];

const postureOf = (file: string, method: string) =>
  extractMachineWritePostures(
    file,
    read(`src/pages/api/v1/${file}`)
  ).routes.find((route) => route.where.endsWith(`(${method})`));

describe("the wave 4 write routes reach a limiter as the default write class", () => {
  for (const [file, method] of WRITES) {
    test(`${method} ${file} is limited`, () => {
      const full = path.join(API, file);

      expect(reaches(FACTORY_RATE_LIMITED, full, method)).toBe(true);
      expect(reaches(FACTORY_CHARGED, full, method)).toBe(true);
      expect(reaches(FACTORY_COSTLY_WRITE, full, method)).toBe(false);
    });
  }

  test("no wave 4 file opens its own tenant transaction any more", () => {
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
  test("every write route states its posture at the guard", () => {
    for (const [file, method, posture] of WRITES) {
      const route = postureOf(file, method);

      expect(route).toBeDefined();
      expect(route?.declaration?.kind).toBe(posture);
    }
  });

  test("the read handlers declare nothing: a read-only credential may still read", () => {
    for (const [file, method] of READS) {
      expect(postureOf(file, method)?.declaration).toBeUndefined();
    }
  });

  test("the body-dependent lifecycle guard names the guard for a refused body", () => {
    expect(read("src/pages/api/v1/seo/redirects/[id]/lifecycle.ts")).toContain(
      "authorizeUnprepared:"
    );
  });
});

describe("what stays as it was", () => {
  test("the migrated files are off the ratchet ledger", () => {
    const ledger = read("scripts/tenant-route-factory-check.ts");

    for (const file of FILES) {
      expect(ledger).not.toContain(`"src/pages/api/v1/${file}"`);
    }
  });

  test("the idempotency scopes, audit rows and the cache purge are kept", () => {
    for (const file of [
      "seo/config.ts",
      "seo/redirects/index.ts",
      "seo/redirects/[id]/lifecycle.ts",
      "seo/redirects/capture-url-change.ts",
      "seo/redirects/import.ts",
      "seo/redirects/settings.ts"
    ]) {
      const source = read(`src/pages/api/v1/${file}`);

      expect(source).toContain("findIdempotencyRecord(");
      expect(source).toContain("saveIdempotencyRecord(");
      expect(source).toContain("recordAuditEvent(");
    }

    for (const file of ["seo/not-found/[id].ts", "seo/redirects/[id].ts"]) {
      expect(read(`src/pages/api/v1/${file}`)).toContain("recordAuditEvent(");
    }

    expect(read("src/pages/api/v1/seo/config.ts")).toContain(
      "enqueueModuleContentPurge("
    );
  });

  test("every write route parses its input in prepare, outside the transaction", () => {
    for (const [file] of WRITES) {
      const source = read(`src/pages/api/v1/${file}`);

      expect(source.indexOf("prepare:")).toBeGreaterThan(-1);
    }
  });
});
