/**
 * `deps:audit:check` blocks on high/critical advisories, and the exception
 * list cannot rot.
 *
 * Pure evaluation against synthetic reports — no registry, no `bun audit` run.
 * The shapes below are copied from real `bun audit --json` output taken on
 * 2026-08-08, when the repo had three open `high` advisories and no gate.
 */
import { describe, expect, test } from "bun:test";

import {
  compareVersions,
  evaluateAudit,
  findBelowMinimum,
  parseAuditOutput,
  readLockedPackages,
  type AuditReport
} from "../scripts/dependency-audit-check";
import { MINIMUM_PATCHED_VERSIONS } from "../scripts/dependency-minimum-patched";
import {
  EXCEPTIONS,
  type AuditException
} from "../scripts/dependency-audit-exceptions";

const NANOID_URL = "https://github.com/advisories/GHSA-2v37-7h3g-55p8";
const JSYAML_URL = "https://github.com/advisories/GHSA-5p4m-2wfm-xmqj";

/** The exact report shape that was open on `main` before the gate landed. */
const REAL_REPORT: AuditReport = {
  "js-yaml": [
    {
      id: 1138114,
      url: JSYAML_URL,
      title: "JS-YAML: Quadratic CPU consumption in !!omap resolution",
      severity: "high",
      vulnerable_versions: ">=3.0.0 <3.15.1"
    },
    {
      id: 1138115,
      url: JSYAML_URL,
      title: "JS-YAML: Quadratic CPU consumption in !!omap resolution",
      severity: "high",
      vulnerable_versions: ">=4.0.0 <4.3.1"
    }
  ],
  nanoid: [
    {
      id: 1138813,
      url: NANOID_URL,
      title:
        "nanoid: custom generators can loop indefinitely when size is zero",
      severity: "high",
      vulnerable_versions: "<3.3.17"
    }
  ]
};

describe("evaluateAudit", () => {
  test("a clean report passes", () => {
    const result = evaluateAudit({}, []);

    expect(result.ok).toBe(true);
    expect(result.blocking).toHaveLength(0);
  });

  test("the three advisories that were actually open on main all block", () => {
    const result = evaluateAudit(REAL_REPORT, []);

    expect(result.ok).toBe(false);
    expect(result.blocking).toHaveLength(3);
    expect(result.violations.join("\n")).toContain("nanoid");
    expect(result.violations.join("\n")).toContain("js-yaml");
  });

  test("moderate and low are reported but never block", () => {
    const result = evaluateAudit(
      {
        "some-dev-tool": [
          {
            id: 1,
            url: "https://example.invalid/a",
            title: "moderate thing",
            severity: "moderate",
            vulnerable_versions: "<1.0.0"
          },
          {
            id: 2,
            url: "https://example.invalid/b",
            title: "low thing",
            severity: "low",
            vulnerable_versions: "<1.0.0"
          }
        ]
      },
      []
    );

    expect(result.ok).toBe(true);
    expect(result.informational).toHaveLength(2);
  });

  test("an exception suppresses exactly its own advisory, not the package", () => {
    const exception: AuditException = {
      packageName: "js-yaml",
      advisoryUrl: JSYAML_URL,
      reason: "uji",
      owner: "uji",
      reviewDate: "2027-01-01"
    };

    const result = evaluateAudit(REAL_REPORT, [exception]);

    // Both js-yaml rows share the GHSA, so both are suppressed; nanoid is a
    // different advisory and MUST still block. An exception that silenced the
    // whole package would be the bug this asserts against.
    expect(result.blocking).toHaveLength(1);
    expect(result.blocking[0]?.packageName).toBe("nanoid");
    expect(result.ok).toBe(false);
  });

  test("an exception matching nothing FAILS the gate as stale", () => {
    const stale: AuditException = {
      packageName: "long-since-fixed",
      advisoryUrl: "https://example.invalid/gone",
      reason: "uji",
      owner: "uji",
      reviewDate: "2027-01-01"
    };

    const result = evaluateAudit({}, [stale]);

    expect(result.ok).toBe(false);
    expect(result.staleExceptions).toHaveLength(1);
    expect(result.violations.join("\n")).toContain("pengecualian usang");
  });
});

