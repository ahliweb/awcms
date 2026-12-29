/**
 * The parts of Issue #2407 that need no database: what the export keeps of a
 * releasable column, what the registry gate refuses, and how the two routes are
 * guarded.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  findSubjectRegistryProblems,
  RELEASABLE_COLUMN_KEYS
} from "../scripts/subject-data-registry-check";
import { listModules } from "../src/modules";
import { applyColumnReleases } from "../src/modules/data-lifecycle/application/subject-data-executor";
import { collectSubjectDataDescriptors } from "../src/modules/data-lifecycle/domain/subject-data-registry";
import type { SubjectPlanEntry } from "../src/modules/data-lifecycle/domain/subject-data-plan";
import type { SubjectDataDescriptor } from "../src/modules/_shared/module-contract";

const KEY = "hr_workforce.attendance_corrections";

const entry = {
  redactedColumns: ["reason"],
  releasableColumns: [
    { column: "reason", releasedWhenSet: "reason_released_at" }
  ]
} as unknown as SubjectPlanEntry;

describe("what an export keeps of a releasable column", () => {
  test("an unreleased value is absent and counted", () => {
    const result = applyColumnReleases(entry, [
      { id: "1", reason: null, reason_released_at: null },
      { id: "2", reason: "text", reason_released_at: "2026-01-01" }
    ]);

    expect(result.rows[0]).toEqual({ id: "1", reason_released_at: null });
    expect(result.rows[1]!.reason).toBe("text");
    expect(result.withheldValues).toEqual([{ column: "reason", rows: 1 }]);
    expect(result.redactedColumns).toEqual(["reason"]);
  });

  test("the column is named as withheld until every row released it", () => {
    const released = applyColumnReleases(entry, [
      { id: "1", reason: "text", reason_released_at: "2026-01-01" }
    ]);

    expect(released.redactedColumns).toEqual([]);
    expect(applyColumnReleases(entry, []).redactedColumns).toEqual(["reason"]);
  });

  test("a row without the release column is treated as unreleased", () => {
    const result = applyColumnReleases(entry, [{ id: "1", reason: "text" }]);

    expect(result.rows[0]).toEqual({ id: "1" });
  });
});

describe("the registry", () => {
  const descriptors = collectSubjectDataDescriptors(listModules());

  test("only the correction reason may be released, and it stays redacted by default", () => {
    const releasing = descriptors.filter((d) => d.releasableColumns);

    expect(releasing.map((d) => d.key)).toEqual([KEY]);
    expect(releasing[0]!.redactedColumns).toEqual(["reason"]);
    expect(RELEASABLE_COLUMN_KEYS).toEqual([`${KEY}.reason`]);
  });

  test("the gate refuses a release nobody decided, or of a column that is not redacted", () => {
    const planted: SubjectDataDescriptor = {
      key: "planted.table",
      tableName: "awcms_planted",
      ownerModuleKey: "planted",
      subjectColumns: [
        { column: "profile_id", references: "profile", kind: "subject" }
      ],
      exportable: true,
      erasure: "retain_under_obligation",
      releasableColumns: [{ column: "note", releasedWhenSet: "released_at" }],
      rationale: "A planted descriptor that releases a column nobody decided."
    };
    const problems = findSubjectRegistryProblems({
      modules: [{ key: "planted", subjectData: [planted] }],
      columns: new Map([
        ["awcms_planted", new Set(["tenant_id", "profile_id", "note"])]
      ]),
      foreignKeys: new Map(),
      appRolePrivileges: new Map()
    })
      .map((problem) => JSON.stringify(problem))
      .join(" ");

    expect(problems).toContain("RELEASABLE_COLUMN_KEYS");
    expect(problems).toContain("releasableColumns");
  });
});

describe("the two routes", () => {
  for (const [step, first, second] of [
    ["release", "release", "read"],
    ["withhold", "read", "release"]
  ]) {
    test(`${step}-reason asks for both permissions and refuses machines`, () => {
      const source = readFileSync(
        `src/pages/api/v1/hr-workforce/attendance-corrections/[id]/${step}-reason.ts`,
        "utf8"
      );

      expect(source).toContain(
        `authorize: HR_WORKFORCE_GUARDS.corrections.${first}`
      );
      expect(source).toContain(`...HR_WORKFORCE_GUARDS.corrections.${second},`);
      expect(source).toContain('machineWrite: "refuse"');
    });
  }

  test("the service never reads the reason", () => {
    const source = readFileSync(
      "src/modules/hr-workforce/application/hr-correction-reason-release.ts",
      "utf8"
    );

    expect(source).not.toMatch(/c\.reason\b(?!_)/);
    expect(source).not.toMatch(/SELECT[^`]*\breason\b(?!_)[^`]*FROM/);
  });
});
