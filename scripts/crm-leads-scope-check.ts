/**
 * crm-leads-scope-check.ts — `bun run crm-leads:scope:check`.
 *
 * Issue #1739, ADR-0181 section 9: every route and every admin loader that
 * reads or writes a LEAD must decide the caller's business scope through the
 * scope helper of `crm-leads/application/lead-scope.ts`. Pure: source text only,
 * no database, no network.
 *
 * ## What it protects
 *
 * The confinement is per route: nothing at the chokepoint knows that a lead has a
 * scope, so a route that forgets the helper is a route that answers about every
 * lead of the tenant, with every test green (the tests ask the routes somebody
 * remembered to write a test for). That is the shape of the defect this gate
 * exists for — and it would be a NEW route that has it, so the set of routes is
 * not written down here: it is DISCOVERED from the tree, and a route added next
 * month is covered the day it lands.
 *
 * ## The rule
 *
 * 1. Every `export const <METHOD>` of every file under
 *    `src/pages/api/v1/crm-leads/` is a handler and is judged ON ITS OWN (the
 *    ADR-0063 lesson: a file whose `GET` is covered and whose `PATCH` is not is
 *    not covered). It must CALL one of {@link ROUTE_SCOPE_HELPERS} in code that
 *    can run: a name in a comment or a string, in a branch the compiler folds
 *    away (`if (false)`), after a `return`, in a local function nothing uses, or
 *    in text that belongs to another top-level statement does not count. The
 *    text is judged AFTER `Bun.Transpiler` (comments gone, constant branches
 *    folded, one statement per line), so the gate reads what would run, not what
 *    was typed.
 * 1b. The tree accepts ONE handler shape, `export const <GET|POST|PATCH|PUT|DELETE> =`.
 *    Any other export (`export async function GET`, `export const ALL`/`OPTIONS`/
 *    `HEAD`, `export { x as GET }`, `export { … } from`, `export *`, `export
 *    default`, `export let`, a second declarator) is a finding of its own, never
 *    exempt: discovery would not see it, so the handler would escape the rule.
 * 2. Every exported `load*` function of the two screen loader files must name
 *    one of {@link LOADER_SCOPE_HELPERS}.
 * 3. The only way out is {@link SCOPE_EXEMPTIONS}, keyed per HANDLER with a
 *    written reason, and an exemption that no longer matches a handler (or
 *    matches one that does use the helper) is itself a finding, so the list can
 *    only mean something.
 * 4. The gate asserts its OWN COUNT: a discovery that finds no handler (a
 *    renamed directory, a changed handler spelling) must fail loudly instead of
 *    passing over nothing. The covered count must also equal the discovered
 *    count minus the exemptions.
 *
 * Deny-only: nothing here can permit anything. It fails a build or says nothing.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

export const ROUTES_ROOT = "src/pages/api/v1/crm-leads";

export const LOADER_FILES: readonly string[] = [
  "src/modules/crm-leads/application/screen-loaders.ts",
  "src/modules/crm-leads/application/screen-write-loaders.ts"
];

/**
 * The scope helpers a route may name. Each is one of the functions of
 * `lead-scope.ts` that ends in a decision at the chokepoint; naming a
 * different function that merely sounds alike does not satisfy the rule.
 */
export const ROUTE_SCOPE_HELPERS: readonly string[] = [
  "refuseUnlessLeadVisible",
  "refuseUnlessLeadsVisible",
  "refuseUnlessRecordVisible",
  "coveredPipelineIds",
  "leadVisible",
  "pipelineVisible"
];

/** The helpers a screen loader may name (`screen-loaders.ts` wraps the route-side ones). */
export const LOADER_SCOPE_HELPERS: readonly string[] = [
  "screenLeadVisible",
  "screenCoveredPipelineIds",
  "coveredPipelineIds",
  "leadVisible"
];

/**
 * Handlers that do not read or write a LEAD, with the reason. Keyed
 * `<file>#<METHOD>` relative to `ROUTES_ROOT` (loaders: `<file>#<function>`
 * relative to the repo), so an exemption can never widen to a sibling handler.
 */
