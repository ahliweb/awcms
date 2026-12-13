#!/usr/bin/env bun
/**
 * check-agent-doc-tables.mjs — gate: no padded table runs in agent-loaded docs,
 * and no run of 500+ identical padding characters anywhere in them (Issue #1711). Pure logic and the rationale live in
 * `scripts/lib/agent-doc-table-checks.mjs`. Run: `bun run check:agent-doc-tables`.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve, relative, sep } from "node:path";
import {
  checkAgentDocFillerRuns,
  checkAgentDocTables,
  isAgentDocPath
} from "./lib/agent-doc-table-checks.mjs";

const ROOT = resolve(import.meta.dirname, "..");

/** @returns {string[]} POSIX paths relative to ROOT */
function agentDocs() {
  /** @type {string[]} */
  const out = [];
  /** @param {string} dir */
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, e.name);
      const rel = relative(ROOT, abs).split(sep).join("/");
      if (e.isDirectory()) {
        if (e.name === "node_modules" || rel === ".claude/worktrees") continue;
        walk(abs);
      } else if (isAgentDocPath(rel)) out.push(rel);
    }
  };
  for (const e of readdirSync(ROOT, { withFileTypes: true })) {
    if (e.isFile() && isAgentDocPath(e.name)) out.push(e.name);
  }
  walk(join(ROOT, ".claude"));
  return out.sort();
}

const files = agentDocs();
const problems = files.flatMap((f) => {
  const text = readFileSync(join(ROOT, f), "utf8");
  return [...checkAgentDocTables(f, text), ...checkAgentDocFillerRuns(f, text)];
});
for (const p of problems) console.error(`${p.file}:${p.line}: ${p.message}`);
if (problems.length > 0) {
  console.error(
    `check:agent-doc-tables FAILED (${problems.length} problem(s))`
  );
  process.exit(1);
}
console.log(`check:agent-doc-tables OK (${files.length} agent-loaded files)`);
