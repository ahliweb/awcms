/**
 * runtime-singletons-check.ts — `bun run runtime:singletons:check`.
 *
 * Issue #1507, ADR-0172 Decision 4. Every process-wide mutable singleton under
 * `src/` must have a row in `src/lib/server/process-singleton-registry.ts`, and
 * every row must still match a singleton. Two-way, like the other registry
 * gates. Pure filesystem scan: no database, no network.
 */
import { Glob } from "bun";

import { PROCESS_SINGLETONS } from "../src/lib/server/process-singleton-registry";
import {
  compareWithRegistry,
  formatSingletonProblem,
  scanSingletons,
  type FoundSingleton
} from "./lib/process-singleton-scan";

export async function collectSingletons(root = "."): Promise<FoundSingleton[]> {
  const found: FoundSingleton[] = [];

  for await (const file of new Glob("src/**/*.ts").scan(root)) {
    if (file.includes(".test.") || file.endsWith(".d.ts")) continue;

    found.push(
      ...scanSingletons(file, await Bun.file(`${root}/${file}`).text())
    );
  }

  return found.sort((a, b) =>
    `${a.file}#${a.name}`.localeCompare(`${b.file}#${b.name}`)
  );
}

if (import.meta.main) {
  const found = await collectSingletons();
  const problems = compareWithRegistry(found, PROCESS_SINGLETONS);

  if (problems.length > 0) {
    console.error(
      `runtime:singletons:check failed — ${problems.length} problem(s):`
    );

    for (const problem of problems) {
      console.error(`  - ${formatSingletonProblem(problem)}`);
    }

    process.exit(1);
  }

  const counts = new Map<string, number>();

  for (const entry of Object.values(PROCESS_SINGLETONS)) {
    counts.set(entry.class, (counts.get(entry.class) ?? 0) + 1);
  }

  console.log(
    `runtime:singletons:check OK — ${found.length} process-wide singletons, all classified (${[
      ...counts
    ]
      .map(([name, n]) => `${name} ${n}`)
      .join(", ")}).`
  );
}
