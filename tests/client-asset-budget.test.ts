/**
 * `build:asset-budget:check` — the C6 gate, driven with planted fixtures.
 *
 * The live `dist/client` passing proves little: the budgets were derived from
 * it. What has to hold is that the gate FAILS on the shapes it exists for — a
 * surface over budget, a single oversized file inside a healthy total, a
 * missing `dist/client`, an empty one, and (since ADR-0101) an asset whose
 * audience nobody declared — and passes only the under-budget shape.
 *
 * Every case plants its own directory under a temp root and hands explicit
 * budgets AND an explicit registry to `evaluateBudget`, so the tests stay
 * pinned to behaviour, not to whatever the real constants are this month.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { listModules } from "../src/modules";
import {
  APP_BUDGET_BYTES,
  MODULE_ASSET_ALLOWANCE_CEILING_BYTES,
  TOTAL_MODULE_ASSET_ALLOWANCE_CEILING_BYTES,
  classifyAsset,
  collectModuleAllowances,
  discountBrandOverride,
  evaluateBudget,
  formatFailure,
  measureClientAssets,
  FONT_BUDGET_BYTES,
  PER_FILE_BUDGET_BYTES,
  PUBLIC_ASSET_AUDIENCE,
  READER_BUDGET_BYTES,
  type Audience,
  type Budget
} from "../scripts/client-asset-budget";

const BUDGET: Budget = {
  readerBudgetBytes: 100,
  appBudgetBytes: 100,
  fontBudgetBytes: 100,
  perFileBudgetBytes: 60,
  // ADR-0120 — stylesheets carry their own per-file ceiling. Deliberately
  // DIFFERENT from the script one in this fixture, so a test that mixes them up
  // fails instead of passing by coincidence.
  perFileCssBudgetBytes: 90
};

/** Two declared public files, so fixtures can exercise both audiences. */
const REGISTRY: Readonly<Record<string, Audience>> = {
  "css/reader.css": "reader",
  "worker.js": "app"
};

const tempRoots: string[] = [];

async function plantDirectory(files: Record<string, number>): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "client-asset-budget-"));
  tempRoots.push(root);

  for (const [relative, bytes] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, "x".repeat(bytes));
  }

  return root;
}

/** The two declared files at a negligible size, so a case can ignore them. */
const DECLARED_BASELINE = { "css/reader.css": 1, "worker.js": 1 };

afterEach(async () => {
  await Promise.all(
    tempRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true }))
  );
});

describe("measureClientAssets", () => {
  test("sums nested files and sorts them largest-first", async () => {
    const root = await plantDirectory({
      "_astro/small.js": 10,
      "_astro/nested/big.css": 30
    });

    const measurement = await measureClientAssets(root);

    expect(measurement.totalBytes).toBe(40);
    expect(measurement.files.map((file) => file.bytes)).toEqual([30, 10]);
  });

  test("a missing directory rejects instead of measuring zero", async () => {
    await expect(
      measureClientAssets(path.join(os.tmpdir(), "definitely-not-here-590"))
    ).rejects.toThrow();
  });
});

describe("classifyAsset", () => {
  test("_astro output is app-surface structurally, with no list to maintain", () => {
    expect(classifyAsset("_astro/anything.Ab12.js", REGISTRY)).toBe("app");
    expect(classifyAsset("_astro/nested/deep.css", REGISTRY)).toBe("app");
  });

  test("a public/ file takes the audience the registry declares", () => {
    expect(classifyAsset("css/reader.css", REGISTRY)).toBe("reader");
    expect(classifyAsset("worker.js", REGISTRY)).toBe("app");
  });

  test("an undeclared public/ file classifies as nothing, not as a default", () => {
    // The whole point: silence must not resolve to an audience. If this
    // returned "app", a reader-facing file could be added and counted against
    // the loose budget — which is the defect ADR-0101 exists to prevent.
    expect(classifyAsset("css/surprise.css", REGISTRY)).toBeUndefined();
  });
});

