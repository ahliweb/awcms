/**
 * ADR-0193 migration step 4, wave 5 (the comment moderation, office and profile
 * routes): the hand-rolled routes that now reach the limiter, pinned at source
 * (DB-free). The behavior through the real handlers is in
 * `tests/integration/route-rate-limit-step4-wave5.integration.test.ts`.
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

/** Every write of the wave is the default `write` class and refuses machines. */
const WRITES: ReadonlyArray<readonly [string, string]> = [
  ["comments/admin/[id]/archive.ts", "POST"],
  ["comments/admin/[id]/moderate.ts", "POST"],
  ["comments/admin/[id]/restore.ts", "POST"],
  ["comments/admin/bulk-moderate.ts", "POST"],
  ["comments/admin/settings.ts", "PUT"],
  ["offices/index.ts", "POST"],
  ["offices/[id].ts", "PATCH"],
  ["offices/[id].ts", "DELETE"],
  ["offices/[id]/restore.ts", "POST"],
  ["profiles/index.ts", "POST"],
  ["profiles/[id].ts", "PATCH"],
  ["profiles/[id].ts", "DELETE"],
  ["profiles/[id]/identifiers.ts", "POST"]
];

const READS: ReadonlyArray<readonly [string, string]> = [
  ["comments/admin/queue.ts", "GET"],
  ["comments/admin/settings.ts", "GET"],
  ["offices/index.ts", "GET"],
  ["offices/[id].ts", "GET"],
  ["profiles/index.ts", "GET"],
  ["profiles/[id].ts", "GET"],
  ["profiles/[id]/links.ts", "GET"],
  ["profiles/resolve.ts", "GET"]
];

const FILES = [
  ...new Set([...WRITES.map(([f]) => f), ...READS.map(([f]) => f)])
];

/** The two routes whose guard is read off the request body. */
const BODY_GUARDED = [
  "comments/admin/[id]/moderate.ts",
  "comments/admin/bulk-moderate.ts"
];

const postureOf = (file: string, method: string) =>
  extractMachineWritePostures(
    file,
    read(`src/pages/api/v1/${file}`)
  ).routes.find((route) => route.where.endsWith(`(${method})`));

describe("the wave 5 write routes reach a limiter as the default write class", () => {
  for (const [file, method] of WRITES) {
    test(`${method} ${file} is limited`, () => {
      const full = path.join(API, file);

      expect(reaches(FACTORY_RATE_LIMITED, full, method)).toBe(true);
      expect(reaches(FACTORY_CHARGED, full, method)).toBe(true);
      expect(reaches(FACTORY_COSTLY_WRITE, full, method)).toBe(false);
    });
  }

  test("the wave moves 14 files and none opens its own transaction", () => {
    expect(FILES).toHaveLength(14);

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

describe("machine callers", () => {
  test("every write route states its posture at the guard", () => {
    for (const [file, method] of WRITES) {
      expect(postureOf(file, method)?.declaration?.kind).toBe("refuse");
    }
  });

  test("the read handlers declare nothing: a read-only caller may still read", () => {
    for (const [file, method] of READS) {
      expect(postureOf(file, method)).toBeDefined();
      expect(postureOf(file, method)?.declaration).toBeUndefined();
    }
  });

  test("the body-dependent guards name the guard for a refused body", () => {
    for (const file of BODY_GUARDED) {
      expect(read(`src/pages/api/v1/${file}`)).toContain(
        'authorizeUnprepared: guardFor("reject")'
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

  test("the idempotency scopes and audit rows of the comment routes are kept", () => {
    const scopes: ReadonlyArray<readonly [string, string]> = [
      ["comments/admin/[id]/archive.ts", '"comments_archive"'],
      ["comments/admin/[id]/moderate.ts", '"comments_moderate"'],
      ["comments/admin/[id]/restore.ts", '"comments_restore"'],
      ["comments/admin/bulk-moderate.ts", '"comments_bulk_moderate"'],
      ["comments/admin/settings.ts", '"comments_settings_update"']
    ];

    for (const [file, scope] of scopes) {
      const source = read(`src/pages/api/v1/${file}`);

      expect(source).toContain(scope);
      expect(source).toContain("findIdempotencyRecord(");
      expect(source).toContain("saveIdempotencyRecord(");
      expect(source).toContain("recordAuditEvent(");
    }
  });

  test("the duplicate and protection refusals are still answered inside the transaction", () => {
    expect(read("src/pages/api/v1/offices/index.ts")).toContain(
      "DuplicateOfficeCodeError"
    );
    expect(read("src/pages/api/v1/offices/[id]/restore.ts")).toContain(
      "DuplicateOfficeCodeError"
    );
    expect(read("src/pages/api/v1/profiles/[id]/identifiers.ts")).toContain(
      "IdentifierProtectionUnconfiguredError"
    );
  });

  test("the profile answers stay masked", () => {
    for (const file of ["profiles/index.ts", "profiles/[id].ts"]) {
      expect(read(`src/pages/api/v1/${file}`)).toContain(
        "toPartyMaskedAdminDTO"
      );
    }
  });
});
