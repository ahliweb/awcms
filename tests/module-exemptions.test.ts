/**
 * `ModuleDescriptor.exemptions` (Issue #1467): reasoned refusals a module owns,
 * held under the central ceiling by `scripts/lib/module-exemptions.ts`.
 *
 * Every refusal is driven with a planted declaration, so each control has a
 * test that goes red when the control is removed.
 */
import { describe, expect, test } from "bun:test";

import {
  collectGrantReaders,
  findGrantReaderProblems,
  GRANT_READERS
} from "../scripts/access-grant-readers-check";
import {
  BOUNDED_BY_DESIGN,
  collectBoundedByDesign,
  collectTables,
  findCoverageProblems,
  TABLES_PREDATING_THE_RULE
} from "../scripts/data-lifecycle-table-coverage-check";
import {
  fileExists,
  moduleOwnsTable
} from "../scripts/lib/module-exemption-facts";
import {
  validateModuleExemptions,
  type ExemptionCeiling
} from "../scripts/lib/module-exemptions";
import { moduleDirectory } from "../scripts/lib/module-environment";
import {
  collectNoSubjectData,
  findSubjectCoverageProblems,
  NO_SUBJECT_DATA,
  TABLES_PREDATING_THE_SUBJECT_RULE
} from "../scripts/subject-data-coverage-check";
import { listModules } from "../src/modules";

const LONG = "x".repeat(130);
const MID = "y".repeat(70);
const DIR = moduleDirectory("demo_mod");

const ceiling = (over: Partial<ExemptionCeiling> = {}): ExemptionCeiling => ({
  tables: new Set(["awcms_demo_a", "awcms_demo_b", "awcms_other_t"]),
  centralBounded: new Set(["awcms_central_b"]),
  centralBoundedLedger: new Set(["awcms_old_b"]),
  centralNoSubject: new Set(["awcms_central_n"]),
  centralSubjectLedger: new Set(["awcms_old_n"]),
  centralGrantReaderFiles: new Set([`${DIR}central.ts`]),
  moduleOwnsTable: (key, table) =>
    key === "demo_mod" && table.startsWith("awcms_demo_"),
  fileExists: (file) => file.startsWith(DIR),
  ...over
});

const run = (
  exemptions: NonNullable<
    Parameters<typeof validateModuleExemptions>[0][0]["exemptions"]
  >,
  kind: Parameters<typeof validateModuleExemptions>[2],
  over: Partial<ExemptionCeiling> = {},
  key = "demo_mod"
) => validateModuleExemptions([{ key, exemptions }], ceiling(over), kind);

describe("boundedByDesign under the central ceiling", () => {
  test("a clean declaration is accepted", () => {
    const { valid, problems } = run(
      { boundedByDesign: [{ table: "awcms_demo_a", reason: LONG }] },
      "boundedByDesign"
    );

    expect(problems).toEqual([]);
    expect(valid.boundedByDesign).toHaveLength(1);
  });

  test("a table that does not exist in sql/ is refused", () => {
    const { valid, problems } = run(
      { boundedByDesign: [{ table: "awcms_demo_ghost", reason: LONG }] },
      "boundedByDesign"
    );

    expect(problems[0]!.message).toContain("does not exist in sql/");
    expect(valid.boundedByDesign).toEqual([]);
  });

  test("another module's table is refused", () => {
    const { problems, valid } = run(
      { boundedByDesign: [{ table: "awcms_other_t", reason: LONG }] },
      "boundedByDesign"
    );

    expect(problems[0]!.message).toContain("does not own");
    expect(valid.boundedByDesign).toEqual([]);
  });

  test("a blank reason and a label-sized reason are both refused", () => {
    const blank = run(
      { boundedByDesign: [{ table: "awcms_demo_a", reason: "  " }] },
      "boundedByDesign"
    );
    const short = run(
      { boundedByDesign: [{ table: "awcms_demo_a", reason: MID }] },
      "boundedByDesign"
    );

    expect(blank.problems[0]!.message).toContain("no reason");
    expect(short.problems[0]!.message).toContain("shorter than 120");
    expect(blank.valid.boundedByDesign).toEqual([]);
    expect(short.valid.boundedByDesign).toEqual([]);
  });

  test("a central entry or a central ledger line cannot be re-declared", () => {
    const central = run(
      { boundedByDesign: [{ table: "awcms_demo_a", reason: LONG }] },
      "boundedByDesign",
      { centralBounded: new Set(["awcms_demo_a"]) }
    );
    const ledger = run(
      { boundedByDesign: [{ table: "awcms_demo_a", reason: LONG }] },
      "boundedByDesign",
      { centralBoundedLedger: new Set(["awcms_demo_a"]) }
    );

    expect(central.problems[0]!.message).toContain("central BOUNDED_BY_DESIGN");
    expect(ledger.problems[0]!.message).toContain("ledger");
    expect(central.valid.boundedByDesign).toEqual([]);
    expect(ledger.valid.boundedByDesign).toEqual([]);
  });

  test("the same table twice is refused, across modules too", () => {
    const entry = { table: "awcms_demo_a", reason: LONG };
    const { valid, problems } = validateModuleExemptions(
      [{ key: "demo_mod", exemptions: { boundedByDesign: [entry, entry] } }],
      ceiling(),
      "boundedByDesign"
    );

    expect(problems[0]!.message).toContain("more than once");
    expect(valid.boundedByDesign).toHaveLength(1);
  });

  test("a gate validates only its own kind (no double reporting)", () => {
    const { problems } = run(
      { boundedByDesign: [{ table: "awcms_demo_ghost", reason: "" }] },
      "noSubjectData"
    );

    expect(problems).toEqual([]);
  });
});

