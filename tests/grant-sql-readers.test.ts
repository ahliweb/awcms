/**
 * The SQL functions that READ grants, enumerated (audit of #1912, LOW-C).
 *
 * `access:grant-readers:check` governs which TypeScript files may name a grant
 * table, and `grant-source-parity.test.ts` governs which TypeScript readers must
 * go through `activeRoleGrants`. Neither can see a SQL FUNCTION that joins the
 * grant tables itself, so a reader written in a migration would answer "what has
 * been granted to whom" with its own copy of "in force" and nothing would say so.
 *
 * So the set of migrations that define a function whose body reads a grant table
 * is a LITERAL list here, each with the reason it exists and what it must keep
 * equal to `activeRoleGrants` (`grant-source.ts`, which cross-references this
 * file). A new such function turns this test red until a human adds it, with the
 * reason, to the list: the same discipline as the TypeScript allow-list.
 *
 * Pure: source text only, no database.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";

import { GRANT_TABLES } from "../scripts/access-grant-readers-check";

const ROOT = path.resolve(import.meta.dir, "..");

/** Migrations that define a function whose body reads a grant table, and why. */
const SQL_GRANT_READERS: Record<string, string> = {
  "1192_awcms_account_erasure_notices.sql":
    "the rule of sql/881 with a lead of 0 to 7 days (Issue #2405): it reads who the last administrator is, so that this person is neither told nor erased; sql/881 now calls it, and it does not grant or widen anything.",
  "1250_awcms_automatic_erasure_waits_for_a_processing_restriction.sql":
    "the rule of sql/1192 restated (Issue #2463): it also leaves out a restricted person; the reading of who the last administrator is did not change, and it does not grant or widen anything.",
  "217_awcms_telegram_delivery_bootstrap.sql":
    "the bootstrap of the Telegram delivery module reads the grants of the tenant owner it seeds (sql/217 pattern); no role decision is taken from it.",
  "768_awcms_crm_follow_up_scope_reader.sql":
    "the dispatcher's scope_lost / permission_missing re-check (Issue #1877, ADR-0183): re-states `activeRoleGrants` (direct and group branches, status, effective dating, non-deleted group and role) and `holdsTenantWidePermissionKey`; compared with the real readers on every grant shape by `crm-follow-up-scope-lost.integration.test.ts` and probed by `security:readiness`.",
  "881_awcms_retention_anonymization_proposals.sql":
    "the retention anonymisation proposal reads who may act as checker (Issue #1834); it does not grant or widen anything."
};

function functionBodiesReadingGrants(file: string): string[] {
  const text = readFileSync(path.join(ROOT, "sql", file), "utf8");
  const code = text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
  const names = GRANT_TABLES.filter(
    (table) => table !== "awcms_access_assignments"
  );
  const pattern = new RegExp(`\\b(?:FROM|JOIN)\\s+(?:${names.join("|")})\\b`);
  const found: string[] = [];

  for (const match of code.matchAll(
    /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION[^$]*?\$(\w*)\$(.*?)\$\1\$/gs
  )) {
    if (pattern.test(match[2]!)) found.push(match[0].slice(0, 80));
  }

  return found;
}

describe("SQL functions that read grants are an enumerated list", () => {
  test("exactly the migrations in SQL_GRANT_READERS define a function that reads a grant table", () => {
    const actual = readdirSync(path.join(ROOT, "sql"))
      .filter((file) => file.endsWith(".sql"))
      .filter((file) => functionBodiesReadingGrants(file).length > 0)
      .sort();

    expect(actual).toEqual(Object.keys(SQL_GRANT_READERS).sort());
  });

  test("every entry states a reason, and grant-source.ts cross-references this file and each migration", () => {
    const source = readFileSync(
      path.join(
        ROOT,
        "src/modules/identity-access/application/grant-source.ts"
      ),
      "utf8"
    );

    expect(source).toContain("tests/grant-sql-readers.test.ts");

    for (const [file, reason] of Object.entries(SQL_GRANT_READERS)) {
      expect(reason.length).toBeGreaterThan(40);
      expect(source).toContain(`sql/${file.split("_")[0]}`);
    }
  });
});