export const SCOPE_EXEMPTIONS: Readonly<Record<string, string>> = {
  "settings.ts#GET":
    "the tenant's own on/off switch and merge window: tenant configuration, no lead.",
  "settings.ts#PATCH":
    "the tenant's own on/off switch and merge window: tenant configuration, no lead.",
  "pipelines/index.ts#GET":
    "the pipeline CATALOGUE (names, codes, scope): configuration read by anyone who may read leads; it carries no lead. Narrowing it by scope is a separate decision (ADR-0181 section 8).",
  "pipelines/index.ts#POST":
    "creates a pipeline (`pipelines.configure`), which holds no lead yet. It refuses a scope the hierarchy port cannot resolve.",
  "pipelines/[id]/index.ts#GET":
    "one pipeline's catalogue: configuration, no lead.",
  "extension-fields/index.ts#GET":
    "the tenant's typed-extension declarations (key, label, type, bounds): configuration read by anyone who may read leads; it carries no lead and no scope (Issue #1679, like the pipeline catalogue, ADR-0181 section 8).",
  "extension-fields/index.ts#POST":
    "declares a typed extension field (`extensions.configure`, non-PII only), which holds no lead and carries no scope; tenant configuration like `pipelines.configure`. A confined holder of the key is not narrowed here (README open decision).",
  "extension-fields/[id].ts#PATCH":
    "relabels or archives an extension declaration (`extensions.configure`): tenant configuration, no lead, no scope. A value belongs to a lead and is decided through the lead's scope on `leads/[id]/extensions.ts`.",
  "milestone-types/index.ts#GET":
    "the tenant's milestone-type catalogue (codes and labels): configuration read by anyone who may read leads; it carries no lead and no scope (Issue #1680, like the pipeline catalogue, ADR-0181 section 8).",
  "milestone-types/index.ts#POST":
    "adds a milestone type (`milestones.configure`), which holds no lead and carries no scope; tenant configuration like `pipelines.configure`. A confined holder of the key is not narrowed here (README open decision).",
  "milestone-types/[id].ts#PATCH":
    "relabels or archives a milestone type (`milestones.configure`): tenant configuration, no lead, no scope. A recorded milestone belongs to a lead and is decided through the lead's scope on `leads/[id]/milestones.ts`.",
  "src/modules/crm-leads/application/screen-loaders.ts#loadCrmSettings":
    "the settings screen shows pipeline configuration and the tenant switch, no lead."
};

export type ScopeProblem = { handler: string; message: string };

export type Handler = {
  /** `<file>#<METHOD>` (routes) or `<repo path>#<function>` (loaders). */
  id: string;
  covered: boolean;
  /**
   * Set when the export is not of the one shape discovery understands. Never
   * exemptible: a handler the gate cannot see is a handler it cannot judge.
   */
  rejected?: string;
};

export const HANDLER_METHODS: readonly string[] = [
  "GET",
  "POST",
  "PATCH",
  "PUT",
  "DELETE"
];

/** Constant branches folded away, comments and types gone, one statement per line, top-level statements at column 0. */
const normaliser = new Bun.Transpiler({
  loader: "ts",
  deadCodeElimination: true
});
const exportScanner = new Bun.Transpiler({ loader: "ts" });

/** The printed text of one top-level statement, led by its first line (column 0). */
type Chunk = { head: string; text: string };

/** Splits printed code at column-0 lines that open a statement (a closer at column 0 continues the previous one). */
export function topLevelChunks(printed: string): Chunk[] {
  const chunks: { head: string; lines: string[] }[] = [];

  for (const line of printed.split("\n")) {
    if (/^[^\s}\])]/.test(line)) chunks.push({ head: line, lines: [line] });
    else chunks[chunks.length - 1]?.lines.push(line);
  }

  return chunks.map((chunk) => ({
    head: chunk.head,
    text: chunk.lines.join("\n")
  }));
}

const indentOf = (line: string): number =>
  line.length - line.trimStart().length;
const isCloser = (line: string): boolean => /^\s*[}\])]/.test(line);

/** Index of the last line of the statement or declaration that starts on line `from`. */
function statementEnd(lines: readonly string[], from: number): number {
  const indent = indentOf(lines[from]!);
  let end = from;

  while (end + 1 < lines.length) {
    const next = lines[end + 1]!;

    if (next.trim() === "") break;

    if (
      indentOf(next) > indent ||
      (indentOf(next) === indent && isCloser(next))
    ) {
      end += 1;
    } else break;
  }

  return end;
}