describe("evaluateBudget", () => {
  test("under both budgets passes", async () => {
    const root = await plantDirectory({
      ...DECLARED_BASELINE,
      "_astro/a.js": 40
    });

    const report = evaluateBudget(
      await measureClientAssets(root),
      BUDGET,
      REGISTRY
    );

    expect(report.ok).toBe(true);
    expect(report.overReader).toBe(false);
    expect(report.overApp).toBe(false);
    expect(report.oversizedFiles).toEqual([]);
  });

  test("reader over budget fails while the app surface stays healthy", async () => {
    const root = await plantDirectory({
      "css/reader.css": 101,
      "worker.js": 1
    });

    const report = evaluateBudget(
      await measureClientAssets(root),
      BUDGET,
      REGISTRY
    );

    expect(report.ok).toBe(false);
    expect(report.overReader).toBe(true);
    expect(report.overApp).toBe(false);
    expect(report.readerBytes).toBe(101);
  });

  test("app over budget fails while the reader surface stays healthy", async () => {
    const root = await plantDirectory({
      ...DECLARED_BASELINE,
      "_astro/a.js": 50,
      "_astro/b.js": 50
    });

    const report = evaluateBudget(
      await measureClientAssets(root),
      BUDGET,
      REGISTRY
    );

    expect(report.ok).toBe(false);
    expect(report.overApp).toBe(true);
    expect(report.overReader).toBe(false);
  });

  test("reader growth is NOT absorbed by app headroom — the split's whole point", async () => {
    // Before ADR-0101 these 101 reader bytes were summed with everything else
    // against one ceiling, so app headroom paid for reader growth and the gate
    // stayed green. Here the app surface is nearly empty and it still fails.
    const root = await plantDirectory({
      "css/reader.css": 101,
      "worker.js": 1
    });

    const report = evaluateBudget(
      await measureClientAssets(root),
      BUDGET,
      REGISTRY
    );

    expect(report.totalBytes).toBeLessThan(
      BUDGET.readerBudgetBytes + BUDGET.appBudgetBytes
    );
    expect(report.ok).toBe(false);
  });

  test("an undeclared public/ asset fails, naming the file", async () => {
    const root = await plantDirectory({
      ...DECLARED_BASELINE,
      "css/snuck-in.css": 5
    });

    const measurement = await measureClientAssets(root);
    const report = evaluateBudget(measurement, BUDGET, REGISTRY);

    expect(report.ok).toBe(false);
    expect(report.undeclared).toEqual([{ path: "css/snuck-in.css", bytes: 5 }]);
    expect(formatFailure(report, measurement, BUDGET).join("\n")).toContain(
      "css/snuck-in.css"
    );
  });

  test("an undeclared asset counts against NEITHER budget", async () => {
    // It must not be quietly absorbed: a file nobody classified has to fail
    // loudly rather than inflate one surface's number and pass.
    const root = await plantDirectory({
      ...DECLARED_BASELINE,
      "mystery.js": 40
    });

    const report = evaluateBudget(
      await measureClientAssets(root),
      BUDGET,
      REGISTRY
    );

    expect(report.readerBytes).toBe(1);
    expect(report.appBytes).toBe(1);
    expect(report.totalBytes).toBe(42);
  });

  test("a declared file the build did not emit fails as a stale registry", async () => {
    const root = await plantDirectory({ "css/reader.css": 10 });

    const measurement = await measureClientAssets(root);
    const report = evaluateBudget(measurement, BUDGET, REGISTRY);

    expect(report.ok).toBe(false);
    expect(report.missing).toEqual(["worker.js"]);
    expect(formatFailure(report, measurement, BUDGET).join("\n")).toContain(
      "worker.js"
    );
  });

  test("one oversized file fails even when both surfaces are healthy", async () => {
    const root = await plantDirectory({
      ...DECLARED_BASELINE,
      "_astro/chunk.js": 70
    });

    const report = evaluateBudget(
      await measureClientAssets(root),
      BUDGET,
      REGISTRY
    );

    expect(report.ok).toBe(false);
    expect(report.overApp).toBe(false);
    expect(report.oversizedFiles).toEqual([
      { path: "_astro/chunk.js", bytes: 70, budgetBytes: 60 }
    ]);
  });

  test("an empty directory fails — the build always emits assets", async () => {
    const root = await plantDirectory({});

    const report = evaluateBudget(
      await measureClientAssets(root),
      BUDGET,
      REGISTRY
    );

    expect(report.ok).toBe(false);
    expect(report.empty).toBe(true);
  });

  test("exactly on budget passes: the limit is exceed, not reach", async () => {
    const root = await plantDirectory({
      "css/reader.css": 100,
      "worker.js": 1
    });

    const report = evaluateBudget(
      await measureClientAssets(root),
      BUDGET,
      REGISTRY
    );

    expect(report.readerBytes).toBe(100);
    expect(report.overReader).toBe(false);
  });
});

