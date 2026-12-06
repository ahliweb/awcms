/**
 * `ModuleDescriptor.exemptions` (module contract 4.16.0, Issue #1467, epic
 * #1356): a module states the reasoned refusals it owns instead of editing
 * three central lists (`BOUNDED_BY_DESIGN` in
 * `data-lifecycle-table-coverage-check.ts`, `NO_SUBJECT_DATA` in
 * `subject-data-coverage-check.ts`, `GRANT_READERS` in
 * `access-grant-readers-check.ts`).
 *
 * Pure: every fact about the central lists, `sql/` and the module's own files
 * is injected, so a test can plant a bad declaration. The three gates merge the
 * entries `validateModuleExemptions` accepts and print its problems.
 *
 * ## The central ceiling (owner decision K10)
 *
 * A descriptor adds a REASONED REFUSAL of its own, never a way to widen what a
 * central list forbids. Concretely, every entry:
 *
 * - names an object that EXISTS (a table in `sql/`; a source file on disk);
 * - names an object the module OWNS (a table its own code writes, never one the
 *   descriptor merely names, see `module-exemption-facts.ts`; a
 *   file under its own `src/modules/<key>/` directory) — a module cannot refuse
 *   on behalf of another module's table;
 * - carries a reason at least as substantive as the central bar of that list
 *   (120 / 60 / 60 characters), so the descriptor is never the cheap way in;
 * - appears once across the whole registry and never duplicates a central entry
 *   (a table or file is answered in exactly one place);
 * - never names a table the central ledger of that rule still owns.
 *
 * `grantReaders` has one more fence: the module that OWNS the grant model
 * (`identity_access`) cannot declare any — its readers are the governed core and
 * stay on the central list — and a descriptor entry can only name a file the
 * grant-table scan will really find naming a grant table (the existing stale
 * check on the merged list enforces that). The grant-table list, the retired
 * grant tables, the descriptor-`tableName` allowance and the "no file assembles
 * its own grant join" rule all stay central; none is reachable from a
 * descriptor.
 */
import type {
  ModuleDescriptor,
  ModuleExemptionEntry,
  ModuleFileExemption
} from "../../src/modules/_shared/module-contract";
import { moduleDirectory } from "./module-environment";

type ExemptionModule = Pick<ModuleDescriptor, "key" | "exemptions">;

/** The module whose grant readers stay central. */
export const GRANT_MODEL_OWNER = "identity_access";

export const MIN_BOUNDED_REASON = 120;
export const MIN_NO_SUBJECT_REASON = 60;
export const MIN_GRANT_READER_REASON = 60;

export type ExemptionKind =
  "boundedByDesign" | "noSubjectData" | "grantReaders";

/**
 * Each gate validates ONLY its own kind (so a problem prints once) and injects
 * only that kind's central sets; the others default to empty.
 */
export type ExemptionCeiling = {
  /** Every `awcms_*` table in `sql/`. */
  tables: ReadonlySet<string>;
  centralBounded?: ReadonlySet<string>;
  centralBoundedLedger?: ReadonlySet<string>;
  centralNoSubject?: ReadonlySet<string>;
  centralSubjectLedger?: ReadonlySet<string>;
  centralGrantReaderFiles?: ReadonlySet<string>;
  /** Does the module's own code (descriptor excluded) write this table? */
  moduleOwnsTable: (moduleKey: string, table: string) => boolean;
  /** Does the file exist on disk? */
  fileExists: (file: string) => boolean;
};

export type ExemptionProblem = { module: string; message: string };

export type ValidExemptions = {
  boundedByDesign: ModuleExemptionEntry[];
  noSubjectData: ModuleExemptionEntry[];
  grantReaders: ModuleFileExemption[];
};

function reasonProblem(
  where: string,
  reason: unknown,
  minimum: number
): string | null {
  if (typeof reason !== "string" || reason.trim() === "") {
    return `${where} has no reason.`;
  }

  if (reason.trim().length < minimum) {
    return (
      `${where} has a reason shorter than ${minimum} characters. A descriptor ` +
      "may not be a cheaper way in than the central list: state the mechanism."
    );
  }

  return null;
}

