/**
 * `ModuleDescriptor.expectedPrivileges` (module contract 4.19.0, Issue #1471, epic
 * #1356; SECURITY-REVIEWED): a module declares the NARROWED `awcms_app` table
 * privileges it expects, instead of editing the central
 * `RETIRED_TENANT_TABLE_PRIVILEGES` map in `scripts/security-readiness.ts`.
 *
 * Pure: every fact about `sql/`, the central matrices and the module's own source
 * is injected, so a test can plant a bad declaration. `security:readiness` merges
 * the VALID entries into the same comparison it runs against a migrated database
 * and turns RED on any invalid one; `db:expected-privileges:check` validates
 * without a database.
 *
 * ## What a declaration is, and is not
 *
 * It is an EXPECTATION about the migrated database, compared exactly in both
 * directions by `checkRuntimeRoleGrants` (a missing retained privilege and an
 * excess one both fail; so do TRUNCATE/TRIGGER/REFERENCES and column-level
 * grants beyond it). It grants nothing: privileges come only from migrations. It
 * has no field for any role but `awcms_app`, so `awcms_worker`, the setup role
 * and every dedicated-role job are unreachable from a descriptor.
 *
 * ## The central ceiling (owner decision K10)
 *
 * A descriptor can only declare a NARROWER expectation for a table it owns. It can
 * never make the check weaker on the side that matters (excess privileges), and
 * it can never touch what the central matrices own:
 *
 * - the table exists in `sql/`, has FORCE RLS in its end state, and is NOT
 *   RLS-free (a descriptor cannot declare a table exempt from RLS: the
 *   `GLOBAL_TABLE_FORBIDDEN_PRIVILEGES` keys stay central and are refused);
 * - the module owns it (its own code, the descriptor excluded, writes the table: a literal
 *   INSERT/UPDATE/DELETE naming it, whole identifier; see `module-exemption-facts.ts`, #1748);
 * - it is not already owned by ANY central matrix (`RETIRED_TENANT_TABLE_PRIVILEGES`,
 *   `GLOBAL_TABLE_FORBIDDEN_PRIVILEGES`, `WORKER_ROLE_GRANTS`, the setup,
 *   dispatch and credential-report matrices): the central entry always wins, so a
 *   descriptor can neither override nor duplicate it;
 * - `appMay` is a non-empty, duplicate-free subset of SELECT/INSERT/UPDATE/DELETE
 *   that is STRICTLY narrower than all four (declaring all four is the default
 *   and says nothing; TRUNCATE/TRIGGER/REFERENCES are never expressible, and are
 *   always forbidden by the check);
 * - the reason is a real sentence; a table is declared once across the registry.
 */
import type {
  ModuleAppPrivilege,
  ModuleDescriptor
} from "../../src/modules/_shared/module-contract";
import { moduleOwnsTable } from "./module-exemption-facts";
import { loadMigrations } from "./migrations";
import { deriveTableRlsStates } from "./table-rls-states";

type PrivilegeModule = Pick<ModuleDescriptor, "key" | "expectedPrivileges">;

export const APP_PRIVILEGES: readonly ModuleAppPrivilege[] = [
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE"
];

export const MIN_PRIVILEGE_REASON = 60;

export type ExpectedPrivilegeFacts = {
  /** Every `awcms_*` table in `sql/`. */
  tables: ReadonlySet<string>;
  /** Tables whose end state has FORCE ROW LEVEL SECURITY. */
  forceRlsTables: ReadonlySet<string>;
  /** Keys of the central RLS-free map and every other central privilege matrix. */
  centralOwned: ReadonlySet<string>;
  /** Keys of the central RLS-free map specifically (for a precise message). */
  rlsFree: ReadonlySet<string>;
  moduleOwnsTable: (moduleKey: string, table: string) => boolean;
};

export type ExpectedPrivilegeProblem = { module: string; message: string };

export function validateModuleExpectedPrivileges(
  modules: readonly PrivilegeModule[],
  facts: ExpectedPrivilegeFacts
): {
  narrowed: Record<string, string[]>;
  problems: ExpectedPrivilegeProblem[];
} {
  const narrowed: Record<string, string[]> = {};
  const problems: ExpectedPrivilegeProblem[] = [];

  for (const module of modules) {
    for (const entry of module.expectedPrivileges ?? []) {
      const where = `${module.key}.expectedPrivileges "${entry.table}"`;
      const fail = (message: string): void => {
        problems.push({ module: module.key, message: `${where} ${message}` });
      };

      if (!facts.tables.has(entry.table)) {
        fail("names a table that does not exist in sql/.");
        continue;
      }

      if (facts.rlsFree.has(entry.table)) {
        fail(
          "is a global RLS-free table; those stay in GLOBAL_TABLE_FORBIDDEN_PRIVILEGES and a descriptor cannot declare them."
        );
        continue;
      }

      if (facts.centralOwned.has(entry.table)) {
        fail(
          "is already owned by a central privilege matrix in scripts/security-readiness.ts; the central entry wins and a descriptor can neither override nor repeat it."
        );
        continue;
      }

      if (!facts.forceRlsTables.has(entry.table)) {
        fail(
          "is not a FORCE ROW LEVEL SECURITY table; only tenant-scoped tables can be declared."
        );
        continue;
      }

      if (!facts.moduleOwnsTable(module.key, entry.table)) {
        fail(
          `is a table ${module.key} does not own (none of its code, the descriptor excluded, writes it).`
        );
        continue;
      }

      const verbs = entry.appMay;

      if (
        !Array.isArray(verbs) ||
        verbs.length === 0 ||
        verbs.some((verb) => !APP_PRIVILEGES.includes(verb)) ||
        new Set(verbs).size !== verbs.length
      ) {
        fail(
          "appMay must be a non-empty, duplicate-free subset of SELECT, INSERT, UPDATE, DELETE."
        );
        continue;
      }

      if (verbs.length === APP_PRIVILEGES.length) {
        fail(
          "appMay lists all four verbs, which is the default and declares nothing; list only the narrower set."
        );
        continue;
      }

      if (
        typeof entry.reason !== "string" ||
        entry.reason.trim().length < MIN_PRIVILEGE_REASON
      ) {
        fail(`needs a reason of at least ${MIN_PRIVILEGE_REASON} characters.`);
        continue;
      }

      if (Object.hasOwn(narrowed, entry.table)) {
        fail("is declared more than once.");
        continue;
      }

      narrowed[entry.table] = [...verbs];
    }
  }

  return { narrowed, problems };
}

/**
 * The facts from the real `sql/` tree and the module sources. The central
 * matrices' keys are passed in by the caller (they live in
 * `scripts/security-readiness.ts`, which imports this file, so this file cannot
 * import them back).
 */
export function realExpectedPrivilegeFacts(central: {
  centralOwned: ReadonlySet<string>;
  rlsFree: ReadonlySet<string>;
}): ExpectedPrivilegeFacts {
  const states = deriveTableRlsStates(loadMigrations());

  return {
    tables: new Set(states.map((state) => state.table)),
    forceRlsTables: new Set(
      states.filter((state) => state.force).map((state) => state.table)
    ),
    centralOwned: central.centralOwned,
    rlsFree: central.rlsFree,
    moduleOwnsTable
  };
}