describe("formatFailure", () => {
  test("names the broken surface and lists the five largest files", async () => {
    const root = await plantDirectory({
      ...DECLARED_BASELINE,
      "_astro/a.js": 90,
      "_astro/b.js": 26,
      "_astro/c.js": 25,
      "_astro/d.js": 24,
      "_astro/e.js": 23,
      "_astro/f.js": 22
    });

    const measurement = await measureClientAssets(root);
    const report = evaluateBudget(measurement, BUDGET, REGISTRY);
    const lines = formatFailure(report, measurement, BUDGET).join("\n");

    expect(report.ok).toBe(false);
    expect(lines).toContain("APP assets");
    expect(lines).toContain("a.js");
    expect(lines).toContain("e.js");
    // Only the five largest are listed; the sixth stays out.
    expect(lines).not.toContain("f.js");
  });

  test("a reader breach says READER, so the reader budget is not mistaken for the app one", async () => {
    const root = await plantDirectory({
      "css/reader.css": 101,
      "worker.js": 1
    });

    const measurement = await measureClientAssets(root);
    const report = evaluateBudget(measurement, BUDGET, REGISTRY);
    const lines = formatFailure(report, measurement, BUDGET).join("\n");

    expect(lines).toContain("READER assets");
    expect(lines).not.toContain("APP assets");
  });
});

