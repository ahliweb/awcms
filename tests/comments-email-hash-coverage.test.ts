/**
 * Coverage of ADR-0179 slice 3 (Issue #1663) for the `comments` module, source
 * text only (comments stripped, so a docblock that names a thing is prose, not a
 * call). The behaviour is `tests/comments-email-hash.test.ts` and
 * `tests/integration/comments-email-hash.integration.test.ts`.
 *
 * Three rules:
 *
 * - nothing in `comments` computes the unkeyed identifier hash
 *   (`hashIdentifierValue`) or any other digest of an address, except the
 *   keyed wrapper, which holds the one legacy spelling a LOOKUP still needs;
 * - a raw digest may be named only in the files registered below, each for a
 *   reason that is not an e-mail address (shrink-only: an entry that no longer
 *   names a digest fails, a new entry is a decision, not a convenience);
 * - the commenter and the reporter hash columns are never written, and no
 *   fingerprint input is built from an address.
 */
import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";

import { stripComments } from "../scripts/lib/source-text";

const WRAPPER = "src/modules/comments/domain/subscriber-email-hash.ts";

/** Files that name a raw digest for a reason that is NOT an e-mail address. */
const DIGEST_PROVIDERS: Readonly<Record<string, string>> = {
  [WRAPPER]: "the keyed wrapper (and the one legacy spelling a lookup matches)",
  "src/modules/comments/domain/anti-abuse.ts":
    "the duplicate fingerprint over the normalized body and an account or hashed-IP key",
  "src/modules/comments/domain/request-hashing.ts":
    "tenant-bound hash of a client IP or user agent (abuse signals)",
  "src/modules/comments/domain/timing-token.ts":
    "HMAC of the anti-spam timing token",
  "src/modules/comments/application/reply-subscription.ts":
    "hash of the 32-byte random unsubscribe token, not an address"
};

const DIGEST =
  /createHash|createHmac|CryptoHasher|subtle\.digest|\.digest\(|["'`]sha-?(?:256|512)["'`]/i;

function commentsSources(): string[] {
  const files: string[] = [];

  for (const pattern of [
    "src/modules/comments/**/*.ts",
    "src/pages/api/v1/comments/**/*.ts"
  ]) {
    for (const file of new Glob(pattern).scanSync(".")) files.push(file);
  }

  return files.sort();
}

const code = (file: string) => stripComments(readFileSync(file, "utf8"));

describe("comments never hashes an address without a key", () => {
  test("no comments file calls the unkeyed identifier hash", () => {
    const offenders = commentsSources().filter((file) =>
      /\bhashIdentifierValue\b/.test(code(file))
    );

    expect(offenders).toEqual([]);
  });

  test("a raw digest is named only in the registered files", () => {
    const offenders = commentsSources().filter(
      (file) => DIGEST.test(code(file)) && !(file in DIGEST_PROVIDERS)
    );

    expect(offenders).toEqual([]);
  });

  test("the registered list only shrinks: every entry still names a digest", () => {
    const stale = Object.keys(DIGEST_PROVIDERS).filter(
      (file) => !DIGEST.test(code(file))
    );

    expect(stale).toEqual([]);
  });

  test("the reply-subscription writer takes its hash from the keyed wrapper, not a local digest of the address", () => {
    const source = code(
      "src/modules/comments/application/reply-subscription.ts"
    );

    expect(source).toContain("subscriberEmailHashesFor");
    expect(source).not.toMatch(/sha256\(\s*input\.normalizedEmail/);
    expect(source).not.toMatch(/emailHash\s*=\s*sha256/);
  });
});

describe("the ring stays web-only (no job may reach it)", () => {
  test("only the subscription writer and config:validate import the ring wrapper", () => {
    const importers: string[] = [];

    for (const pattern of ["src/**/*.{ts,astro}", "scripts/**/*.ts"]) {
      for (const file of new Glob(pattern).scanSync(".")) {
        if (file === WRAPPER) continue;

        if (/subscriber-email-hash["']/.test(readFileSync(file, "utf8"))) {
          importers.push(file);
        }
      }
    }

    expect(importers.sort()).toEqual([
      "scripts/validate-env.ts",
      "src/modules/comments/application/reply-subscription.ts"
    ]);
  });

  test("the event publisher that comment-service and comment-moderation import does not reach the wrapper", () => {
    const publisher = code(
      "src/modules/comments/application/reply-notifications.ts"
    );

    expect(publisher).not.toMatch(/subscriber-email-hash|reply-subscription/);
  });

  test("the module descriptor, the services and the retention code never import the subscription writer", () => {
    for (const file of [
      "src/modules/comments/module.ts",
      "src/modules/comments/application/comment-service.ts",
      "src/modules/comments/application/comment-moderation.ts",
      "src/modules/comments/application/comment-retention.ts"
    ]) {
      expect(code(file), file).not.toMatch(
        /reply-subscription|subscriber-email-hash/
      );
    }
  });
});

describe("stopped writing (ADR-0179 section 6)", () => {
  test("no statement writes author_email_hash or reporter_email_hash", () => {
    const offenders: string[] = [];

    for (const file of commentsSources()) {
      for (const match of code(file).matchAll(
        /(?:INSERT\s+INTO|UPDATE)\s+awcms_comments_(?:comments|reports)\b[^`]*/gi
      )) {
        const statement = match[0];
        // The retention sweep and the subject erasure NULL a legacy value: a
        // write of NULL is the way the value leaves, never a stored hash.
        const nulled = /(?:author|reporter)_email_hash\s*=\s*NULL/i.test(
          statement
        );
        const written = /(?:author|reporter)_email_hash/i.test(statement);

        if (written && !nulled) offenders.push(file);
      }
    }

    expect(offenders).toEqual([]);
  });

  test("the fingerprint input is the account or the hashed IP, never the address", () => {
    const service = code("src/modules/comments/application/comment-service.ts");

    expect(service).toMatch(
      /const authorKey = input\.authorUserId \?\? input\.ipHash \?\? "anon";/
    );
    expect(service).not.toMatch(/authorKey[^;]*authorEmail/);
  });

  test("the report writer has no reporter-address parameter", () => {
    const service = code("src/modules/comments/application/comment-service.ts");

    expect(service).not.toMatch(/reporterEmailHash/);
  });
});