function validateTableEntries(
  module: ExemptionModule,
  kind: "boundedByDesign" | "noSubjectData",
  entries: readonly ModuleExemptionEntry[] | undefined,
  rules: {
    minimum: number;
    central: ReadonlySet<string>;
    ledger: ReadonlySet<string>;
    centralName: string;
    ledgerName: string;
  },
  ceiling: ExemptionCeiling,
  seen: Set<string>,
  out: ModuleExemptionEntry[],
  problems: ExemptionProblem[]
): void {
  for (const entry of entries ?? []) {
    const where = `${module.key}.exemptions.${kind} "${entry.table}"`;
    const fail = (message: string): void => {
      problems.push({ module: module.key, message });
    };

    const reason = reasonProblem(where, entry.reason, rules.minimum);

    if (reason) fail(reason);

    if (!ceiling.tables.has(entry.table)) {
      fail(`${where} names a table that does not exist in sql/.`);
      continue;
    }

    if (!ceiling.moduleOwnsTable(module.key, entry.table)) {
      fail(
        `${where} names a table ${module.key} does not own (none of its ` +
          "code writes it). A module can only refuse for its own tables."
      );
      continue;
    }

    if (rules.central.has(entry.table)) {
      fail(
        `${where} is also on the central ${rules.centralName}. Keep it in ` +
          "exactly one place."
      );
      continue;
    }

    if (rules.ledger.has(entry.table)) {
      fail(
        `${where} is still on the central ${rules.ledgerName} ledger. ` +
          "The ledger only shrinks: pay the debt there, do not re-label it."
      );
      continue;
    }

    if (seen.has(entry.table)) {
      fail(`${where} is declared more than once.`);
      continue;
    }

    if (reason) continue;

    seen.add(entry.table);
    out.push(entry);
  }
}

const NONE: ReadonlySet<string> = new Set();

export function validateModuleExemptions(
  modules: readonly ExemptionModule[],
  ceiling: ExemptionCeiling,
  kind: ExemptionKind
): { valid: ValidExemptions; problems: ExemptionProblem[] } {
  const valid: ValidExemptions = {
    boundedByDesign: [],
    noSubjectData: [],
    grantReaders: []
  };
  const problems: ExemptionProblem[] = [];
  const seenBounded = new Set<string>();
  const seenSubject = new Set<string>();
  const seenFiles = new Set<string>();

  for (const module of modules) {
    const declared = module.exemptions;

    if (!declared) continue;

    if (kind === "boundedByDesign")
      validateTableEntries(
        module,
        "boundedByDesign",
        declared.boundedByDesign,
        {
          minimum: MIN_BOUNDED_REASON,
          central: ceiling.centralBounded ?? NONE,
          ledger: ceiling.centralBoundedLedger ?? NONE,
          centralName: "BOUNDED_BY_DESIGN",
          ledgerName: "TABLES_PREDATING_THE_RULE"
        },
        ceiling,
        seenBounded,
        valid.boundedByDesign,
        problems
      );

    if (kind === "noSubjectData")
      validateTableEntries(
        module,
        "noSubjectData",
        declared.noSubjectData,
        {
          minimum: MIN_NO_SUBJECT_REASON,
          central: ceiling.centralNoSubject ?? NONE,
          ledger: ceiling.centralSubjectLedger ?? NONE,
          centralName: "NO_SUBJECT_DATA",
          ledgerName: "TABLES_PREDATING_THE_SUBJECT_RULE"
        },
        ceiling,
        seenSubject,
        valid.noSubjectData,
        problems
      );

    const directory = moduleDirectory(module.key);

    for (const entry of kind === "grantReaders"
      ? (declared.grantReaders ?? [])
      : []) {
      const where = `${module.key}.exemptions.grantReaders "${entry.file}"`;
      const fail = (message: string): void => {
        problems.push({ module: module.key, message });
      };
      const reason = reasonProblem(
        where,
        entry.reason,
        MIN_GRANT_READER_REASON
      );

      if (reason) fail(reason);

      if (module.key === GRANT_MODEL_OWNER) {
        fail(
          `${where}: ${GRANT_MODEL_OWNER} owns the grant model, so its ` +
            "readers stay on the central GRANT_READERS list."
        );
        continue;
      }

      if (
        entry.file.includes("..") ||
        entry.file.includes("\\") ||
        !entry.file.startsWith(directory)
      ) {
        fail(
          `${where} is not inside ${directory}. A module can only record ` +
            "readers in its own directory."
        );
        continue;
      }

      if (!ceiling.fileExists(entry.file)) {
        fail(`${where} names a file that does not exist.`);
        continue;
      }

      if (ceiling.centralGrantReaderFiles?.has(entry.file)) {
        fail(
          `${where} is also on the central GRANT_READERS list. Keep it in ` +
            "exactly one place."
        );
        continue;
      }

      if (seenFiles.has(entry.file)) {
        fail(`${where} is declared more than once.`);
        continue;
      }

      if (reason) continue;

      seenFiles.add(entry.file);
      valid.grantReaders.push(entry);
    }
  }

  return { valid, problems };
}
