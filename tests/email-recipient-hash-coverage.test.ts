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
 * Three ways round the gate are closed here (audit finding F-1):
 *
 * - the unkeyed value has THREE spellings, not one: `hashIdentifierValue`, the
 *   wrapper's `legacyUnkeyedEmailRecipientHash`, and the `legacy` member of
 *   {@link EmailRecipientHashes}. Any of them, in any covered file, under any
 *   import alias, is the unkeyed value (an alias still names the symbol in the
 *   import);
 * - a raw digest (`createHash`, `createHmac`, `CryptoHasher`, `sha256`, ...) is
 *   forbidden in EVERY email file, not just the keyed ones, so a new file cannot
 *   invent a fourth way. Only the wrapper, the pending list and the registered
 *   providers below may name one;
 * - the one place a keyed file may still use the alias
 *   (`email-test-send.ts`, for `awcms_email_messages.to_address_hash`, a table
 *   this slice does not key) is pinned to ONE call, and no SQL statement that
 *   names the allow-list table may carry that value.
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

/**
 * The one keyed file that may call the alias: it hands the unkeyed value to
 * `awcms_email_messages.to_address_hash`, a column slice 2 keys (ADR-0179). It
 * never reaches the allow-list table (pinned below). Shrink-only, like the
 * pending list: delete it with slice 2.
 */
const ALIAS_EXCEPTION_FILE = "src/modules/email/application/email-test-send.ts";

/**
 * Files outside the wrapper that name a raw digest for a reason that is NOT a
 * recipient address. Every entry must still match (shrink-only) and gives its
 * reason; a new entry is a decision, not a convenience.
 */
const DIGEST_PROVIDERS: Readonly<Record<string, string>> = {
  "src/modules/email/domain/mailketing-webhook.ts":
    "webhook callback-secret hash, link-host hash and the provider-event dedup key (which hashes an already-computed recipient hash); no recipient address"
};

/** The three spellings of the unkeyed value; see the header. `\blegacy\b` is strict on purpose: a false hit costs a rename, a miss costs the gate. */
const UNKEYED =
  /\bhashIdentifierValue\b|\blegacyUnkeyedEmailRecipientHash\b|\blegacy\b/;
