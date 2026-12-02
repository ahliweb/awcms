/**
 * `ModuleDescriptor.migrationSettings` (Issue #1470): non-tenant session settings
 * a module's migrations may read, held under the central ceiling by
 * `scripts/lib/module-migration-settings.ts`.
 *
 * Every refusal is driven with a planted declaration so each control has a test
 * that goes red when the control is removed.
 */
import { describe, expect, test } from "bun:test";

import {
  CENTRAL_ALLOWED_OTHER_GUCS,
  effectiveAllowedGucs,
  TENANT_GUC,
  validateModuleMigrationSettings
} from "../scripts/lib/module-migration-settings";
import { listModules } from "../src/modules";

const REASON =
  "Switches the digest batch size; carries no authorization decision.";
const NAME = "awcms.demo_mod.digest_batch";
const READS = new Set([NAME, "awcms.demo_mod.other"]);

const run = (
  setting: { name: string; reason: string },
  reads: ReadonlySet<string> = READS,
  key = "demo_mod"
) =>
  validateModuleMigrationSettings(
    [{ key, migrationSettings: [setting] }],
    reads
  );

describe("the central ceiling on a declared setting", () => {
  test("a clean declaration is accepted and becomes allowed", () => {
    const planted = [
      { key: "demo_mod", migrationSettings: [{ name: NAME, reason: REASON }] }
    ];
    const { names, problems } = validateModuleMigrationSettings(planted, READS);
    const { allowed } = effectiveAllowedGucs(planted, READS);

    expect(problems).toEqual([]);
    expect(names).toEqual([NAME]);
    expect(allowed.has(NAME)).toBe(true);
    // Central entries are still allowed, and an undeclared name is not.
    expect(allowed.has("transaction_isolation")).toBe(true);
    expect(allowed.has("awcms.demo_mod.other")).toBe(false);
    expect(allowed.has(TENANT_GUC)).toBe(false);
  });

  test("nothing declared allows exactly the central list", () => {
    const { allowed, problems } = effectiveAllowedGucs(
      [{ key: "demo_mod" }],
      READS
    );

    expect(problems).toEqual([]);
    expect([...allowed].sort()).toEqual([...CENTRAL_ALLOWED_OTHER_GUCS].sort());
  });

  test("the tenant GUC and an app.* name are refused with the tenant-GUC reason", () => {
    for (const name of [TENANT_GUC, "app.anything"]) {
      const { names, problems } = run(
        { name, reason: REASON },
        new Set([name])
      );

      expect(problems[0]!.message).toContain("tenant GUC");
      expect(names).toEqual([]);
    }
  });

  test("a tenant look-alike under the module prefix is refused", () => {
    for (const name of [
      "awcms.demo_mod.tenant_id",
      "awcms.demo_mod.current_tenant"
    ]) {
      const { names, problems } = run(
        { name, reason: REASON },
        new Set([name])
      );

      expect(problems.length).toBeGreaterThan(0);
      expect(names).toEqual([]);
    }
  });

  test("a name not bound to the declaring module is refused", () => {
    for (const name of [
      "awcms.other_mod.digest_batch",
      // Same length as the real prefix, so only the prefix check can refuse it.
      "awcms.demo_nod.digest_batch",
      "awcms.realtime_wake",
      "transaction_isolation",
      "awcms.demo_mod_extra.x",
      "digest_batch"
    ]) {
      const { names, problems } = run(
        { name, reason: REASON },
        new Set([name])
      );

      expect(problems.length).toBeGreaterThan(0);
      expect(names).toEqual([]);
    }
  });

  test("a malformed segment (case, dots, empty, traversal) is refused", () => {
    for (const segment of ["Upper", "a.b", "", "x-y", "9x"]) {
      const name = `awcms.demo_mod.${segment}`;
      const { names, problems } = run(
        { name, reason: REASON },
        new Set([name])
      );

      expect(problems.length).toBeGreaterThan(0);
      expect(names).toEqual([]);
    }
  });

  test("a setting no migration reads is stale and refused", () => {
    const { names, problems } = run(
      { name: NAME, reason: REASON },
      new Set(["awcms.demo_mod.other"])
    );

    expect(problems[0]!.message).toContain("read by no migration");
    expect(names).toEqual([]);
  });

  test("a central entry cannot be repeated, a name cannot be declared twice", () => {
    const repeats = validateModuleMigrationSettings(
      [
        { key: "demo_mod", migrationSettings: [{ name: NAME, reason: REASON }] }
      ],
      READS,
      new Set([NAME])
    );
    const twice = validateModuleMigrationSettings(
      [
        {
          key: "demo_mod",
          migrationSettings: [
            { name: NAME, reason: REASON },
            { name: NAME, reason: REASON }
          ]
        }
      ],
      READS
    );

    expect(repeats.problems[0]!.message).toContain("central allow-list");
    expect(repeats.names).toEqual([]);
    expect(twice.problems[0]!.message).toContain("more than once");
    expect(twice.names).toEqual([NAME]);
  });

  test("a blank or label-sized reason is refused", () => {
    for (const reason of ["", "  ", "switch"]) {
      const { names, problems } = run({ name: NAME, reason });

      expect(problems[0]!.message).toContain("reason");
      expect(names).toEqual([]);
    }
  });
});

describe("the real registry", () => {
  test("no module declares a setting that breaks the ceiling", () => {
    const declared = listModules().flatMap(
      (module) => module.migrationSettings ?? []
    );
    const { problems } = validateModuleMigrationSettings(
      listModules(),
      new Set(declared.map((setting) => setting.name))
    );

    expect(problems).toEqual([]);
  });
});
