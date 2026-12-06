/**
 * Coverage of the keyed recipient hash (Issue #1663, ADR-0179 section 5): the
 * `email` module may not compute an UNKEYED hash of an address for a table the
 * keyed hash covers.
 *
 * `PENDING_UNKEYED_FILES` is the set of files that still hash a recipient
 * without a key because their table is in a later slice (the outbox, the
 * suppression list, provider events: ADR-0179 follow-up slice 2). It can only
 * SHRINK: a file outside it that imports the unkeyed function fails, and a file
 * inside it that no longer does fails too (delete the line, so the gate tightens
 * with the code instead of being quietly loose).
 *
 * Source-text only, with comments stripped (a docblock that names the function
 * is prose, not a call). The behaviour is `tests/email-recipient-hash.test.ts`
 * and the integration test of the allow-list.
 */
import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";

import { stripComments } from "../scripts/lib/source-text";

const WRAPPER = "src/modules/email/domain/email-recipient-hash.ts";

/** Pending slice 2; shrink-only. */
const PENDING_UNKEYED_FILES: readonly string[] = [
  "src/modules/email/application/announcement-directory.ts",
  "src/modules/email/application/direct-address-notification.ts",
  "src/modules/email/application/email-webhook-intake.ts",
  "src/modules/email/application/suppression-directory.ts"
];

/** Files that already hash a recipient KEYED and must stay that way. */
const KEYED_FILES: readonly string[] = [
  "src/modules/email/application/email-test-recipients-directory.ts",
  "src/modules/email/application/email-test-send.ts",
  "src/pages/api/v1/email/test-recipients/index.ts"
];

const UNKEYED = /\bhashIdentifierValue\b/;

function emailSources(): string[] {
  const files: string[] = [];

  for (const pattern of [
    "src/modules/email/**/*.ts",
    "src/pages/api/v1/email/**/*.ts"
  ]) {
    for (const file of new Glob(pattern).scanSync(".")) files.push(file);
  }

  return files.sort();
}

const code = (file: string) => stripComments(readFileSync(file, "utf8"));

describe("the unkeyed recipient hash is not used for a keyed table", () => {
  test("the covered files exist and do not call the unkeyed function", () => {
    for (const file of KEYED_FILES) {
      expect(UNKEYED.test(code(file)), `${file} hashes without a key`).toBe(
        false
      );
    }
  });

  test("no email file outside the pending list and the wrapper calls it", () => {
    const offenders = emailSources().filter(
      (file) =>
        file !== WRAPPER &&
        !PENDING_UNKEYED_FILES.includes(file) &&
        UNKEYED.test(code(file))
    );

    expect(offenders).toEqual([]);
  });

  test("the pending list only shrinks: every listed file still calls it", () => {
    const stale = PENDING_UNKEYED_FILES.filter(
      (file) => !UNKEYED.test(code(file))
    );

    expect(stale).toEqual([]);
  });

  test("only the wrapper may name the plain digest of an address in the covered files", () => {
    for (const file of KEYED_FILES) {
      expect(/createHash|CryptoHasher|sha256/i.test(code(file))).toBe(false);
    }
  });
});
