/**
 * Issue #1507 / ADR-0172 Decision 4 — the process-singleton classification gate.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  compareWithRegistry,
  scanSingletons,
  type SingletonRegistryEntry
} from "../scripts/lib/process-singleton-scan";
import { collectSingletons } from "../scripts/runtime-singletons-check";
import { PROCESS_SINGLETONS } from "../src/lib/server/process-singleton-registry";

const names = (text: string) =>
  scanSingletons("src/x.ts", text).map((f) => `${f.name}:${f.shape}`);

describe("scanner", () => {
  test("finds a let, a mutated Map, an exported mutable Set and a mutated array", () => {
    expect(
      names(
        [
          "let cached: string | null = null;",
          "const cache = new Map<string, number>();",
          "export function put() { cache.set('a', 1); }",
          "export const KEYS = new Set(['a']);",
          "const list: string[] = [];",
          "export function add(x: string) { list.push(x); }"
        ].join("\n")
      )
    ).toEqual([
      "cached:let",
      "cache:collection",
      "KEYS:collection",
      "list:plain_object_or_array"
    ]);
  });

  test("does not flag a constant lookup table, a ReadonlySet, or length comparisons", () => {
    expect(
      names(
        [
          "const FIXED = new Set(['a', 'b']);",
          "export const RO: ReadonlySet<string> = new Set(['a']);",
          "export const NONE: readonly string[] = [];",
          "export const has = (x: string) => FIXED.has(x) && NONE.length === 0;"
        ].join("\n")
      )
    ).toEqual([]);
  });

  test("ignores indented declarations and the inside of template literals", () => {
    expect(
      names(
        [
          "export function f() {",
          "  let local = 0;",
          "  return local;",
          "}",
          "const html = `",
          "let fromString = 1;",
          "const m = new Map(); m.set(1, 2);",
          "`;"
        ].join("\n")
      )
    ).toEqual([]);
  });

  test("sees a declaration whose type annotation spans lines", () => {
    expect(
      names(
        [
          "const registry: Map<",
          "  string,",
          "  number",
          "> = new Map();",
          "registry.set('a', 1);"
        ].join("\n")
      )
    ).toEqual(["registry:collection"]);
  });
});

describe("two-way comparison", () => {
  const entry: SingletonRegistryEntry = {
    class: "pure_or_derived",
    reason: { en: "a real english reason", id: "alasan bahasa indonesia nyata" }
  };

  test("an unclassified singleton fails", () => {
    const found = scanSingletons("src/x.ts", "let state = 0;");
    const problems = compareWithRegistry(found, {});

    expect(problems.map((p) => p.kind)).toEqual(["unclassified"]);
  });

  test("a stale row fails", () => {
    const problems = compareWithRegistry([], { "src/gone.ts#x": entry });

    expect(problems.map((p) => p.kind)).toEqual(["stale"]);
  });

  test("a classified singleton passes", () => {
    const found = scanSingletons("src/x.ts", "let state = 0;");

    expect(compareWithRegistry(found, { "src/x.ts#state": entry })).toEqual([]);
  });

  test("an unknown class, a missing reason and a coordination row without followUp fail", () => {
    const found = scanSingletons(
      "src/x.ts",
      "let a = 0;\nlet b = 0;\nlet c = 0;"
    );
    const problems = compareWithRegistry(found, {
      "src/x.ts#a": { ...entry, class: "whatever" as never },
      "src/x.ts#b": { class: "bounded_staleness", reason: { en: "", id: "x" } },
      "src/x.ts#c": { ...entry, class: "needs_coordination" }
    });

    expect(problems.filter((p) => p.kind === "invalid").length).toBe(4);
  });
});

describe("the repository", () => {
  test("every singleton under src/ is classified and no row is stale", async () => {
    const problems = compareWithRegistry(
      await collectSingletons(),
      PROCESS_SINGLETONS
    );

    expect(problems).toEqual([]);
  });

  test("a new unclassified singleton in a src/ tree is caught by the real collector", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "singletons-"));

    try {
      mkdirSync(path.join(root, "src/modules/newmod"), { recursive: true });
      writeFileSync(
        path.join(root, "src/modules/newmod/cache.ts"),
        "const perTenant = new Map<string, number>();\nexport const bump = (t: string) => perTenant.set(t, 1);\n"
      );

      const problems = compareWithRegistry(
        await collectSingletons(root),
        PROCESS_SINGLETONS
      );

      expect(problems.some((p) => p.kind === "unclassified")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the known cross-process hazards stay classified needs_coordination with a follow-up", () => {
    for (const key of [
      "src/lib/security/rate-limit.ts#buckets",
      "src/lib/security/public-form-challenge.ts#burned",
      "src/modules/identity-access/application/policy-cache.ts#cache"
    ]) {
      expect(PROCESS_SINGLETONS[key]?.class, key).toBe("needs_coordination");
      expect(PROCESS_SINGLETONS[key]?.followUp, key).toBeTruthy();
    }
  });
});
