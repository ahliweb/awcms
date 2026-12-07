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
 *    not covered). It must name one of {@link ROUTE_SCOPE_HELPERS}.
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

import { stripComments } from "./lib/source-text";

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
  "pipelines/[id]/revisions.ts#POST":
    "publishes a pipeline revision (`pipelines.configure`); an occupied stage is migrated explicitly and audited, and the lead rows are not read back.",
  "src/modules/crm-leads/application/screen-loaders.ts#loadCrmSettings":
    "the settings screen shows pipeline configuration and the tenant switch, no lead."
};

export type ScopeProblem = { handler: string; message: string };

export type Handler = {
  /** `<file>#<METHOD>` (routes) or `<repo path>#<function>` (loaders). */
  id: string;
  covered: boolean;
};

/** Splits a route module on `export const <METHOD>` and judges each handler alone. */
export function sliceRouteHandlers(
  relativeFile: string,
  source: string,
  helpers: readonly string[] = ROUTE_SCOPE_HELPERS
): Handler[] {
  const code = stripComments(source);
  const marks = [
    ...code.matchAll(/^export const (GET|POST|PATCH|PUT|DELETE)\b/gm)
  ].map((match) => ({ method: match[1]!, index: match.index! }));

  return marks.map((mark, position) => {
    const end =
      position + 1 < marks.length ? marks[position + 1]!.index : code.length;
    const body = code.slice(mark.index, end);

    return {
      id: `${relativeFile}#${mark.method}`,
      covered: helpers.some((helper) =>
        new RegExp(`\\b${helper}\\(`).test(body)
      )
    };
  });
}

/** Splits a loader module on `export async function load*` and judges each alone. */
export function sliceLoaders(
  repoRelativeFile: string,
  source: string,
  helpers: readonly string[] = LOADER_SCOPE_HELPERS
): Handler[] {
  const code = stripComments(source);
  const marks = [...code.matchAll(/^export async function (load\w+)\b/gm)].map(
    (match) => ({ name: match[1]!, index: match.index! })
  );

  return marks.map((mark, position) => {
    const end =
      position + 1 < marks.length ? marks[position + 1]!.index : code.length;
    const body = code.slice(mark.index, end);

    return {
      id: `${repoRelativeFile}#${mark.name}`,
      covered: helpers.some((helper) =>
        new RegExp(`\\b${helper}\\(`).test(body)
      )
    };
  });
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

  const required = handlers.filter((handler) => !(handler.id in exemptions));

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
          "reads or writes a lead without deciding the caller's business scope: it must name a helper of `crm-leads/application/lead-scope.ts` (ADR-0181). Without it a caller confined to one brand answers about every brand's leads."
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
  const required = handlers.filter((h) => !(h.id in SCOPE_EXEMPTIONS));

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
