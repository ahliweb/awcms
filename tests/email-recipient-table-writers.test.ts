/**
 * Repo-wide writer allow-list for the tables that hold the keyed recipient hash
 * (audit L-4 of #1828, Issue #1829).
 *
 * `tests/email-recipient-hash-coverage.test.ts` scans the `email` module only,
 * so a file ELSEWHERE (another module, a script) could insert an outbox row or a
 * suppression with an unkeyed or hand-rolled hash and nothing would notice. The
 * table-ownership gate (`modules:table-writes:check`) is per MODULE and cannot
 * see a second writer inside the owning module either. This one is per FILE and
 * covers `src/` and `scripts/` whole:
 *
 * - `INSERT INTO awcms_email_messages` and `INSERT/UPDATE awcms_email_suppression_list`
 *   (and `INSERT awcms_email_provider_events`) are written only by the files
 *   below, each of which builds its hash through the keyed wrapper;
 * - the list only shrinks: an allowed file that no longer writes fails, so an
 *   entry cannot outlive the code that justified it.
 *
 * Source text with comments stripped. A new writer is a decision, made here, in
 * review, with a reason, not a convenience.
 */
import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";

import { stripComments } from "../scripts/lib/source-text";

type Rule = {
  /** What is being protected, for the failure message. */
  what: string;
  pattern: RegExp;
  /** File to why it may write. */
  allowed: Readonly<Record<string, string>>;
};

const RULES: readonly Rule[] = [
  {
    what: "INSERT INTO awcms_email_messages (the outbox)",
    pattern: /\bINSERT\s+INTO\s+awcms_email_messages\b/i,
    allowed: {
      "src/modules/email/application/announcement-directory.ts":
        "announcement enqueue, keyed hash through the wrapper",
      "src/modules/email/application/direct-address-notification.ts":
        "direct-address enqueue, keyed hash through the wrapper",
      "src/modules/email/application/email-test-send.ts":
        "the one fixed test message, keyed hash through the wrapper"
    }
  },
  {
    what: "INSERT INTO / UPDATE awcms_email_suppression_list (the single suppression writer)",
    pattern: /\b(?:INSERT\s+INTO|UPDATE)\s+awcms_email_suppression_list\b/i,
    allowed: {
      "src/modules/email/application/suppression-directory.ts":
        "the one writer: insert, upgrade-on-touch, and the cancel-on-suppress guard"
    }
  },
  {
    what: "INSERT INTO awcms_email_provider_events",
    pattern: /\bINSERT\s+INTO\s+awcms_email_provider_events\b/i,
    allowed: {
      "src/modules/email/application/email-webhook-intake.ts":
        "the webhook ledger, keyed hash through the wrapper",
      "scripts/security-readiness.ts":
        "the readiness probe, inside a transaction that is always rolled back"
    }
  }
];

const GLOBS = ["src/**/*.ts", "src/**/*.astro", "scripts/**/*.ts"];

function sources(): string[] {
  const files: string[] = [];

  for (const glob of GLOBS) {
    for (const file of new Glob(glob).scanSync(".")) files.push(file);
  }

  return files.sort();
}

const code = (file: string) => stripComments(readFileSync(file, "utf8"));

describe("the hash-bearing email tables have a closed list of writers", () => {
  const all = sources();

  test.each(RULES.map((rule) => [rule.what, rule] as const))(
    "%s",
    (_what, rule) => {
      const writers = all.filter((file) => rule.pattern.test(code(file)));
      const unexpected = writers.filter((file) => !(file in rule.allowed));

      expect(unexpected, `unlisted writer of: ${rule.what}`).toEqual([]);

      const stale = Object.keys(rule.allowed).filter(
        (file) => !writers.includes(file)
      );

      expect(stale, `listed but no longer writes: ${rule.what}`).toEqual([]);
    }
  );

  test("the scan is not vacuous: it reads src and scripts", () => {
    expect(all.some((file) => file.startsWith("src/modules/"))).toBe(true);
    expect(all.some((file) => file.startsWith("scripts/"))).toBe(true);
    expect(all.length).toBeGreaterThan(500);
  });
});