/**
 * Takes out of a statement's printed text what can never run: the lines after
 * an unconditional `return`/`throw` in the same block, and local functions that
 * nothing in the statement refers to (repeatedly, so a function used only by
 * another unused function goes too). A helper named only there is not a call.
 */
export function pruneDeadCode(text: string): string {
  const lines = text.split("\n");
  const dead = new Set<number>();

  for (let i = 0; i < lines.length; i += 1) {
    if (dead.has(i) || !/^\s*(?:return|throw)\b/.test(lines[i]!)) continue;

    const indent = indentOf(lines[i]!);

    for (let k = statementEnd(lines, i) + 1; k < lines.length; k += 1) {
      if (lines[k]!.trim() !== "" && indentOf(lines[k]!) < indent) break;

      dead.add(k);
    }
  }

  const declaration =
    /^\s*(?:async\s+)?function\s*\*?\s*([\w$]+)\s*\(|^\s*(?:const|let)\s+([\w$]+)\s*=\s*(?:async\s+)?(?:function\b|(?:\([^\n]*?\)|[\w$]+)\s*=>)/;

  for (let changed = true; changed;) {
    changed = false;

    for (let i = 0; i < lines.length; i += 1) {
      if (dead.has(i)) continue;

      const match = declaration.exec(lines[i]!);
      const name = match?.[1] ?? match?.[2];

      if (!name) continue;

      const end = statementEnd(lines, i);
      const own = new Set<number>();

      for (let k = i; k <= end; k += 1) own.add(k);

      const referenced = lines.some(
        (line, k) =>
          !dead.has(k) &&
          !own.has(k) &&
          new RegExp(`(?<![\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`).test(
            line
          )
      );

      if (!referenced) {
        for (const k of own) dead.add(k);

        changed = true;
      }
    }
  }

  return lines.filter((_, k) => !dead.has(k)).join("\n");
}

/** Blanks the content of single- and double-quoted strings: a name inside prose is not a call. */
function blankStrings(text: string): string {
  return text
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
    .replace(/'(?:[^'\\\n]|\\.)*'/g, "''");
}

/** Whether the live code of `text` CALLS one of `helpers`. */
export function callsHelper(text: string, helpers: readonly string[]): boolean {
  const live = blankStrings(pruneDeadCode(text));

  return helpers.some((helper) => new RegExp(`\\b${helper}\\(`).test(live));
}

/** Judges each `export const <METHOD>` of a route module on its own, and rejects any other export shape. */
export function sliceRouteHandlers(
  relativeFile: string,
  source: string,
  helpers: readonly string[] = ROUTE_SCOPE_HELPERS
): Handler[] {
  const printed = normaliser.transformSync(source);
  const chunks = topLevelChunks(printed);
  const handlers: Handler[] = [];
  const seen = new Set<string>();

  for (const chunk of chunks) {
    if (!/^export\b/.test(chunk.head)) continue;

    const method = new RegExp(
      `^export const (${HANDLER_METHODS.join("|")}) =`
    ).exec(chunk.head)?.[1];

    if (method) {
      seen.add(method);
      handlers.push({
        id: `${relativeFile}#${method}`,
        covered: callsHelper(chunk.text, helpers)
      });
    } else {
      handlers.push({
        id: `${relativeFile}#(export: ${chunk.head.slice(0, 48)})`,
        covered: false,
        rejected:
          "is not `export const <GET|POST|PATCH|PUT|DELETE> =`, the one handler shape this gate can judge. Rewrite it in that shape; a handler written another way (function declaration, `ALL`/`OPTIONS`/`HEAD`, a re-export, a default export) would escape the scope rule."
      });
    }
  }

  // The compiler's own list of exported names is the cross-check: a name that
  // is exported but was not seen as a handler (a second declarator in one
  // `export const`, an `export { … }` spelling the printer put elsewhere) is a
  // finding too.
  for (const name of exportScanner.scan(source).exports) {
    if (!seen.has(name) && !handlers.some((h) => h.rejected)) {
      handlers.push({
        id: `${relativeFile}#(export: ${name})`,
        covered: false,
        rejected: `exports \`${name}\` outside the one handler shape \`export const <METHOD> =\`: the gate cannot judge it.`
      });
    }
  }

  return handlers;
}