const ALIAS = /\blegacyUnkeyedEmailRecipientHash\b/;
/** Everything the alias exception does NOT cover. */
const UNKEYED_EXCEPT_ALIAS = /\bhashIdentifierValue\b|\blegacy\b/;
const DIGEST =
  /createHash|createHmac|CryptoHasher|subtle\.digest|\.digest\(|["'`]sha-?(?:256|512)["'`]/i;

/** A SQL statement that reads or writes the allow-list table (not prose that names it). */
const ALLOW_LIST_STATEMENT =
  /(?:FROM|INTO|JOIN|UPDATE)\s+awcms_email_test_recipients\b/g;

const ALLOW_LIST_STATEMENT_ONCE = new RegExp(ALLOW_LIST_STATEMENT.source);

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
      const pattern =
        file === ALIAS_EXCEPTION_FILE ? UNKEYED_EXCEPT_ALIAS : UNKEYED;

      expect(pattern.test(code(file)), `${file} hashes without a key`).toBe(
        false
      );
    }
  });

  test("no email file outside the pending list and the wrapper names an unkeyed spelling", () => {
    const offenders = emailSources().filter(
      (file) =>
        file !== WRAPPER &&
        file !== ALIAS_EXCEPTION_FILE &&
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

  test("the alias exception is exactly one call, assigned to the messages column's value", () => {
    const source = code(ALIAS_EXCEPTION_FILE);
    const mentions = source.match(new RegExp(ALIAS.source, "g")) ?? [];

    // The import and the single call.
    expect(mentions.length).toBe(2);
    expect(
      /const hash = legacyUnkeyedEmailRecipientHash\(normalized\);/.test(source)
    ).toBe(true);
  });

  test("no statement that names the allow-list table carries an unkeyed value", () => {
    // From the table name to the closing backtick of that statement: columns,
    // VALUES and WHERE. The statements here contain no nested backtick after
    // the table name.
    let inspected = 0;

    for (const file of emailSources()) {
      const source = code(file);

      for (const match of source.matchAll(ALLOW_LIST_STATEMENT)) {
        inspected += 1;
        const end = source.indexOf("`", match.index);
        const statement = source.slice(
          match.index,
          end === -1 ? undefined : end
        );

        expect(
          /\bhash\b|\blegacy\b|hashIdentifierValue|legacyUnkeyedEmailRecipientHash/.test(
            statement
          ),
          `${file}: an allow-list statement carries an unkeyed value`
        ).toBe(false);
      }
    }

    // The scan is not vacuous: the directory and the send workflow have several.
    expect(inspected).toBeGreaterThanOrEqual(5);
  });

  test("only the wrapper, the pending files and the registered providers may name a raw digest", () => {
    const offenders = emailSources().filter(
      (file) =>
        file !== WRAPPER &&
        !PENDING_UNKEYED_FILES.includes(file) &&
        !(file in DIGEST_PROVIDERS) &&
        DIGEST.test(code(file))
    );

    expect(offenders).toEqual([]);
  });

  test("the digest provider list only shrinks: every entry still names a digest", () => {
    const stale = Object.keys(DIGEST_PROVIDERS).filter(
      (file) => !DIGEST.test(code(file))
    );

    expect(stale).toEqual([]);
  });
});

/**
 * Audit F-2 (Issue #1663): every WRITER of the allow-list, and the decision that
 * can trigger an upgrade, takes the per-tenant lock before touching the table.
 * Source-order only; the behaviour is the two-connection test in
 * `tests/integration/email-test-recipients.integration.test.ts`.
 */
describe("the allow-list writers take the per-tenant lock first", () => {
  const DIRECTORY =
    "src/modules/email/application/email-test-recipients-directory.ts";
  const SEND = "src/modules/email/application/email-test-send.ts";

  /** The body of `export async function <name>` up to the next top-level export. */
  const body = (source: string, name: string) => {
    const start = source.indexOf(`export async function ${name}(`);

    expect(start, `${name} is missing`).toBeGreaterThan(-1);

    const next = source.indexOf("\nexport ", start + 1);

    return source.slice(start, next === -1 ? undefined : next);
  };

  test.each(["upgradeLegacyTestRecipientHash", "removeEmailTestRecipient"])(
    "%s locks before its first statement on the table",
    (name) => {
      const fn = body(code(DIRECTORY), name);
      const lock = fn.indexOf("lockEmailTestRecipients(tx, tenantId)");
      const table = fn.search(ALLOW_LIST_STATEMENT_ONCE);

      expect(lock).toBeGreaterThan(-1);
      expect(table).toBeGreaterThan(-1);
      expect(lock).toBeLessThan(table);
    }
  );

  test("the add locks before reading the table", () => {
    const fn = body(code(DIRECTORY), "createEmailTestRecipient");

    expect(fn.indexOf("lockEmailTestRecipients(tx, tenantId)")).toBeGreaterThan(
      -1
    );
    expect(fn.indexOf("lockEmailTestRecipients(tx, tenantId)")).toBeLessThan(
      fn.search(ALLOW_LIST_STATEMENT_ONCE)
    );
  });

  test("the test-send decision locks before the allow-list lookup, and before the rate lock", () => {
    const source = code(SEND);
    const fn = body(source, "decideEmailTestRecipient");
    const lock = fn.indexOf("lockEmailTestRecipients(tx, tenantId)");

    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(fn.search(ALLOW_LIST_STATEMENT_ONCE));
    // The rate lock is `email_test_send:<tenant>`; this one must never follow it.
    expect(fn.includes("email_test_send:")).toBe(false);
  });
});
