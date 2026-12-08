#!/usr/bin/env bun
/**
 * `bun run api:session-free:generate` / `api:session-free:check` — Issue #1468.
 * Derives the session-free body endpoints declared on the module OpenAPI
 * fragments into `src/lib/security/session-free-derived.generated.ts`.
 * See `scripts/lib/session-free-derive.ts` for the central ceiling.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import prettier from "prettier";
import { parse } from "yaml";

import { CENTRAL_SESSION_FREE_BODY_ENDPOINTS } from "../src/lib/security/api-body-auth-boundary";
import {
  ALLOWED_PUBLIC_OPERATIONS,
  catchAllRouteProblems,
  discoverRouteFiles,
  routeFileToTemplate
} from "./api-spec-check";
import {
  deriveSessionFreeEndpoints,
  GENERATED_PATH,
  renderGenerated,
  type FragmentDoc
} from "./lib/session-free-derive";

const MODULES_DIR = "openapi/modules";

export function loadFragments(): FragmentDoc[] {
  return readdirSync(MODULES_DIR)
    .filter((file) => file.endsWith(".openapi.yaml"))
    .sort()
    .map((file) => ({
      fragment: file.replace(/\.openapi\.yaml$/, ""),
      paths: (parse(readFileSync(path.join(MODULES_DIR, file), "utf8")) ?? {})
        .paths
    }));
}

export function centralKeys(): Set<string> {
  return new Set(
    CENTRAL_SESSION_FREE_BODY_ENDPOINTS.map(
      (endpoint) =>
        `${endpoint.method} ${endpoint.pattern.replace(/:[A-Za-z][A-Za-z0-9]*/g, ":_")}`
    )
  );
}

export async function routeTemplates(
  dir: string = path.resolve("src/pages/api/v1")
): Promise<string[]> {
  const files = await discoverRouteFiles(dir);

  // Fail closed (Issue #1750): an empty discovery (routes moved to another
  // extension or directory) must not turn the own-route and swallow guards
  // into silent no-ops, and a catch-all is not modelled by the derivation.
  if (files.length === 0) {
    throw new Error(
      `route discovery returned no route files under ${dir}; refusing to derive session-free endpoints without the route tree (the own-route and swallow guards would be no-ops).`
    );
  }

  const catchAll = catchAllRouteProblems(files);

  if (catchAll.length > 0) throw new Error(catchAll.join("\n"));

  return files.map(routeFileToTemplate);
}

export async function build(): Promise<{
  text: string;
  problems: string[];
  count: number;
}> {
  const { entries, problems } = deriveSessionFreeEndpoints(
    loadFragments(),
    ALLOWED_PUBLIC_OPERATIONS,
    centralKeys(),
    { routeTemplates: await routeTemplates() }
  );
  const text = await prettier.format(renderGenerated(entries), {
    ...((await prettier.resolveConfig(GENERATED_PATH)) ?? {}),
    filepath: GENERATED_PATH
  });

  return { text, problems, count: entries.length };
}

async function main(): Promise<void> {
  const check = process.argv.includes("--check");
  const { text, problems, count } = await build();

  if (problems.length > 0) {
    console.error(
      `api:session-free:${check ? "check" : "generate"} GAGAL — ${problems.length} masalah:`
    );
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }

  if (check) {
    const current = readFileSync(GENERATED_PATH, "utf8");

    if (current !== text) {
      console.error(
        `api:session-free:check GAGAL — ${GENERATED_PATH} tidak sama dengan hasil derivasi fragmen OpenAPI. Jalankan \`bun run api:session-free:generate\` (jangan edit berkas itu dengan tangan).`
      );
      process.exit(1);
    }

    console.log(
      `api:session-free:check OK — ${count} endpoint bebas-sesi diturunkan dari fragmen, berkas ter-generate identik.`
    );
    return;
  }

  writeFileSync(GENERATED_PATH, text);
  console.log(`Updated: ${GENERATED_PATH} (${count} endpoint).`);
}

if (import.meta.main) {
  await main();
}