describe("noSubjectData under the central ceiling", () => {
  test("clean accepted; ghost, foreign, short, central and ledger refused", () => {
    expect(
      run(
        { noSubjectData: [{ table: "awcms_demo_a", reason: MID }] },
        "noSubjectData"
      ).problems
    ).toEqual([]);

    const cases: [string, string, Partial<ExemptionCeiling>, string][] = [
      ["awcms_demo_ghost", MID, {}, "does not exist"],
      ["awcms_other_t", MID, {}, "does not own"],
      ["awcms_demo_a", "short", {}, "shorter than 60"],
      [
        "awcms_demo_a",
        MID,
        { centralNoSubject: new Set(["awcms_demo_a"]) },
        "central NO_SUBJECT_DATA"
      ],
      [
        "awcms_demo_a",
        MID,
        { centralSubjectLedger: new Set(["awcms_demo_a"]) },
        "ledger"
      ]
    ];

    for (const [table, reason, over, expected] of cases) {
      const { valid, problems } = run(
        { noSubjectData: [{ table, reason }] },
        "noSubjectData",
        over
      );

      expect(problems[0]!.message).toContain(expected);
      expect(valid.noSubjectData).toEqual([]);
    }
  });
});

describe("grantReaders under the central ceiling", () => {
  const entry = (file: string, reason = MID) => ({ file, reason });

  test("a file in the module's own directory is accepted", () => {
    const { valid, problems } = run(
      { grantReaders: [entry(`${DIR}application/reader.ts`)] },
      "grantReaders"
    );

    expect(problems).toEqual([]);
    expect(valid.grantReaders).toHaveLength(1);
  });

  test("a file outside the module's directory, or a traversal, is refused", () => {
    for (const file of [
      "src/modules/identity-access/application/auth-context.ts",
      `${DIR}../identity-access/application/auth-context.ts`,
      `${DIR}..\\x.ts`
    ]) {
      const { valid, problems } = run(
        { grantReaders: [entry(file)] },
        "grantReaders"
      );

      expect(problems[0]!.message).toContain("not inside");
      expect(valid.grantReaders).toEqual([]);
    }
  });

  test("a missing file, a central duplicate, a short reason and a repeat are refused", () => {
    const missing = run(
      { grantReaders: [entry(`${DIR}x.ts`)] },
      "grantReaders",
      { fileExists: () => false }
    );
    const dup = run(
      { grantReaders: [entry(`${DIR}central.ts`)] },
      "grantReaders"
    );
    const short = run(
      { grantReaders: [entry(`${DIR}x.ts`, "short")] },
      "grantReaders"
    );
    const twice = run(
      { grantReaders: [entry(`${DIR}x.ts`), entry(`${DIR}x.ts`)] },
      "grantReaders"
    );

    expect(missing.problems[0]!.message).toContain("does not exist");
    expect(dup.problems[0]!.message).toContain("central GRANT_READERS");
    expect(short.problems[0]!.message).toContain("shorter than 60");
    expect(twice.problems[0]!.message).toContain("more than once");
    expect(missing.valid.grantReaders).toEqual([]);
    expect(dup.valid.grantReaders).toEqual([]);
    expect(short.valid.grantReaders).toEqual([]);
    expect(twice.valid.grantReaders).toHaveLength(1);
  });

  test("identity_access owns the grant model: it can declare no readers", () => {
    const dir = moduleDirectory("identity_access");
    const { valid, problems } = run(
      { grantReaders: [entry(`${dir}application/new-reader.ts`)] },
      "grantReaders",
      { fileExists: () => true },
      "identity_access"
    );

    expect(problems[0]!.message).toContain("owns the grant model");
    expect(valid.grantReaders).toEqual([]);
  });

  test("a descriptor reader never loosens the grant-table rules", () => {
    // The allowance is a file name only. A file the descriptor does NOT name
    // that names a grant table still fails; a stale descriptor entry still fails.
    const named = `${DIR}application/reader.ts`;
    const sources = new Map([
      [named, "const q = 'FROM awcms_access_assignments';"],
      [
        `${DIR}application/other.ts`,
        "const q = 'FROM awcms_access_assignments';"
      ]
    ]);
    const allowed = [{ file: named, reason: MID }];
    const problems = findGrantReaderProblems(sources, allowed);

    expect(problems.map((problem) => problem.file)).toEqual([
      `${DIR}application/other.ts`
    ]);

    const stale = findGrantReaderProblems(new Map(), allowed);

    expect(stale[0]!.message).toContain("stale entry");
  });
});