describe("the real budget constants and registry", () => {
  test("the per-file rule stays reachable on the app surface", () => {
    // A per-file budget at or above the APP budget would make one of the two
    // rules unreachable there — the gate would still print OK.
    expect(PER_FILE_BUDGET_BYTES).toBeGreaterThan(0);
    expect(APP_BUDGET_BYTES).toBeGreaterThan(PER_FILE_BUDGET_BYTES);
  });

  test("the reader surface budget and the per-file cap are independent rules", () => {
    // ADR-0101 kept the reader budget BELOW the per-file cap so the surface
    // budget always fired first. Issue #1369 (ADR-0166) raised the reader budget
    // above it, on purpose: the per-file rule is now reachable on the reader
    // surface too, which is the stricter direction (one file over the cap fails
    // by itself). What is asserted is that both rules exist and are positive,
    // not an ordering nobody has a reason to keep.
    expect(READER_BUDGET_BYTES).toBeGreaterThan(0);
    expect(PER_FILE_BUDGET_BYTES).toBeGreaterThan(0);
  });

  test("the reading-preferences assets are declared, and as reader weight", () => {
    // They load on every public page, so they are reader weight whatever the
    // feature's size; declaring them anywhere else would hide the cost.
    for (const file of [
      "js/a11y-early.js",
      "js/a11y-panel.js",
      "css/public-a11y.css"
    ]) {
      expect(PUBLIC_ASSET_AUDIENCE[file]).toBe("reader");
    }
  });

  test("every declared audience is one of the three known values", () => {
    for (const audience of Object.values(PUBLIC_ASSET_AUDIENCE)) {
      expect(["reader", "app", "font"]).toContain(audience);
    }
  });

  // ADR-0120. The font budget's whole argument is that a 104 KB step change
  // inside the app ceiling would have destroyed an instrument that catches
  // 600 B steps. That argument only holds while the two are separate numbers,
  // so assert the separation rather than trusting the docblock to survive.
  test("fonts are measured against their own ceiling, not the app one", () => {
    const fonts = Object.entries(PUBLIC_ASSET_AUDIENCE)
      .filter(([, audience]) => audience === "font")
      .map(([file]) => file);

    expect(fonts.length).toBeGreaterThan(0);

    for (const file of fonts) {
      expect(file.startsWith("fonts/")).toBe(true);
      expect(classifyAsset(file)).toBe("font");
    }

    expect(FONT_BUDGET_BYTES).toBeGreaterThan(0);
    expect(FONT_BUDGET_BYTES).not.toBe(APP_BUDGET_BYTES);
  });

  // A font subset's size is set by the glyph count of a script, not by anything
  // a reviewer can split — so the per-file rule, whose premise is "an island
  // bundled a dependency", must not fire on one. `jetbrains-mono-latin.woff2`
  // is 31,432 B against a 27,000 B script ceiling, so this exemption is load
  // bearing today rather than hypothetical.
  test("a font over the per-file script budget is not reported oversized", () => {
    const report = evaluateBudget(
      {
        totalBytes: 40_000,
        files: [{ path: "fonts/big.woff2", bytes: 40_000 }]
      },
      BUDGET,
      { "fonts/big.woff2": "font" }
    );

    expect(report.oversizedFiles).toEqual([]);
    expect(report.fontBytes).toBe(40_000);
    expect(report.overFont).toBe(true);
  });

  // The stylesheet ceiling is a SEPARATE number, and the fixture sets it above
  // the script one, so a file that passes as CSS and fails as JS proves the
  // gate is reading the extension rather than one shared constant.
  test("a stylesheet is measured against the CSS per-file budget", () => {
    const report = evaluateBudget(
      {
        totalBytes: 70,
        files: [{ path: "_astro/admin.css", bytes: 70 }]
      },
      BUDGET,
      {}
    );

    expect(report.oversizedFiles).toEqual([]);
  });

  test("the registry is frozen, so a consumer cannot widen it at runtime", () => {
    expect(Object.isFrozen(PUBLIC_ASSET_AUDIENCE)).toBe(true);
  });

  test("at least one asset is declared reader-facing", () => {
    // If this ever reaches zero, the reader budget has stopped measuring
    // anything and would pass no matter what the public pages ship.
    expect(
      Object.values(PUBLIC_ASSET_AUDIENCE).filter((a) => a === "reader").length
    ).toBeGreaterThan(0);
  });
});

describe("brand override discount (#1355)", () => {
  const tokens = Bun.file("src/styles/tokens.css").text();

  async function fullOverrideBytes(): Promise<number> {
    const {
      BRAND_OVERRIDE_FAMILIES,
      parseBrandOverride,
      renderBrandOverrideCss,
      readTokenBlock
    } = await import("../src/lib/ui/brand-token-override");
    const source = await tokens;
    const names = [...readTokenBlock(source, ":root {").keys()].filter((n) =>
      BRAND_OVERRIDE_FAMILIES.some((f) => n === f || n.startsWith(`${f}-`))
    );
    const all = Object.fromEntries(names.map((n) => [n, "#abcdef"]));
    const css = renderBrandOverrideCss(
      parseBrandOverride({ light: all, dark: all }, source)
    );

    return Buffer.byteLength(css);
  }

  test("the override is bounded: every allow-listed token in both schemes stays small", async () => {
    expect(await fullOverrideBytes()).toBeLessThan(2_500);
  });

  test("a full override does not fail the app budget, but non-override growth still does", async () => {
    const overrideBytes = await fullOverrideBytes();
    const carrier = "_astro/motion.x.css";
    const at = (bytes: number) => ({
      totalBytes: bytes,
      files: [{ path: carrier, bytes }]
    });
    const budget = {
      ...BUDGET,
      appBudgetBytes: 1_000,
      perFileCssBudgetBytes: 1_000_000
    };
    const run = (bytes: number, discount: number) =>
      evaluateBudget(
        discountBrandOverride(at(bytes), new Set([carrier]), discount),
        budget,
        {}
      );

    // exactly at budget before the override: passes with the override added
    expect(run(1_000 + overrideBytes, overrideBytes).overApp).toBe(false);
    // one non-override byte over: still caught
    expect(run(1_001 + overrideBytes, overrideBytes).overApp).toBe(true);
    // no override: identical behaviour
    expect(run(1_001, 0).overApp).toBe(true);
    expect(run(1_000, 0).overApp).toBe(false);
  });
});

