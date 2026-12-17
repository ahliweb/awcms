#!/usr/bin/env bun
/**
 * `bun run admin:ux-rules:audit` - static audit of every admin screen against
 * the fourteen mandatory screen rules (docs/awcms/14_ui_ux_design_system.md,
 * epic #1786). Prints a per-rule pass/fail table with file:line offenders,
 * lists the rules a machine cannot decide as "manual", and exits 1 on any
 * failure. Pure: reads source text and the module registry, no database.
 *
 * `--gate` is the CI mode (`bun run admin:ux-rules:check`, part of
 * `bun run check`): it exits 1 only on a finding of a rule in `GATED_RULES`;
 * the other rules stay report-only until they are cleared.
 *
 * `--json` prints the result as JSON; `--limit <n>` caps listed offenders per
 * rule (default 8; 0 lists all).
 */
import { listModules } from "../src/modules";
import { resolveSidebarLabel } from "../src/modules/module-management/domain/sidebar-menu";
import {
  checkScreen,
  checkUniqueMenuLabels,
  GATED_RULES,
  RULES,
  type Finding,
  type NavLabel
} from "./lib/admin-ux-rules";

export async function collectScreens(): Promise<string[]> {
  const files: string[] = [];
  for await (const f of new Bun.Glob("src/pages/admin/**/*.astro").scan({
    cwd: process.cwd(),
    dot: true
  })) {
    files.push(f);
  }
  return files.sort();
}

export function collectMenuLabels(): NavLabel[] {
  const entries: NavLabel[] = [];
  for (const mod of listModules()) {
    for (const nav of mod.navigation ?? []) {
      entries.push({
        module: mod.key,
        path: nav.path,
        label: resolveSidebarLabel(nav.labelKey, nav.label)
      });
    }
  }
  return entries;
}

export async function runAudit(): Promise<{
  screens: number;
  findings: Finding[];
}> {
  const screens = await collectScreens();
  const findings: Finding[] = [];
  for (const file of screens) {
    findings.push(...checkScreen(file, await Bun.file(file).text()));
  }
  findings.push(...checkUniqueMenuLabels(collectMenuLabels()));
  return { screens: screens.length, findings };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const li = args.indexOf("--limit");
  const limit = li >= 0 ? Number(args[li + 1]) : 8;
  const { screens, findings } = await runAudit();
  if (json) {
    console.log(JSON.stringify({ screens, findings }, null, 2));
  } else {
    console.log(`Admin UX rule audit: ${screens} screens\n`);
    for (const def of RULES) {
      const own = findings.filter((f) => f.rule === def.rule);
      const files = new Set(own.map((f) => f.file));
      const status =
        def.mode === "manual" ? "MANUAL" : own.length === 0 ? "PASS" : "FAIL";
      console.log(
        `Rule ${def.rule} [${def.mode}] ${status}: ${def.title}` +
          (own.length ? ` (${own.length} findings in ${files.size} files)` : "")
      );
      if (def.gates.length) console.log(`  gates: ${def.gates.join(", ")}`);
      if (def.manual) console.log(`  manual: ${def.manual}`);
      for (const f of limit > 0 ? own.slice(0, limit) : own) {
        console.log(`  - ${f.file}:${f.line} ${f.message}`);
      }
      if (limit > 0 && own.length > limit) {
        console.log(`  ... ${own.length - limit} more (use --limit 0)`);
      }
    }
  }
  const failing = args.includes("--gate")
    ? findings.filter((f) => GATED_RULES.includes(f.rule))
    : findings;
  if (args.includes("--gate") && !json) {
    console.log(
      `\nGate: rules ${GATED_RULES.join(", ")} ` +
        (failing.length === 0
          ? "pass."
          : `FAIL with ${failing.length} finding(s).`)
    );
  }
  process.exit(failing.length > 0 ? 1 : 0);
}
