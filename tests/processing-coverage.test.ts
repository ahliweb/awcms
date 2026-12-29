/**
 * The list of what stops by itself for a restricted person tells the truth
 * (Issue #2403, ADR-0203 section 2): a line says `asks` exactly when the code of
 * that module asks. Both ways of asking are looked for: the port, and the
 * condition of the purge by age.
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
    }
  }

  for (const module of listModules()) {
    const asks = (module.dataLifecycle ?? []).some(
      ({ purgeableRows }) =>
        purgeableRows?.rows === "only" &&
        purgeableRows.anyOf.every((group) =>
          group.some((condition) => "personVia" in condition)
        )
    );

    if (asks) found.add(`${module.key} a purge`);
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

    expect(claimed.sort()).toEqual(asking());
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
    expect(CONTINUABLE_PROCESSING).not.toContain("other_purges");
    expect(CONTINUABLE_PROCESSING).not.toContain("security");
    expect(CONTINUABLE_PROCESSING).toContain("payroll_run");
  });
});