/**
 * Issue #1461 — per-module client-asset allowances, summed by the gate.
 *
 * The properties that make this safe are all refusals, so each test below is
 * written to go RED if its control is removed (mutations are listed in the PR).
 */
describe("per-module client asset allowances (#1461)", () => {
  const REASON = "Inbox screen script for the picker (#1486).";

  /** `bytes` of APP weight in files of at most 50 B, under the 60 B per-file budget. */
  /** Only `_astro/*` is planted, so the registry must declare nothing. */
  const NO_PUBLIC_FILES: Readonly<Record<string, Audience>> = {};

  const appFiles = (bytes: number): Record<string, number> => {
    const files: Record<string, number> = {};
    for (let left = bytes, index = 0; left > 0; index += 1) {
      files[`_astro/app-${index}.js`] = Math.min(50, left);
      left -= 50;
    }
    return files;
  };

  test("a deployment that declares nothing is judged by the central budget alone", async () => {
    const measurement = await measureClientAssets(
      await plantDirectory(appFiles(100))
    );

    const report = evaluateBudget(measurement, BUDGET, NO_PUBLIC_FILES);
    expect(report.effectiveAppBudgetBytes).toBe(100);
    expect(report.moduleAppAllowanceBytes).toBe(0);
    expect(report.ok).toBe(true);

    const over = evaluateBudget(
      await measureClientAssets(await plantDirectory(appFiles(101))),
      BUDGET,
      NO_PUBLIC_FILES
    );
    expect(over.overApp).toBe(true);
    expect(over.ok).toBe(false);
  });

  test("an allowance is added to the APP budget, and only that much", async () => {
    const budget: Budget = { ...BUDGET, moduleAppAllowanceBytes: 30 };

    const within = evaluateBudget(
      await measureClientAssets(await plantDirectory(appFiles(130))),
      budget,
      NO_PUBLIC_FILES
    );
    expect(within.effectiveAppBudgetBytes).toBe(130);
    expect(within.overApp).toBe(false);
    expect(within.ok).toBe(true);

    const over = evaluateBudget(
      await measureClientAssets(await plantDirectory(appFiles(131))),
      budget,
      NO_PUBLIC_FILES
    );
    expect(over.overApp).toBe(true);
    expect(over.ok).toBe(false);
  });

  test("an allowance relaxes neither the reader, font nor per-file budgets", async () => {
    const budget: Budget = { ...BUDGET, moduleAppAllowanceBytes: 10_000 };

    const reader = evaluateBudget(
      await measureClientAssets(
        await plantDirectory({ "css/reader.css": 101 })
      ),
      budget,
      { "css/reader.css": "reader" }
    );
    expect(reader.overReader).toBe(true);

    // 61 B script: over the 60 B per-file budget, well inside the APP total.
    const perFile = evaluateBudget(
      await measureClientAssets(await plantDirectory({ "_astro/big.js": 61 })),
      budget,
      NO_PUBLIC_FILES
    );
    expect(perFile.overApp).toBe(false);
    expect(perFile.oversizedFiles).toHaveLength(1);
    expect(perFile.ok).toBe(false);
  });

  test("a refused declaration fails the gate even when the bytes fit", async () => {
    const report = evaluateBudget(
      await measureClientAssets(await plantDirectory(appFiles(10))),
      { ...BUDGET, moduleAllowanceProblems: ["module x: nope"] },
      NO_PUBLIC_FILES
    );

    expect(report.overApp).toBe(false);
    expect(report.ok).toBe(false);
    expect(
      formatFailure(report, { totalBytes: 10, files: [] }, BUDGET).join("\n")
    ).toContain("module x: nope");
  });

  test("collectModuleAllowances sums valid declarations and ignores modules without one", () => {
    const summary = collectModuleAllowances([
      { key: "a", clientAssetAllowance: { appBytes: 1_000, reason: REASON } },
      { key: "b" },
      { key: "c", clientAssetAllowance: { appBytes: 250, reason: REASON } }
    ]);

    expect(summary).toEqual({ totalBytes: 1_250, problems: [] });
  });

  test("a non-positive or non-integer figure is refused and contributes nothing", () => {
    for (const appBytes of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const summary = collectModuleAllowances([
        { key: "a", clientAssetAllowance: { appBytes, reason: REASON } }
      ]);

      expect(summary.totalBytes).toBe(0);
      expect(summary.problems).toHaveLength(1);
      expect(summary.problems[0]).toContain("positive integer");
    }
  });

  test("one module cannot exceed the central per-module ceiling", () => {
    const summary = collectModuleAllowances([
      {
        key: "greedy",
        clientAssetAllowance: {
          appBytes: MODULE_ASSET_ALLOWANCE_CEILING_BYTES + 1,
          reason: REASON
        }
      },
      {
        key: "exact",
        clientAssetAllowance: {
          appBytes: MODULE_ASSET_ALLOWANCE_CEILING_BYTES,
          reason: REASON
        }
      }
    ]);

    // The greedy one is refused outright (not clamped); the exact one counts.
    expect(summary.totalBytes).toBe(MODULE_ASSET_ALLOWANCE_CEILING_BYTES);
    expect(summary.problems).toHaveLength(1);
    expect(summary.problems[0]).toContain("module greedy");
    expect(summary.problems[0]).toContain("per-module ceiling");
  });

  test("a declaration with no real reason is refused", () => {
    for (const reason of ["", "   ", "too short", undefined as never]) {
      const summary = collectModuleAllowances([
        { key: "a", clientAssetAllowance: { appBytes: 100, reason } }
      ]);

      expect(summary.totalBytes).toBe(0);
      expect(summary.problems).toHaveLength(1);
      expect(summary.problems[0]).toContain("reason");
    }
  });

  test("many modest declarations cannot sum past the central total ceiling", () => {
    const perModule = 1_000;
    const count = TOTAL_MODULE_ASSET_ALLOWANCE_CEILING_BYTES / perModule + 1;
    const modules = Array.from({ length: count }, (_, index) => ({
      key: `m${index}`,
      clientAssetAllowance: { appBytes: perModule, reason: REASON }
    }));

    const summary = collectModuleAllowances(modules);

    // Over the sum ceiling NONE of them count, and the gate is told why.
    expect(summary.totalBytes).toBe(0);
    expect(summary.problems).toHaveLength(1);
    expect(summary.problems[0]).toContain("central ceiling");

    // One fewer is exactly at the ceiling and passes.
    expect(collectModuleAllowances(modules.slice(1))).toEqual({
      totalBytes: TOTAL_MODULE_ASSET_ALLOWANCE_CEILING_BYTES,
      problems: []
    });
  });

  test("the registered modules' declarations are all valid, and the migration kept the effective budget", () => {
    const summary = collectModuleAllowances(listModules());

    expect(summary.problems).toEqual([]);
    expect(
      listModules()
        .filter((module) => module.clientAssetAllowance !== undefined)
        .map((module) => module.key)
    ).toEqual(
      expect.arrayContaining(["omnichannel_inbox", "website_engagement"])
    );

    // Before #1461 the figure was 406,995 B in one constant. Moving two raises
    // onto their modules must not have lowered what the gate accepts; later
    // raises may only increase it.
    expect(APP_BUDGET_BYTES + summary.totalBytes).toBeGreaterThanOrEqual(
      406_995
    );
  });
});
