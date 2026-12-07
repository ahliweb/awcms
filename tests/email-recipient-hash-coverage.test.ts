/**
 * Coverage of the keyed recipient hash (Issue #1663, ADR-0179 section 5): the
 * `email` module may not compute an UNKEYED hash of an address for a table the
 * keyed hash covers. Since slice 2b ALL FOUR tables are covered (the outbox, the
 * suppression list, provider events and the test-recipient allow-list), so no
 * file is pending any more.
 *
 * `PENDING_UNKEYED_FILES` stays as the shrink-only list it was (empty now): a
 * file outside it that names an unkeyed spelling fails, and a file inside it that
 * no longer does fails too, so a future table slice can only ever tighten it.
 *
 * Three ways round the gate are closed here (audit finding F-1 of #1775):
 *
 * - the unkeyed value has THREE spellings, not one: `hashIdentifierValue`, the
 *   wrapper's `legacy` member of {@link EmailRecipientHashes}, and the word
 *   `legacy` itself used as a value. Any of them, in any covered file, under any
 *   import alias, is the unkeyed value (an alias still names the symbol in the
 *   import);
 * - a raw digest (`createHash`, `createHmac`, `CryptoHasher`, `sha256`, ...) is
 *   forbidden in EVERY email file, not just the keyed ones, so a new file cannot
 *   invent a fourth way. Only the wrapper, the pending list and the registered
 *   providers below may name one;
 * - no SQL statement that names the allow-list table may carry an unkeyed value.
 *
 * Source-text only, with comments stripped (a docblock that names the function
 * is prose, not a call). The behaviour is `tests/email-recipient-hash.test.ts`
 * and the integration tests of the four tables.
 */
import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";

import { stripComments } from "../scripts/lib/source-text";

const WRAPPER = "src/modules/email/domain/email-recipient-hash.ts";

/** Files still hashing without a key; shrink-only, and empty since slice 2b. */
const PENDING_UNKEYED_FILES: readonly string[] = [];

/** Files that hash a recipient KEYED and must stay that way (the gate must not pass vacuously over them). */
const KEYED_FILES: readonly string[] = [
  "src/modules/email/application/announcement-directory.ts",
  "src/modules/email/application/direct-address-notification.ts",
  "src/modules/email/application/email-test-recipients-directory.ts",
  "src/modules/email/application/email-test-send.ts",
  "src/modules/email/application/email-webhook-intake.ts",
  "src/modules/email/application/provider-event-directory.ts",
  "src/modules/email/application/suppression-directory.ts",
  "src/pages/api/v1/email/test-recipients/index.ts"
];

/**
 * Files outside the wrapper that name a raw digest for a reason that is NOT a
 * recipient address. Every entry must still match (shrink-only) and gives its
 * reason; a new entry is a decision, not a convenience.
 */
const DIGEST_PROVIDERS: Readonly<Record<string, string>> = {
  "src/modules/email/domain/mailketing-webhook.ts":
    "webhook callback-secret hash, link-host hash and the provider-event dedup key (which hashes an already-computed recipient hash); no recipient address"
};

/** The spellings of the unkeyed value; see the header. `\blegacy\b` is strict on purpose: a false hit costs a rename, a miss costs the gate. */
const UNKEYED = /\bhashIdentifierValue\b|\blegacy\b/;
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
      expect(UNKEYED.test(code(file)), `${file} hashes without a key`).toBe(
        false
      );
    }
  });

  test("no email file outside the pending list and the wrapper names an unkeyed spelling", () => {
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
          /\bhash\b|\blegacy\b|hashIdentifierValue/.test(statement),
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

  test.each(["upgradeTestRecipientHash", "removeEmailTestRecipient"])(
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
