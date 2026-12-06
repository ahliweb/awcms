/**
 * Real-filesystem facts for `validateModuleExemptions` (Issue #1467) and
 * `validateModuleExpectedPrivileges` (Issue #1471): whether a module OWNS a
 * table, and whether a file exists. Kept apart from the pure validators (tests
 * inject their own) and from the gates (so none of them imports another's
 * constants).
 *
 * ## What "the module owns this table" means (Issue #1748)
 *
 * It used to mean "some source file under the module directory mentions the
 * name". That read `module.ts`, the very file that carries
 * `table: "awcms_x"`, so every freshly declared table was "owned" by the
 * declaration that named it: a module could state an expectation or a refusal
 * for `awcms_sessions` and pass. The test that should have caught it injected a
 * stub.
 *
 * Ownership now rests on a fact the declaration cannot write: the module's own
 * code PERFORMS A WRITE on the table, a literal `INSERT INTO` / `UPDATE` /
 * `DELETE FROM` / `MERGE INTO` naming it, in a source file other than the
 * descriptor, with comments removed. A name in `module.ts`, in a comment, in a
 * string constant or in a read (`FROM` / `JOIN`) proves nothing and is ignored.
 *
 * It pairs with `modules:table-writes:check` (ADR-0013 section 6), which fails
 * when a table is written by more than one module: a module cannot acquire a
 * claim on another module's table by writing it without that second gate going
 * red.
 *
 * Known limit, stated rather than hidden: a table the module's code never
 * writes literally (written only by a descriptor-driven engine, a worker script
 * or interpolated SQL) is NOT owned for this purpose, so a module cannot declare
 * it. That is the fail-closed side; such an entry stays on its central list.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { moduleDirectory } from "./module-environment";
import { stripComments } from "./source-text";
import { stripSqlComments } from "./table-rls-states";

const SOURCE_EXTENSIONS = [".ts", ".astro", ".sql"];
const cache = new Map<string, readonly OwnSource[]>();

export type OwnSource = { path: string; text: string };

/**
 * Every `.ts` / `.astro` / `.sql` file under `root`, EXCEPT the descriptor
 * itself (`<root>/module.ts`): the declaration is the thing being checked, so it
 * cannot also be the evidence.
 */
export function readModuleSources(root: string): OwnSource[] {
  const sources: OwnSource[] = [];
  const descriptor = join(root, "module.ts");

  const walk = (directory: string): void => {
    if (!existsSync(directory)) return;

    for (const entry of readdirSync(directory)) {
      const path = join(directory, entry);

      if (statSync(path).isDirectory()) {
        walk(path);
      } else if (
        path !== descriptor &&
        SOURCE_EXTENSIONS.some((ext) => path.endsWith(ext))
      ) {
        sources.push({ path, text: readFileSync(path, "utf8") });
      }
    }
  };

  walk(root);

  return sources;
}

function withoutComments(source: OwnSource): string {
  if (source.path.endsWith(".sql")) return stripSqlComments(source.text);

  const text = stripComments(source.text);

  return source.path.endsWith(".astro")
    ? text.replace(/<!--[\s\S]*?-->/g, " ")
    : text;
}

/**
 * Does any of `sources` perform a write on `table`? Whole identifier only
 * (`awcms_crm_lead` must not match `awcms_crm_leads`); an optional `public.`
 * qualifier and `ONLY` are accepted.
 */
export function sourcesWriteTable(
  sources: readonly OwnSource[],
  table: string
): boolean {
  const write = new RegExp(
    `\\b(?:INSERT\\s+INTO|UPDATE|DELETE\\s+FROM|MERGE\\s+INTO)\\s+(?:ONLY\\s+)?(?:public\\.)?${table}(?![a-z0-9_])`,
    "i"
  );

  return sources.some((source) => write.test(withoutComments(source)));
}

/**
 * Does the module's own code (its directory, descriptor excluded) write
 * `table`? `directory` defaults to the module's real directory; a test passes a
 * temporary one.
 */
export function moduleOwnsTable(
  moduleKey: string,
  table: string,
  directory?: string
): boolean {
  const root = directory ?? moduleDirectory(moduleKey);
  let sources = directory === undefined ? cache.get(moduleKey) : undefined;

  if (sources === undefined) {
    sources = readModuleSources(root);

    if (directory === undefined) cache.set(moduleKey, sources);
  }

  return sourcesWriteTable(sources, table);
}

export function fileExists(file: string): boolean {
  return existsSync(file) && statSync(file).isFile();
}
