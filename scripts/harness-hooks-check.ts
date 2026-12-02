#!/usr/bin/env bun
/**
 * `bun run harness:hooks:check` — Issue #1469. Validates the integration-harness
 * request hooks modules declare on `ModuleDescriptor.harnessHooks` against the
 * central ceiling in `scripts/lib/module-harness-hooks.ts` (own `testing/` file
 * that exports `harnessRequestHook`, paths of the module's own OpenAPI fragment,
 * unique non-reserved key). A deployment that declares nothing passes with 0.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";

import { listModules } from "../src/modules";
import {
  validateModuleHarnessHooks,
  type HarnessHookFacts
} from "./lib/module-harness-hooks";

export function fragmentPaths(moduleKey: string): ReadonlySet<string> {
  const file = `openapi/modules/${moduleKey.replaceAll("_", "-")}.openapi.yaml`;

  if (!existsSync(file)) return new Set();

  return new Set(
    Object.keys((parse(readFileSync(file, "utf8")) ?? {}).paths ?? {})
  );
}

export async function realFacts(
  modules: ReturnType<typeof listModules>
): Promise<HarnessHookFacts> {
  const exports = new Map<string, unknown>();

  for (const module of modules) {
    for (const hook of module.harnessHooks ?? []) {
      if (
        !hook.file.startsWith("src/modules/") ||
        hook.file.includes("..") ||
        !existsSync(hook.file)
      ) {
        continue;
      }

      const loaded = (await import(
        pathToFileURL(path.resolve(hook.file)).href
      )) as { harnessRequestHook?: unknown };

      exports.set(hook.file, loaded.harnessRequestHook);
    }
  }

  return {
    fileExists: (file) => existsSync(file) && statSync(file).isFile(),
    hookExport: (file) => exports.get(file),
    fragmentPaths
  };
}

async function main(): Promise<void> {
  const modules = listModules();
  const { hooks, problems } = validateModuleHarnessHooks(
    modules,
    await realFacts(modules)
  );

  if (problems.length > 0) {
    console.error(`harness:hooks:check GAGAL — ${problems.length} temuan:`);
    for (const problem of problems) console.error(`  - ${problem.message}`);
    process.exit(1);
  }

  console.log(
    `harness:hooks:check OK — ${hooks.length} hook request harness dari deskriptor modul (hook pusat: challenge).`
  );
}

if (import.meta.main) {
  await main();
}
