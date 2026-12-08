/**
 * crm-follow-up-scope-check.ts — `bun run crm-follow-up:scope:check`.
 *
 * Issue #1813, ADR-0183 section 8: every route and every admin loader that
 * reads or writes a follow-up TASK, STOP SIGNAL or RULE must decide the
 * caller's business scope through the scope helpers of
 * `crm-follow-up/application/follow-up-scope.ts` (or the `CrmLeadScopePort`
 * they stand on). Pure: source text only, no database, no network.
 *
 * It REUSES the discovery and the judgement of `crm-leads:scope:check`
 * (`scripts/crm-leads-scope-check.ts`: the printed-code reading, the dead-code
 * pruning, the one-handler-shape rule, the "decide BEFORE `runIdempotent`" order
 * and the own-count rule); only the roots, the helper names and the exemptions
 * are this module's. Nothing here lists routes: a route added next month under
 * `src/pages/api/v1/crm-follow-up/` is covered the day it lands.
 *
 * Besides the per-handler rule it holds the BOUNDARY of ADR-0183 section 3 in
 * place: `crm_follow_up` reads no `crm_leads` table and imports nothing from
 * `crm_leads`' modules (the decision comes from the neutral
 * `CrmLeadScopePort`), so a second copy of the coverage rules cannot grow here.
 *
 * Deny-only: nothing here can permit anything. It fails a build or says nothing.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import {
  findScopeProblems,
  sliceLoaders,
  sliceRouteHandlers,
  type Handler,
  type ScopeProblem
} from "./crm-leads-scope-check";

export const ROUTES_ROOT = "src/pages/api/v1/crm-follow-up";

export const LOADER_FILES: readonly string[] = [
  "src/modules/crm-follow-up/application/screen-loaders.ts"
];

export const MODULE_ROOT = "src/modules/crm-follow-up";

/**
 * What a route may name: each decides at the chokepoint through the port.
 * `coveredPipelineIds` is the list filter (the ids it returns go into the
 * query), `pipelineVisible` the picker narrowing.
 */
export const ROUTE_SCOPE_HELPERS: readonly string[] = [
  "refuseUnlessTaskVisible",
  "refuseUnlessRuleVisible",
  "refuseUnlessLeadStopVisible",
  "refuseUncoveredRulePipeline",
  "coveredPipelineIds",
  "pipelineVisible"
];

/** What a screen loader may name. */
export const LOADER_SCOPE_HELPERS: readonly string[] = [
  "coveredPipelineIds",
  "targetVisible"
];

/**
 * Handlers that do not read or write a task, a stop signal or a rule, with the
 * reason. Keyed like `crm-leads:scope:check` (`<file>#<METHOD>` relative to the
 * routes root), so an exemption can never widen to a sibling handler.
 */
export const SCOPE_EXEMPTIONS: Readonly<Record<string, string>> = {
  "settings.ts#GET":
    "the tenant's own on/off switch and notice cap: tenant configuration, no task, signal or rule.",
  "settings.ts#PATCH":
    "the tenant's own on/off switch and notice cap: tenant configuration, no task, signal or rule."
};

/** Names a `crm_follow_up` source file may not contain (the boundary). */
const FORBIDDEN_IN_MODULE: readonly { pattern: RegExp; why: string }[] = [
  {
    pattern: /from\s+["'][^"']*\/crm-leads\//,
    why: "imports from `crm_leads`. Ask `CrmLeadScopePort` (`src/modules/_shared/ports/crm-lead-scope-port.ts`), whose adapter is the one implementation of lead confinement; a second copy of the coverage rules must not grow here (ADR-0183 section 3)."
  },
  {
    pattern: /\bawcms_crm_(?:leads|pipelines|pipeline_[a-z_]+|lead_[a-z_]+)\b/,
    why: "names a `crm_leads` table. This module reads no lead table: a pipeline is stamped on its own rows by the database and the scope is resolved through the port (ADR-0183 section 1)."
  }
];

async function walk(dir: string): Promise<string[]> {
  const files: string[] = [];

  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);

    if (entry.isDirectory()) files.push(...(await walk(full)));
    else if (entry.name.endsWith(".ts")) files.push(full);
  }

  return files.sort();
}

/** Discovers every handler of the route tree and of the loader files. */
export async function collectHandlers(
  root: string = ROUTES_ROOT,
  loaderFiles: readonly string[] = LOADER_FILES
): Promise<Handler[]> {
  const handlers: Handler[] = [];

  for (const file of await walk(root)) {
    handlers.push(
      ...sliceRouteHandlers(
        path.relative(root, file).split(path.sep).join("/"),
        await readFile(file, "utf8"),
        ROUTE_SCOPE_HELPERS,
        {}
      )
    );
  }

  for (const file of loaderFiles) {
    handlers.push(
      ...sliceLoaders(
        file,
        await readFile(file, "utf8"),
        LOADER_SCOPE_HELPERS,
        {}
      )
    );
  }

  return handlers;
}

/** The boundary, over `(file, source)` pairs. Comments are ignored, so a header may NAME what it forbids. */
export function findBoundaryProblems(
  files: readonly { file: string; source: string }[]
): ScopeProblem[] {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const problems: ScopeProblem[] = [];

  for (const { file, source } of files) {
    // The ADR-0183 port consumers are TypeScript sources: print them so a
    // comment (which names tables and modules on purpose) is not read as code.
    const printed = transpiler.transformSync(source);

    for (const { pattern, why } of FORBIDDEN_IN_MODULE) {
      if (pattern.test(printed.replace(/"(?:[^"\\\n]|\\.)*"/g, '""'))) {
        problems.push({ handler: file, message: `${why}` });
      }
    }
  }

  return problems;
}

/** Import specifiers are strings, so the import rule reads the printed code WITHOUT blanking them. */
export function findImportBoundaryProblems(
  files: readonly { file: string; source: string }[]
): ScopeProblem[] {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const problems: ScopeProblem[] = [];

  for (const { file, source } of files) {
    for (const spec of transpiler.scanImports(source).map((i) => i.path)) {
      if (/(?:^|\/)crm-leads(?:\/|$)/.test(spec)) {
        problems.push({
          handler: file,
          message: `imports \`${spec}\`. ${FORBIDDEN_IN_MODULE[0]!.why}`
        });
      }
    }
  }

  return problems;
}

export async function collectModuleSources(
  root: string = MODULE_ROOT
): Promise<{ file: string; source: string }[]> {
  return Promise.all(
    (await walk(root)).map(async (file) => ({
      file,
      source: await readFile(file, "utf8")
    }))
  );
}

async function main(): Promise<void> {
  const handlers = await collectHandlers();
  const sources = await collectModuleSources();
  const problems = [
    ...findScopeProblems(handlers, SCOPE_EXEMPTIONS),
    ...findBoundaryProblems(sources),
    ...findImportBoundaryProblems(sources)
  ];
  const required = handlers.filter(
    (h) => !h.rejected && !(h.id in SCOPE_EXEMPTIONS)
  );

  console.log(
    `crm-follow-up:scope:check — ${handlers.length} handler(s) discovered, ${required.length} must decide scope, ${required.filter((h) => h.covered).length} do, ${handlers.length - required.length} exempt; ${sources.length} module file(s) checked for the crm_leads boundary.`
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