describe("parseAuditOutput", () => {
  test("skips the banner lines bun writes before the JSON", () => {
    const parsed = parseAuditOutput('[0.05ms] ".env"\nbun audit v1.3.14\n{}');

    expect(parsed).toEqual({});
  });

  test("throws on empty output rather than reporting clean", () => {
    // The 'could not run' case. Returning {} here would make an unreachable
    // registry indistinguishable from a clean audit — the whole point of the
    // gate failing closed.
    expect(() => parseAuditOutput("   ")).toThrow();
  });

  test("throws on non-JSON output", () => {
    expect(() => parseAuditOutput("error: network unreachable")).toThrow();
  });
});

describe("the shipped exception list", () => {
  test("is empty", () => {
    // Not style: pinning the exact set makes the next exception a visible edit
    // here, so it cannot be added without a reviewer seeing it. Same reasoning
    // ADR-0058 settled for the permission-enforcement gate. The last entries
    // were removed when their advisories were fixed (http-cache-semantics
    // GHSA-ch52-4w7c-c8xp) or withdrawn (picomatch GHSA-fc5q-39xc-vjpf).
    expect(EXCEPTIONS.map((e) => `${e.packageName} ${e.advisoryUrl}`)).toEqual(
      []
    );
  });

  test("any future entry must carry reason, owner, and reviewDate", () => {
    for (const entry of EXCEPTIONS) {
      expect(entry.reason.length).toBeGreaterThan(20);
      expect(entry.owner.length).toBeGreaterThan(0);
      expect(entry.reviewDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });
});

const LOCK = (nested: string) => `{
  "packages": {
    "@astrojs/internal-helpers": ["@astrojs/internal-helpers@0.13.3", "", { "dependencies": {} }, "sha512-a"],

    "@astrojs/markdown-satteri": ["@astrojs/markdown-satteri@0.4.10", "", { "dependencies": { "@astrojs/internal-helpers": "^0.13.2" } }, "sha512-b"],
${nested}
    "zwitch": ["zwitch@2.0.4", "", {}, "sha512-c"],
  }
}`;

describe("minimum patched versions (#1998)", () => {
  const NESTED_OLD = `    "@astrojs/markdown-satteri/@astrojs/internal-helpers": ["@astrojs/internal-helpers@0.13.2", "", {}, "sha512-d"],`;

  test("reads scoped, nested and plain entries from the lockfile", () => {
    expect(readLockedPackages(LOCK(NESTED_OLD))).toEqual([
      { name: "@astrojs/internal-helpers", version: "0.13.3" },
      { name: "@astrojs/markdown-satteri", version: "0.4.10" },
      { name: "@astrojs/internal-helpers", version: "0.13.2" },
      { name: "zwitch", version: "2.0.4" }
    ]);
  });

  test("a nested copy below the minimum fails even when the top copy is patched", () => {
    const findings = findBelowMinimum(LOCK(NESTED_OLD));

    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain("@astrojs/internal-helpers@0.13.2");
  });

  test("a lockfile with only patched copies passes", () => {
    expect(findBelowMinimum(LOCK(""))).toEqual([]);
  });

  test("a package absent from the lockfile is fine", () => {
    expect(findBelowMinimum(LOCK(""), { "not-installed": "9.9.9" })).toEqual(
      []
    );
  });

  test("compares numerically, not lexically, and ranks a pre-release below its release", () => {
    expect(compareVersions("0.13.10", "0.13.3")).toBe(1);
    expect(compareVersions("0.14.0", "0.13.9")).toBe(1);
    expect(compareVersions("0.13.3", "0.13.3")).toBe(0);
    expect(compareVersions("0.13.3-beta.1", "0.13.3")).toBe(-1);
  });

  test("the committed lockfile has no copy below the shipped minimums", async () => {
    const lock = await Bun.file(new URL("../bun.lock", import.meta.url)).text();

    expect(Object.keys(MINIMUM_PATCHED_VERSIONS)).toContain(
      "@astrojs/internal-helpers"
    );
    expect(findBelowMinimum(lock)).toEqual([]);
  });
});
