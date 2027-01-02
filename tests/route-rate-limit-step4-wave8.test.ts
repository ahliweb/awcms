/**
 * ADR-0193 migration step 4, wave 8 (tenant domains, module sync, media,
 * form drafts and the domain event operator routes): the routes that now reach
 * the limiter, pinned at source (DB-free). The behavior through the real
 * handlers is in
 * `tests/integration/route-rate-limit-step4-wave8.integration.test.ts`.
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
import { ROUTE_RATE_LIMIT_HELPER_LEDGER } from "../scripts/lib/route-rate-limit-ledger";

const ROOT = path.resolve(import.meta.dir, "..");
const API = path.join(ROOT, "src/pages/api/v1");
const read = (relative: string) =>
  readFileSync(path.join(ROOT, relative), "utf8");
const source = (file: string) => read(`src/pages/api/v1/${file}`);

/** File, factory write methods, factory read methods. */
const ROUTES: ReadonlyArray<
  readonly [string, readonly string[], readonly string[]]
> = [
  ["tenant/domains/index.ts", ["POST"], ["GET"]],
  ["tenant/domains/[id].ts", ["PATCH", "DELETE"], ["GET"]],
  ["tenant/domains/[id]/set-primary.ts", ["POST"], []],
  ["modules/sync.ts", ["POST"], []],
  ["media/enforcement.ts", ["POST"], ["GET"]],
  ["media/news-images/upload-sessions/index.ts", ["POST"], []],
  ["media/news-images/upload-sessions/[id]/cancel.ts", ["POST"], []],
  ["form-drafts/index.ts", ["POST"], ["GET"]],
  ["form-drafts/[id].ts", ["PATCH", "DELETE"], ["GET"]],
  ["form-drafts/[id]/submit.ts", ["POST"], []]
];

/** Routes the factory cannot express: they call the helper themselves. */
const HELPER_ROUTES = [
  "tenant/domains/[id]/verify.ts",
  "domain-events/consumers/[name]/pause.ts",
  "domain-events/consumers/[name]/resume.ts",
  "domain-events/deliveries/[id]/replay.ts"
];

const postures = (file: string) =>
  extractMachineWritePostures(file, source(file)).routes;

describe("the wave 8 routes run on the route factory", () => {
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

    expect(writes).toBe(12);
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
      const declared = postures(file).filter((route) => route.declaration);

      expect(`${file}: ${declared.length}`).toBe(`${file}: ${writes.length}`);
      expect(
        declared.every((route) => route.declaration?.kind === "refuse")
      ).toBe(true);
      expect(postures(file)).toHaveLength(writes.length + reads.length);
    }
  });

  test("no file opens its own transaction or stays on the ratchet ledger", () => {
    const ledger = read("scripts/tenant-route-factory-check.ts");

    for (const [file] of ROUTES) {
      expect(source(file)).not.toMatch(/\bwithTenant(OrThrow)?\s*[<(]/);
      expect(ledger).not.toContain(`"src/pages/api/v1/${file}"`);
    }
  });

  test("the upload URL is signed in the wrapper, after the commit", () => {
    const route = source("media/news-images/upload-sessions/index.ts");
    const wrapper = route.indexOf("export const POST");
    const awaited = route.indexOf("await route(context)");
    const signed = route.indexOf("presignUploadUrl({");

    expect(wrapper).toBeGreaterThan(0);
    expect(awaited).toBeGreaterThan(wrapper);
    expect(signed).toBeGreaterThan(awaited);
    expect(route.match(/presignUploadUrl\(\{/g)).toHaveLength(1);
  });

  test("the hand-rolled routes charge after the decision and before any idempotency lookup", () => {
    for (const file of HELPER_ROUTES) {
      const route = source(file);
      const handler = route.indexOf("export const POST");
      const decided = file.startsWith("domain-events")
        ? route.indexOf("if (!gate.ok)", handler)
        : route.indexOf("if (!auth.allowed)", handler);
      const charged = route.indexOf("await checkRouteRateLimit(", handler);
      const replay = route.indexOf("findIdempotencyRecord(", handler);

      expect(decided).toBeGreaterThan(handler);
      expect(charged).toBeGreaterThan(decided);
      if (replay !== -1) expect(replay).toBeGreaterThan(charged);
      expect(route.match(/checkRouteRateLimit\(/g)).toHaveLength(1);
      expect(
        ROUTE_RATE_LIMIT_HELPER_LEDGER[`src/pages/api/v1/${file}#POST`]
      ).toBeDefined();
    }
  });
});
