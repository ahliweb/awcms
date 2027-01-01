/**
 * The list of what stops by itself for a restricted person tells the truth
 * (Issue #2403, ADR-0203 section 2): a line says `asks` exactly when the code of
 * that module asks. All ways of asking are looked for: the port, the condition
 * of the purge by age (in the descriptor, or in the DELETE of a queue purge of
 * its own), and the condition inside the SQL functions of the automatic erasure.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { listModules } from "../src/modules";
import {
  CONTINUABLE_PROCESSING,
  PROCESSING_COVERAGE
} from "../src/modules/data-lifecycle/domain/processing-coverage";

const MODULES = join(import.meta.dir, "../src/modules");
const PURGE = "_purge";
const SQL = join(import.meta.dir, "../sql");

/** Every function that lists, tells or completes an automatic erasure. */
const AUTOMATIC_ERASURE_FUNCTIONS = [
  "awcms_retention_anonymization_due",
  "awcms_retained_profile_eligible",
  "awcms_profile_erasure_notice_candidates",
  "awcms_subject_requests_erasure_notice_guard"
];

/** The body of the definition of `name` that the migrations leave in force. */
export function latestFunctionBody(name: string): string {
  const pattern = new RegExp(
    `CREATE OR REPLACE FUNCTION ${name}\\([^$]*?\\$(\\w*)\\$([\\s\\S]*?)\\$\\1\\$`,
    "g"
  );
  const migrations = readdirSync(SQL)
    .filter((file) => file.endsWith(".sql"))
    .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
  let body = "";

  for (const file of migrations) {
    for (const match of readFileSync(join(SQL, file), "utf8").matchAll(
      pattern
    )) {
      body = match[2]!;
    }
  }

  return body;
}

/** `module_key processing` of every call of the port, with a literal kind. */
export function portCalls(source: string): string[] {
  const calls = source.split(".restrictedProfiles(").slice(1);

  return calls.map(
    (rest) =>
      /^[^;]*?"([a-z_]+)"\s*\)/.exec(rest)?.[1] ??
      "a kind that is not a literal"
  );
}

function asking(): string[] {
  const found = new Set<string>();

  for (const directory of readdirSync(MODULES, { withFileTypes: true })) {
    if (!directory.isDirectory()) continue;

    const key = directory.name.replaceAll("-", "_");

    for (const file of readdirSync(join(MODULES, directory.name), {
      recursive: true
    }) as string[]) {
      if (!file.endsWith(".ts")) continue;

      const source = readFileSync(join(MODULES, directory.name, file), "utf8");

      for (const kind of portCalls(source)) found.add(`${key} ${kind}`);

      // The follow-up purge asks `crm_leads`, which owns the link.
      if (source.includes(".listHeldLeadIds(")) found.add(`${key} a purge`);

      if (
        /(-queue-purge|retention-purge|comment-retention|form-draft-purge|intake-poster)\.ts$/.test(
          file
        ) &&
        source.includes("awcms_processing_restrictions")
      ) {
        found.add(`${key} a purge`);
      }
    }
  }

  for (const module of listModules()) {
    const asks = (module.dataLifecycle ?? []).some(
      ({ purgeableRows, restrictionHolds }) =>
        restrictionHolds !== undefined ||
        (purgeableRows?.rows === "only" &&
          purgeableRows.anyOf.every((group) =>
            group.some(
              (condition) =>
                "personVia" in condition || "personByAddress" in condition
            )
          ))
    );

    if (asks) found.add(`${module.key} a purge`);
  }

  if (
    AUTOMATIC_ERASURE_FUNCTIONS.every((name) =>
      latestFunctionBody(name).includes("awcms_processing_restrictions")
    )
  ) {
    found.add("data_lifecycle automatic_erasure");
  }

  // The lead sweep and its notice ask inside their SQL functions (sql/1311).
  if (
    ["awcms_crm_lead_retention_due", "awcms_crm_lead_erasure_notice_due"].every(
      (name) =>
        latestFunctionBody(name).includes("awcms_processing_restrictions")
    )
  ) {
    found.add("crm_leads a purge");
  }

  return [...found].sort();
}

describe("processing coverage", () => {
  test("a line says that it asks exactly when the module asks", () => {
    const claimed = PROCESSING_COVERAGE.filter((entry) => entry.asks).flatMap(
      ({ processing, modules }) =>
        modules.map(
          (key) =>
            `${key} ${processing.endsWith(PURGE) ? "a purge" : processing}`
        )
    );

    // Two lines may name one module's purge.
    expect([...new Set(claimed)].sort()).toEqual(asking());
  });

  test("a call that hides its kind is found too", () => {
    expect(
      portCalls(
        'await port.restrictedProfiles(tx, tenant, [id], "payroll_run");'
      )
    ).toEqual(["payroll_run"]);
    expect(
      portCalls("await port.restrictedProfiles(tx, tenant, ids, kind);")
    ).toEqual(["a kind that is not a literal"]);
  });

  test("it names each kind once, and only modules that exist", () => {
    const kinds = PROCESSING_COVERAGE.map((entry) => entry.processing);
    const known = new Set(listModules().map((module) => module.key));

    expect(new Set(kinds).size).toBe(kinds.length);
    expect(
      PROCESSING_COVERAGE.flatMap((entry) => [...entry.modules]).filter(
        (key) => !known.has(key)
      )
    ).toEqual([]);
  });

  test("a deletion by age and security cannot be named as going on", () => {
    expect(CONTINUABLE_PROCESSING).not.toContain("location_verdict_purge");
    expect(CONTINUABLE_PROCESSING).not.toContain("automatic_erasure");
    expect(CONTINUABLE_PROCESSING).not.toContain("message_purge");
    expect(CONTINUABLE_PROCESSING).not.toContain("visit_and_comment_purge");
    expect(CONTINUABLE_PROCESSING).not.toContain("draft_and_sign_up_purge");
    expect(CONTINUABLE_PROCESSING).not.toContain("lead_and_record_purge");
    expect(CONTINUABLE_PROCESSING).not.toContain("history_purge");
    expect(CONTINUABLE_PROCESSING).not.toContain("other_purges");
    expect(CONTINUABLE_PROCESSING).not.toContain("security");
    expect(CONTINUABLE_PROCESSING).toContain("payroll_run");
  });
});