/** Judges each `export async function load*` of a loader module on its own, and rejects the spellings discovery would miss. */
export function sliceLoaders(
  repoRelativeFile: string,
  source: string,
  helpers: readonly string[] = LOADER_SCOPE_HELPERS
): Handler[] {
  const chunks = topLevelChunks(normaliser.transformSync(source));
  const handlers: Handler[] = [];

  for (const chunk of chunks) {
    const loader = /^export async function (load\w+)\b/.exec(chunk.head)?.[1];

    if (loader) {
      handlers.push({
        id: `${repoRelativeFile}#${loader}`,
        covered: callsHelper(chunk.text, helpers)
      });
    } else if (
      /^export (?:const|let|var|function\*?|class)\s+load\w*\b/.test(
        chunk.head
      ) ||
      /^export\s*\{/.test(chunk.head)
    ) {
      handlers.push({
        id: `${repoRelativeFile}#(export: ${chunk.head.slice(0, 48)})`,
        covered: false,
        rejected:
          "is a loader written in a shape other than `export async function load<Name>`: discovery would not see it, so it would escape the scope rule."
      });
    }
  }

  return handlers;
}

/** The rule, over discovered handlers. */
export function findScopeProblems(
  handlers: readonly Handler[],
  exemptions: Readonly<Record<string, string>> = SCOPE_EXEMPTIONS
): ScopeProblem[] {
  const problems: ScopeProblem[] = [];
  const byId = new Map(handlers.map((handler) => [handler.id, handler]));

  // The gate asserts its own count: finding nothing is a finding.
  if (handlers.length === 0) {
    problems.push({
      handler: "(discovery)",
      message:
        "found no crm-leads handler at all — the gate would pass over nothing. A renamed route directory or a changed handler spelling must be fixed here, not skipped."
    });
  }

  for (const handler of handlers) {
    if (handler.rejected) {
      problems.push({ handler: handler.id, message: handler.rejected });
    }
  }

  const required = handlers.filter(
    (handler) => !handler.rejected && !(handler.id in exemptions)
  );

  if (handlers.length > 0 && required.length === 0) {
    problems.push({
      handler: "(discovery)",
      message:
        "every discovered handler is exempt — the rule requires the scope helper on at least one."
    });
  }

  for (const handler of required) {
    if (!handler.covered) {
      problems.push({
        handler: handler.id,
        message:
          "reads or writes a lead without deciding the caller's business scope: it must CALL a helper of `crm-leads/application/lead-scope.ts` in code that can run (ADR-0181); a name in a comment, a string, a dead branch or an unused function does not count. Without it a caller confined to one brand answers about every brand's leads."
      });
    }
  }

  for (const id of Object.keys(exemptions)) {
    const handler = byId.get(id);

    if (!handler) {
      problems.push({
        handler: id,
        message:
          "is exempted but no longer exists as a handler — remove the entry."
      });
    } else if (handler.covered) {
      problems.push({
        handler: id,
        message:
          "is exempted but now names a scope helper — remove the entry so the list keeps meaning something."
      });
    }
  }

  return problems;
}

async function walk(dir: string): Promise<string[]> {
  const files: string[] = [];

  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);

    if (entry.isDirectory()) files.push(...(await walk(full)));
    else if (entry.name.endsWith(".ts")) files.push(full);
  }

  return files.sort();
}

/** Discovers every handler of the tree (routes) and of the two loader files. */
export async function collectHandlers(
  root: string = ROUTES_ROOT,
  loaderFiles: readonly string[] = LOADER_FILES
): Promise<Handler[]> {
  const handlers: Handler[] = [];

  for (const file of await walk(root)) {
    handlers.push(
      ...sliceRouteHandlers(
        path.relative(root, file).split(path.sep).join("/"),
        await readFile(file, "utf8")
      )
    );
  }

  for (const file of loaderFiles) {
    handlers.push(...sliceLoaders(file, await readFile(file, "utf8")));
  }

  return handlers;
}

async function main(): Promise<void> {
  const handlers = await collectHandlers();
  const problems = findScopeProblems(handlers);
  const required = handlers.filter(
    (h) => !h.rejected && !(h.id in SCOPE_EXEMPTIONS)
  );

  console.log(
    `crm-leads:scope:check — ${handlers.length} handler(s) discovered, ${required.length} must decide scope, ${required.filter((h) => h.covered).length} do, ${handlers.length - required.length} exempt.`
  );

  if (problems.length > 0) {
    for (const problem of problems) {
      console.error(`  ${problem.handler}: ${problem.message}`);
    }

    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