describe("the gates read the declaration with the central list", () => {
  test("a declared bounded table satisfies the lifecycle gate; undeclared still fails", () => {
    const base = {
      tables: ["awcms_demo_a"],
      described: [],
      ledger: [],
      sealed: []
    };

    expect(
      findCoverageProblems({
        ...base,
        boundedByDesign: [{ table: "awcms_demo_a", reason: LONG }]
      })
    ).toEqual([]);
    expect(findCoverageProblems({ ...base, boundedByDesign: [] })).toHaveLength(
      1
    );
  });

  test("a declared no-subject table satisfies the subject gate; undeclared still fails", () => {
    const base = { tables: ["awcms_demo_a"], described: [], ledger: [] };

    expect(
      findSubjectCoverageProblems({
        ...base,
        noSubjectData: [{ table: "awcms_demo_a", reason: MID }]
      })
    ).toEqual([]);
    expect(
      findSubjectCoverageProblems({ ...base, noSubjectData: [] })
    ).toHaveLength(1);
  });
});

describe("the real registry", () => {
  test("every declaration in the registry passes the ceiling", () => {
    const tables = collectTables();

    expect(collectBoundedByDesign(tables).problems).toEqual([]);
    expect(collectNoSubjectData(tables).problems).toEqual([]);
    expect(collectGrantReaders().problems).toEqual([]);
  });

  test("merged = central + declared, nothing lost and nothing duplicated", () => {
    const tables = collectTables();
    const bounded = collectBoundedByDesign(tables).entries.map((e) => e.table);
    const subject = collectNoSubjectData(tables).entries.map((e) => e.table);
    const declaredBounded = listModules().flatMap((m) =>
      (m.exemptions?.boundedByDesign ?? []).map((e) => e.table)
    );
    const declaredSubject = listModules().flatMap((m) =>
      (m.exemptions?.noSubjectData ?? []).map((e) => e.table)
    );

    expect(bounded.length).toBe(
      BOUNDED_BY_DESIGN.length + declaredBounded.length
    );
    expect(new Set(bounded).size).toBe(bounded.length);
    expect(subject.length).toBe(
      NO_SUBJECT_DATA.length + declaredSubject.length
    );
    expect(new Set(subject).size).toBe(subject.length);
    expect(collectGrantReaders().entries.length).toBeGreaterThanOrEqual(
      GRANT_READERS.length
    );
  });

  test("crm_leads moved its five bounded and two no-subject entries, and the notes, milestones, extensions, website-intake-rules and contact-reveal slices added seven more bounded ones", () => {
    const crm = listModules().find((m) => m.key === "crm_leads")!;

    expect(crm.exemptions?.boundedByDesign).toHaveLength(12);
    expect(crm.exemptions?.noSubjectData).toHaveLength(2);

    for (const entry of crm.exemptions!.boundedByDesign!) {
      expect(BOUNDED_BY_DESIGN.map((e) => e.table)).not.toContain(entry.table);
      expect(TABLES_PREDATING_THE_RULE).not.toContain(entry.table);
    }

    for (const entry of crm.exemptions!.noSubjectData!) {
      expect(NO_SUBJECT_DATA.map((e) => e.table)).not.toContain(entry.table);
      expect(TABLES_PREDATING_THE_SUBJECT_RULE).not.toContain(entry.table);
    }
  });

  test("the real facts: ownership is a whole identifier, files must exist", () => {
    expect(moduleOwnsTable("crm_leads", "awcms_crm_pipelines")).toBe(true);
    expect(moduleOwnsTable("crm_leads", "awcms_crm_lead")).toBe(false);
    expect(moduleOwnsTable("crm_leads", "awcms_media_assets")).toBe(false);
    expect(fileExists("src/modules/crm-leads/module.ts")).toBe(true);
    expect(fileExists("src/modules/crm-leads/nope.ts")).toBe(false);
    expect(fileExists("src/modules/crm-leads")).toBe(false);
  });
});
