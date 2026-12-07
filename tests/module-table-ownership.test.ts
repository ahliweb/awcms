/**
 * Issue #1748 (MEDIUM-1 of the post-merge audit of #1624): "the module owns this
 * table" must rest on a fact the declaration cannot write itself.
 *
 * `validateModuleExpectedPrivileges` (#1471) and `validateModuleExemptions`
 * (#1467) both asked `moduleOwnsTable`, which read EVERY source file of the
 * module directory, `module.ts` included. The descriptor that carries
 * `table: "awcms_sessions"` therefore always "mentioned" it, and the check was
 * true for every table that had just been declared. The older tests injected a
 * stub, so none of them could see it.
 *
 * Nothing here is a stub: the facts are the real filesystem and the real `sql/`
 * tree, and the descriptor under test is the real `crm_leads` one plus ONE
 * planted entry for a core table.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  fileExists,
  moduleOwnsTable,
  sourcesWriteTable
} from "../scripts/lib/module-exemption-facts";
import {
  realExpectedPrivilegeFacts,
  validateModuleExpectedPrivileges
} from "../scripts/lib/module-expected-privileges";
import { validateModuleExemptions } from "../scripts/lib/module-exemptions";
import { loadMigrations } from "../scripts/lib/migrations";
import { deriveTableRlsStates } from "../scripts/lib/table-rls-states";
import {
  centralPrivilegeOwners,
  GLOBAL_TABLE_FORBIDDEN_PRIVILEGES
} from "../scripts/security-readiness";
import { crmLeadsModule } from "../src/modules/crm-leads/module";

// A core table that no central privilege matrix names (`awcms_sessions` was used
// here until Issue #1833 put it in the worker matrix, which changes the error).
const CORE_TABLE = "awcms_auth_providers";
const PRIVILEGE_REASON =
  "A planted declaration for a core table that crm_leads never writes; it must be refused.";
const LONG_REASON = "Planted refusal for a core table. ".repeat(6);

const crm = crmLeadsModule;

/**
 * The issue's scenario, on disk: a copy of the REAL `src/modules/crm-leads/`
 * whose `module.ts` also carries the planted declaration text. Under the old
 * facts that file was read as evidence, so the planted table was "owned".
 */
const scratch = mkdtempSync(join(tmpdir(), "awcms-1748-crm-"));
const plantedDir = join(scratch, "crm-leads");

cpSync("src/modules/crm-leads", plantedDir, { recursive: true });
appendFileSync(
  join(plantedDir, "module.ts"),
  `\nexport const planted = { table: "${CORE_TABLE}", appMay: ["SELECT"] };\n`
);

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Ownership read from the planted copy; every other fact is real too. */
const plantedOwnsTable = (key: string, table: string): boolean =>
  moduleOwnsTable(key, table, plantedDir);

describe("ownership is a write the module's own code performs", () => {
  test("crm_leads owns every table it declares today (no valid declaration lost)", () => {
    const declared = new Set([
      ...(crm.expectedPrivileges ?? []).map((entry) => entry.table),
      ...(crm.exemptions?.boundedByDesign ?? []).map((entry) => entry.table),
      ...(crm.exemptions?.noSubjectData ?? []).map((entry) => entry.table)
    ]);

    expect(declared.size).toBeGreaterThanOrEqual(12);

    for (const table of declared) {
      expect(moduleOwnsTable("crm_leads", table)).toBe(true);
    }
  });

  test("a core table the module never writes is not owned", () => {
    expect(moduleOwnsTable("crm_leads", CORE_TABLE)).toBe(false);
  });

  test("the planted copy really names the table in its descriptor, and still does not own it", () => {
    const text = readFileSync(join(plantedDir, "module.ts"), "utf8");

    expect(text).toContain(`table: "${CORE_TABLE}"`);
    expect(plantedOwnsTable("crm_leads", CORE_TABLE)).toBe(false);
    expect(plantedOwnsTable("crm_leads", "awcms_crm_leads")).toBe(true);
  });

  test("the real gate: expectedPrivileges naming a core table turns red", () => {
    const { narrowed, problems } = validateModuleExpectedPrivileges(
      [
        {
          key: crm.key,
          expectedPrivileges: [
            ...(crm.expectedPrivileges ?? []),
            {
              table: CORE_TABLE,
              appMay: ["SELECT"],
              reason: PRIVILEGE_REASON
            }
          ]
        }
      ],
      {
        ...realExpectedPrivilegeFacts({
          centralOwned: centralPrivilegeOwners(),
          rlsFree: new Set(Object.keys(GLOBAL_TABLE_FORBIDDEN_PRIVILEGES))
        }),
        moduleOwnsTable: plantedOwnsTable
      }
    );

    expect(problems.map((problem) => problem.message)).toEqual([
      expect.stringContaining(`"${CORE_TABLE}"`)
    ]);
    expect(problems[0]!.message).toContain("does not own");
    expect(narrowed).not.toHaveProperty(CORE_TABLE);
    // The twelve legitimate declarations still pass beside it.
    expect(Object.keys(narrowed)).toHaveLength(
      (crm.expectedPrivileges ?? []).length
    );
  });

  test("the real gate: exemptions naming a core table turn red, for both table kinds", () => {
    const tables = new Set(
      deriveTableRlsStates(loadMigrations()).map((state) => state.table)
    );
    const ceiling = {
      tables,
      moduleOwnsTable: plantedOwnsTable,
      fileExists
    };

    for (const kind of ["boundedByDesign", "noSubjectData"] as const) {
      const { valid, problems } = validateModuleExemptions(
        [
          {
            key: crm.key,
            exemptions: {
              [kind]: [{ table: CORE_TABLE, reason: LONG_REASON }]
            }
          }
        ],
        ceiling,
        kind
      );

      expect(problems).toHaveLength(1);
      expect(problems[0]!.message).toContain("does not own");
      expect(valid[kind]).toEqual([]);
    }
  });

  test("the declarations the repo ships validate clean under the real facts", () => {
    const tables = new Set(
      deriveTableRlsStates(loadMigrations()).map((state) => state.table)
    );

    for (const kind of ["boundedByDesign", "noSubjectData"] as const) {
      const { problems } = validateModuleExemptions(
        [crm],
        { tables, moduleOwnsTable, fileExists },
        kind
      );

      expect(problems).toEqual([]);
    }
  });
});

