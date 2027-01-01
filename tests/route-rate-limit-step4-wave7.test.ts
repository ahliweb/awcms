/**
 * ADR-0193 migration step 4, wave 7 (the blog configuration and taxonomy
 * routes): the routes that now reach the limiter, pinned at source (DB-free).
 * The behavior through the real handlers is in
 * `tests/integration/route-rate-limit-step4-wave7.integration.test.ts`.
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
const API = path.join(ROOT, "src/pages/api/v1/blog");
const read = (relative: string) =>
  readFileSync(path.join(ROOT, relative), "utf8");
const source = (file: string) => read(`src/pages/api/v1/blog/${file}`);

/** File, factory write methods, factory read methods. */
const ROUTES: ReadonlyArray<
  readonly [string, readonly string[], readonly string[]]
> = [
  ["ads/index.ts", [], ["GET"]],
  ["ads/[id].ts", ["DELETE"], []],
  ["internal-tag-links/settings.ts", ["PATCH"], ["GET"]],
  ["menus/index.ts", ["POST"], ["GET"]],
  ["menus/[id].ts", ["PATCH", "DELETE"], []],
  ["settings/index.ts", ["PATCH"], ["GET"]],
  ["templates/index.ts", ["POST"], ["GET"]],
  ["templates/[id].ts", ["PATCH", "DELETE"], []],
  ["terms/index.ts", ["POST"], ["GET"]],
  ["terms/[id].ts", ["PATCH", "DELETE"], []],
  ["theme/index.ts", ["PATCH"], ["GET"]],
  ["widgets/index.ts", ["POST"], ["GET"]],
  ["widgets/[id].ts", ["PATCH", "DELETE"], []]
];

const postureOf = (file: string, method: string) =>
  extractMachineWritePostures(file, source(file)).routes.find((route) =>
    route.where.endsWith(`(${method})`)
  );

describe("the wave 7 blog routes run on the route factory", () => {
  test("every write reaches the limiter, in the default write class", () => {
    let writes = 0;

    for (const [file, methods] of ROUTES) {
      for (const method of methods) {
        const full = path.join(API, file);

        expect(reaches(FACTORY_RATE_LIMITED, full, method)).toBe(true);
        expect(reaches(FACTORY_COSTLY_WRITE, full, method)).toBe(false);
        writes += 1;
      }

      expect(source(file)).not.toContain("rateLimit:");
    }

    expect(writes).toBe(16);
  });

  test("reads are not charged", () => {
    for (const [file, , methods] of ROUTES) {
      for (const method of methods) {
        expect(reaches(FACTORY_CHARGED, path.join(API, file), method)).toBe(
          false
        );
      }
    }
  });

  test("every write refuses machine credentials and no read declares", () => {
    for (const [file, writes, reads] of ROUTES) {
      for (const method of writes) {
        expect(postureOf(file, method)?.declaration?.kind).toBe("refuse");
      }

      for (const method of reads) {
        expect(postureOf(file, method)).toBeDefined();
        expect(postureOf(file, method)?.declaration).toBeUndefined();
      }
    }
  });

  test("no file opens its own transaction or stays on the ratchet ledger", () => {
    const ledger = read("scripts/tenant-route-factory-check.ts");

    for (const [file] of ROUTES) {
      expect(source(file)).not.toMatch(/\bwithTenant(OrThrow)?\s*[<(]/);
      expect(ledger).not.toContain(`"src/pages/api/v1/blog/${file}"`);
    }
  });

  test("every factory write keeps its audit row", () => {
    for (const [file, writes] of ROUTES) {
      if (writes.length === 0) continue;

      expect(source(file).match(/recordAuditEvent\(tx,/g)).toHaveLength(
        writes.length
      );
    }
  });
});
