/**
 * `ModuleDescriptor.expectedPrivileges` (Issue #1471, security-reviewed): the
 * narrowed `awcms_app` table privileges a module expects, held under the central
 * ceiling by `scripts/lib/module-expected-privileges.ts`.
 *
 * Every refusal is driven with a planted declaration so each control has a test
 * that goes red when the control is removed. The DB-backed half (a widened or
 * over-narrowed grant on a descriptor-declared table turns the gate red) is
 * `security-readiness-failclosed.test.ts` state (d2).
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  validateModuleExpectedPrivileges,
  type ExpectedPrivilegeFacts
} from "../scripts/lib/module-expected-privileges";
import {
  centralPrivilegeMatrices,
  centralPrivilegeOwners,
  definerOwnerRoleMatrices,
  checkRuntimeRoleGrants,
  collectDescriptorPrivileges,
  defaultRuntimeRoleGrantsPolicy,
  GLOBAL_TABLE_FORBIDDEN_PRIVILEGES,
  RETIRED_TENANT_TABLE_PRIVILEGES,
  SETUP_ROLE_GRANTS,
  WORKER_ROLE_GRANTS
} from "../scripts/security-readiness";
import { listModules } from "../src/modules";
import type { ModuleAppPrivilege } from "../src/modules/_shared/module-contract";

const REASON =
  "The runtime only inserts and reads this ledger; a row it could rewrite is not evidence.";

const facts = (
  over: Partial<ExpectedPrivilegeFacts> = {}
): ExpectedPrivilegeFacts => ({
  tables: new Set(["awcms_demo_a", "awcms_demo_rls_free", "awcms_other_t"]),
  forceRlsTables: new Set(["awcms_demo_a", "awcms_other_t"]),
  centralOwned: new Set(["awcms_central_t"]),
  rlsFree: new Set(["awcms_demo_rls_free"]),
  moduleOwnsTable: (key, table) =>
    key === "demo_mod" && table.startsWith("awcms_demo_"),
  ...over
});

const run = (
  entry: Partial<{
    table: string;
    appMay: ModuleAppPrivilege[];
    reason: string;
  }>,
  over: Partial<ExpectedPrivilegeFacts> = {}
) =>
  validateModuleExpectedPrivileges(
    [
      {
        key: "demo_mod",
        expectedPrivileges: [
          {
            table: "awcms_demo_a",
            appMay: ["SELECT", "INSERT"],
            reason: REASON,
            ...entry
          }
        ]
      }
    ],
    facts(over)
  );

describe("the central ceiling on a declared privilege set", () => {
  test("a clean narrowing is accepted exactly as written", () => {
    const { narrowed, problems } = run({});

    expect(problems).toEqual([]);
    expect(narrowed).toEqual({ awcms_demo_a: ["SELECT", "INSERT"] });
  });

  test("nothing declared declares nothing", () => {
    expect(
      validateModuleExpectedPrivileges([{ key: "demo_mod" }], facts())
    ).toEqual({ narrowed: {}, problems: [] });
  });

  test("a table that does not exist in sql/ is refused", () => {
    const { narrowed, problems } = run({ table: "awcms_demo_ghost" });

    expect(problems[0]!.message).toContain("does not exist");
    expect(narrowed).toEqual({});
  });

  test("a global RLS-free table is refused (it stays in GLOBAL_TABLE_FORBIDDEN_PRIVILEGES)", () => {
    const { narrowed, problems } = run({ table: "awcms_demo_rls_free" });

    expect(problems[0]!.message).toContain("RLS-free");
    expect(narrowed).toEqual({});
  });

  test("a table a central matrix already owns is refused: the central entry wins", () => {
    const { narrowed, problems } = run(
      { table: "awcms_demo_a" },
      { centralOwned: new Set(["awcms_demo_a"]) }
    );

    expect(problems[0]!.message).toContain("central privilege matrix");
    expect(narrowed).toEqual({});
  });

  test("a table without FORCE RLS is refused", () => {
    const { narrowed, problems } = run(
      { table: "awcms_demo_a" },
      { forceRlsTables: new Set() }
    );

    expect(problems[0]!.message).toContain("FORCE ROW LEVEL SECURITY");
    expect(narrowed).toEqual({});
  });

  test("another module's table is refused", () => {
    const { narrowed, problems } = run({ table: "awcms_other_t" });

    expect(problems[0]!.message).toContain("does not own");
    expect(narrowed).toEqual({});
  });

  test("an empty, duplicated or unknown-verb set is refused", () => {
    for (const appMay of [
      [],
      ["SELECT", "SELECT"],
      ["SELECT", "TRUNCATE"],
      ["TRIGGER"],
      ["select"]
    ] as unknown as ModuleAppPrivilege[][]) {
      const { narrowed, problems } = run({ appMay });

      expect(problems[0]!.message).toContain("appMay");
      expect(narrowed).toEqual({});
    }
  });

  test("all four verbs is the default and declares nothing: refused (no widening spelled as narrowing)", () => {
    const { narrowed, problems } = run({
      appMay: ["SELECT", "INSERT", "UPDATE", "DELETE"]
    });

    expect(problems[0]!.message).toContain("all four verbs");
    expect(narrowed).toEqual({});
  });

  test("a blank or label-sized reason is refused", () => {
    for (const reason of ["", "  ", "append only"]) {
      const { narrowed, problems } = run({ reason });

      expect(problems[0]!.message).toContain("reason");
      expect(narrowed).toEqual({});
    }
  });

  test("a table declared twice is refused and the first declaration stands", () => {
    const entry = {
      table: "awcms_demo_a",
      appMay: ["SELECT"] as ModuleAppPrivilege[],
      reason: REASON
    };
    const { narrowed, problems } = validateModuleExpectedPrivileges(
      [{ key: "demo_mod", expectedPrivileges: [entry, entry] }],
      facts()
    );

    expect(problems[0]!.message).toContain("more than once");
    expect(narrowed).toEqual({ awcms_demo_a: ["SELECT"] });
  });
});

describe("the readiness policy keeps the central matrix the winner", () => {
  test("a descriptor can reach only awcms_app: there is no field for another role", () => {
    const declared = listModules().flatMap(
      (module) => module.expectedPrivileges ?? []
    );

    for (const entry of declared) {
      expect(Object.keys(entry).sort()).toEqual(["appMay", "reason", "table"]);
    }
  });

  test("no declared table is owned by a central matrix, and the merged map keeps every central entry unchanged", () => {
    const { narrowed, problems } = collectDescriptorPrivileges();
    const policy = defaultRuntimeRoleGrantsPolicy();

    expect(problems).toEqual([]);

    for (const table of Object.keys(narrowed)) {
      expect(table in RETIRED_TENANT_TABLE_PRIVILEGES).toBe(false);
      expect(table in GLOBAL_TABLE_FORBIDDEN_PRIVILEGES).toBe(false);
      expect(table in WORKER_ROLE_GRANTS).toBe(false);
      expect(table in SETUP_ROLE_GRANTS).toBe(false);
    }

    for (const [table, verbs] of Object.entries(
      RETIRED_TENANT_TABLE_PRIVILEGES
    )) {
      expect(policy.retiredTablePrivileges[table]).toEqual(verbs);
    }

    expect(Object.keys(policy.retiredTablePrivileges).length).toBe(
      Object.keys(RETIRED_TENANT_TABLE_PRIVILEGES).length +
        Object.keys(narrowed).length
    );
  });

  test("the crm_leads narrowing moved verbatim: seventeen tables on the descriptor (twelve moved, five added by the notes, milestones and extensions slices, one added by the website intake rules (Issue #1674), one by the contact reveal (Issue #2336), minus `awcms_crm_leads`, which moved to the central matrix with sql/970, and `awcms_crm_lead_merges`, moved with sql/1321), DELETE nowhere, every verb set a proper subset", () => {
    const crm = listModules().find((module) => module.key === "crm_leads")!;
    const policy = defaultRuntimeRoleGrantsPolicy();

    expect(crm.expectedPrivileges).toHaveLength(17);
    // `awcms_crm_leads` has a central worker column grant (Issue #1485 O2), so
    // its `awcms_app` verbs live in the central matrix; same set as before.
    expect(
      crm.expectedPrivileges!.some((entry) => entry.table === "awcms_crm_leads")
    ).toBe(false);
    expect(RETIRED_TENANT_TABLE_PRIVILEGES.awcms_crm_leads).toEqual([
      "SELECT",
      "INSERT",
      "UPDATE"
    ]);
    expect(policy.retiredTablePrivileges.awcms_crm_leads).toEqual([
      "SELECT",
      "INSERT",
      "UPDATE"
    ]);

    // The same move for the merge records (sql/1321): same verbs, centrally.
    expect(
      crm.expectedPrivileges!.some(
        (entry) => entry.table === "awcms_crm_lead_merges"
      )
    ).toBe(false);
    expect(policy.retiredTablePrivileges.awcms_crm_lead_merges).toEqual([
      "SELECT",
      "INSERT",
      "UPDATE"
    ]);

    for (const entry of crm.expectedPrivileges!) {
      expect(entry.appMay).not.toContain("DELETE");
      expect(entry.appMay.length).toBeLessThan(4);
      expect(policy.retiredTablePrivileges[entry.table]).toEqual(entry.appMay);
      expect(entry.table in RETIRED_TENANT_TABLE_PRIVILEGES).toBe(false);
    }
  });

  test("on a colliding key the central entry wins the merge (second layer behind the ceiling)", () => {
    const table = Object.keys(RETIRED_TENANT_TABLE_PRIVILEGES)[0]!;
    const policy = defaultRuntimeRoleGrantsPolicy({
      narrowed: { [table]: ["SELECT"], awcms_planted_only: ["SELECT"] },
      problems: []
    });

    expect(policy.retiredTablePrivileges[table]).toEqual(
      RETIRED_TENANT_TABLE_PRIVILEGES[table]
    );
    expect(policy.retiredTablePrivileges.awcms_planted_only).toEqual([
      "SELECT"
    ]);
  });

  test("the ceiling's central owners cover every central privilege matrix", () => {
    const owners = centralPrivilegeOwners();
    const samples = [
      Object.keys(GLOBAL_TABLE_FORBIDDEN_PRIVILEGES)[0],
      Object.keys(RETIRED_TENANT_TABLE_PRIVILEGES)[0],
      Object.keys(WORKER_ROLE_GRANTS)[0],
      Object.keys(SETUP_ROLE_GRANTS)[0]
    ];

    for (const table of samples) {
      expect(table).toBeDefined();
      expect(owners.has(table!)).toBe(true);
    }

    // Every key of every one of those four maps, not just a sample.
    for (const map of [
      GLOBAL_TABLE_FORBIDDEN_PRIVILEGES,
      RETIRED_TENANT_TABLE_PRIVILEGES,
      WORKER_ROLE_GRANTS,
      SETUP_ROLE_GRANTS
    ]) {
      for (const table of Object.keys(map)) {
        expect(owners.has(table)).toBe(true);
      }
    }
  });

  test("an invalid declaration makes security:readiness fail closed before any database access", async () => {
    const result = await checkRuntimeRoleGrants({
      descriptorProblems: ['demo.expectedPrivileges "awcms_x" is invalid.']
    });

    expect(result.status).toBe("fail");
    expect(result.severity).toBe("critical");
    expect(result.evidence).toContain(
      "expectedPrivileges declaration is invalid"
    );
    expect(result.evidence).toContain("awcms_x");
  });

  // Issue #1749 (LOW-1): the tests above inject `descriptorProblems` straight
  // into `checkRuntimeRoleGrants`, so the wiring from the descriptors to that
  // field was unpinned: `descriptorProblems: declared.problems` could become `[]`
  // and every test stayed green. These two drive the DEFAULT path with a planted
  // declaration.
  test("defaultRuntimeRoleGrantsPolicy carries the declared problems and narrowed entries through", () => {
    const policy = defaultRuntimeRoleGrantsPolicy({
      narrowed: { awcms_t1749_probe: ["SELECT"] },
      problems: ["demo.expectedPrivileges is invalid."]
    });

    expect(policy.descriptorProblems).toEqual([
      "demo.expectedPrivileges is invalid."
    ]);
    expect(policy.retiredTablePrivileges.awcms_t1749_probe).toEqual(["SELECT"]);
  });

  test("checkRuntimeRoleGrants() with NO policy fails closed on a problem the DESCRIPTORS declare", async () => {
    const result = await checkRuntimeRoleGrants(undefined, {
      narrowed: {},
      problems: ["demo.expectedPrivileges 'awcms_t1749' is invalid."]
    });

    expect(result.status).toBe("fail");
    expect(result.severity).toBe("critical");
    expect(result.evidence).toContain("awcms_t1749");
  });

  // Issue #1749 (LOW-2): the owner list used to be hand-spread, and deleting a
  // spread left every test green because only four matrices were sampled. Every
  // `*_GRANTS` export of security-readiness.ts and of each
  // scripts/lib/*-readiness.ts is now found by NAME and must be both registered
  // in `centralPrivilegeMatrices` (by identity) and have each key in the owners.
  test("every exported *_GRANTS matrix is registered, and every key of it is a central owner", async () => {
    const modules: Record<string, Record<string, unknown>> = {
      "scripts/security-readiness.ts":
        (await import("../scripts/security-readiness")) as Record<
          string,
          unknown
        >
    };
    const libDir = join(import.meta.dir, "..", "scripts", "lib");

    for (const file of new Bun.Glob("*-readiness.ts").scanSync(libDir)) {
      modules[`scripts/lib/${file}`] = (await import(
        join(libDir, file)
      )) as Record<string, unknown>;
    }

    const registered = centralPrivilegeMatrices();
    const ownerRoleMatrices = definerOwnerRoleMatrices();
    const owners = centralPrivilegeOwners();
    const found: string[] = [];

    for (const [file, exports] of Object.entries(modules)) {
      for (const [name, value] of Object.entries(exports)) {
        if (!/_GRANTS$/.test(name)) continue;
        // `REVIEWED_VIEW_GRANTS` is a list of reviewed view grants, not a
        // table-keyed matrix.
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          continue;
        }
        found.push(`${file}#${name}`);

        const object = value as Record<string, unknown>;

        // A matrix of a DEFINER OWNER role is registered but its keys are not
        // central owners (a module declares the same table for awcms_app); every
        // other matrix is a runtime-role matrix and its keys ARE.
        if (ownerRoleMatrices.includes(object)) continue;

        expect(
          registered.includes(object),
          `${file} exports ${name} but neither centralPrivilegeMatrices() nor definerOwnerRoleMatrices() lists it`
        ).toBe(true);
        for (const table of Object.keys(object)) {
          expect(owners.has(table), `${name} key ${table}`).toBe(true);
        }
      }
    }

    // A table a definer owner role holds is never a central owner BY THAT
    // matrix: no declared descriptor table is, and none is made one.
    for (const matrix of ownerRoleMatrices) {
      expect(registered.includes(matrix)).toBe(false);
    }

    // Not vacuous: the finder sees the matrices in both homes.
    expect(found.length).toBeGreaterThanOrEqual(18);
    expect(
      found.some((entry) => entry.startsWith("scripts/lib/session-containment"))
    ).toBe(true);
    expect(
      found.some((entry) =>
        entry.endsWith("#TELEGRAM_HEALTH_REPORT_COLUMN_GRANTS")
      )
    ).toBe(true);
  });
});