describe("what counts as a write (pure)", () => {
  const file = (text: string, path = "src/modules/demo/application/a.ts") => ({
    path,
    text
  });

  test("a write statement names the table as a whole identifier", () => {
    for (const sql of [
      "INSERT INTO awcms_demo_a (x) VALUES (1)",
      "insert  into awcms_demo_a (x) values (1)",
      "UPDATE awcms_demo_a SET x = 1",
      "DELETE FROM awcms_demo_a WHERE x = 1",
      "WITH r AS (INSERT INTO public.awcms_demo_a (x) VALUES (1) RETURNING x) SELECT 1"
    ]) {
      expect(sourcesWriteTable([file("tx`" + sql + "`")], "awcms_demo_a")).toBe(
        true
      );
    }

    expect(
      sourcesWriteTable([file("INSERT INTO awcms_demo_ab (x)")], "awcms_demo_a")
    ).toBe(false);
  });

  test("a read, a join or a bare string is not a claim", () => {
    for (const text of [
      "SELECT * FROM awcms_demo_a",
      "SELECT 1 FROM awcms_x JOIN awcms_demo_a ON true",
      'const table = "awcms_demo_a";',
      'export const d = { table: "awcms_demo_a", appMay: ["SELECT"] };'
    ]) {
      expect(sourcesWriteTable([file(text)], "awcms_demo_a")).toBe(false);
    }
  });

  test("a write that appears only in a comment is not a claim", () => {
    for (const text of [
      "// INSERT INTO awcms_demo_a (x)\nconst a = 1;",
      "/* UPDATE awcms_demo_a SET x = 1 */\nconst a = 1;",
      "/**\n * DELETE FROM awcms_demo_a\n */\nconst a = 1;"
    ]) {
      expect(sourcesWriteTable([file(text)], "awcms_demo_a")).toBe(false);
    }

    expect(
      sourcesWriteTable(
        [file("-- UPDATE awcms_demo_a SET x = 1\nSELECT 1;", "x/a.sql")],
        "awcms_demo_a"
      )
    ).toBe(false);
    expect(
      sourcesWriteTable(
        [file("<!-- INSERT INTO awcms_demo_a -->\n<p/>", "x/a.astro")],
        "awcms_demo_a"
      )
    ).toBe(false);
  });
});

describe("the descriptor file is not evidence (real filesystem, temp module)", () => {
  const root = mkdtempSync(join(tmpdir(), "awcms-1748-"));

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("module.ts carrying a write-shaped string does not make a module own the table", () => {
    const dir = join(root, "demo");

    mkdirSync(join(dir, "application"), { recursive: true });
    writeFileSync(
      join(dir, "module.ts"),
      'export const note = "INSERT INTO awcms_demo_a";\n'
    );
    writeFileSync(
      join(dir, "application", "real.ts"),
      "tx`INSERT INTO awcms_demo_b (x) VALUES (1)`;\n"
    );

    expect(moduleOwnsTable("demo", "awcms_demo_a", dir)).toBe(false);
    expect(moduleOwnsTable("demo", "awcms_demo_b", dir)).toBe(true);
  });
});
