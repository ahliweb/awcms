import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  MAX_CELL_LENGTH,
  MIN_FILLER_RUN_LENGTH,
  checkAgentDocFillerRuns,
  checkAgentDocTables,
  isAgentDocPath
} from "../scripts/lib/agent-doc-table-checks.mjs";

const ROOT = resolve(import.meta.dirname, "..");
/** @param {number} long */
const padded = (long) =>
  [
    "| A | B |",
    "| - | " + "-".repeat(long) + " |",
    "| x | " + "y".repeat(long) + " |",
    "| z | short" + " ".repeat(long - 5) + " |"
  ].join("\n");

describe("isAgentDocPath", () => {
  test("covers agent-loaded files only", () => {
    for (const p of [
      "AGENTS.md",
      "AGENTS.id.md",
      "CLAUDE.md",
      ".claude/skills/x/SKILL.md",
      ".claude/agents/a.md"
    ])
      expect(isAgentDocPath(p)).toBe(true);
    for (const p of [
      "docs/awcms/x.md",
      "README.md",
      ".claude/worktrees/t1/AGENTS.md",
      ".claude/worktrees/t1/.claude/skills/x/SKILL.md",
      ".claude/settings.json"
    ])
      expect(isAgentDocPath(p)).toBe(false);
  });
});

describe("checkAgentDocTables", () => {
  test("a table with a cell over the limit is reported (cell and run)", () => {
    const p = checkAgentDocTables("a.md", padded(MAX_CELL_LENGTH + 50));
    expect(p.some((x) => x.message.includes("table cell"))).toBe(true);
    expect(p.some((x) => x.message.includes("run of"))).toBe(true);
  });
  test("a table at the limit passes", () => {
    expect(checkAgentDocTables("a.md", padded(MAX_CELL_LENGTH))).toEqual([]);
  });
  test("a bare padded run is reported even with short cell text", () => {
    const row = "| a" + " ".repeat(400) + "| b |";
    expect(checkAgentDocTables("a.md", row).length).toBe(1);
  });
  test("code fences and non-table lines are ignored", () => {
    const t = "```\n" + padded(500) + "\n```\n" + "x".repeat(900);
    expect(checkAgentDocTables("a.md", t)).toEqual([]);
  });
  test("tables inside blockquotes are checked", () => {
    const t = padded(400)
      .split("\n")
      .map((l) => "> " + l)
      .join("\n");
    expect(checkAgentDocTables("a.md", t).length).toBeGreaterThan(0);
  });
  test("an escaped pipe does not split a cell", () => {
    const t = "| a | " + "x\\|".repeat(120) + " |";
    expect(
      checkAgentDocTables("a.md", t).some((x) => x.message.includes("cell"))
    ).toBe(true);
  });
});

describe("checkAgentDocFillerRuns", () => {
  test("the owner's figure: 500 identical padding characters", () => {
    expect(MIN_FILLER_RUN_LENGTH).toBe(500);
  });
  for (const char of [" ", "-", "=", "_", "."]) {
    test(`a run of 499 ${JSON.stringify(char)} passes and 500 fails`, () => {
      const at = (/** @type {number} */ n) => "start" + char.repeat(n) + "end";
      expect(checkAgentDocFillerRuns("a.md", at(499))).toEqual([]);
      const problems = checkAgentDocFillerRuns("a.md", "x\n" + at(500));
      expect(problems.length).toBe(1);
      expect(problems[0]?.line).toBe(2);
    });
  }
  test("fenced blocks, prose and blockquotes are all checked", () => {
    const run = "=".repeat(600);
    for (const text of ["```\n" + run + "\n```", run, "> " + run]) {
      expect(checkAgentDocFillerRuns("a.md", text).length).toBe(1);
    }
  });
  test("a long run of MIXED characters is not a filler run", () => {
    expect(checkAgentDocFillerRuns("a.md", "=-".repeat(600))).toEqual([]);
  });
  test("ordinary text of any length passes", () => {
    expect(checkAgentDocFillerRuns("a.md", "word ".repeat(400))).toEqual([]);
  });
});

describe("the real repo", () => {
  test("gate script passes on the working tree", () => {
    const out = execFileSync("bun", ["scripts/check-agent-doc-tables.mjs"], {
      cwd: ROOT,
      encoding: "utf8"
    });
    expect(out).toContain("OK");
  });
  test("mutation: the old padded AGENTS.md table is caught", () => {
    const text = readFileSync(resolve(ROOT, "AGENTS.md"), "utf8");
    const long = "Modul ".repeat(70);
    const mutated =
      text +
      `\n| Kategori | Modul |\n| --- | ${"-".repeat(long.length)} |\n| a | ${long} |\n`;
    expect(checkAgentDocTables("AGENTS.md", text)).toEqual([]);
    expect(checkAgentDocTables("AGENTS.md", mutated).length).toBeGreaterThan(0);
  });
  test("mutation: a 500-character rule line in AGENTS.md is caught", () => {
    const text = readFileSync(resolve(ROOT, "AGENTS.md"), "utf8");
    expect(checkAgentDocFillerRuns("AGENTS.md", text)).toEqual([]);
    const mutated = text + "\n" + "=".repeat(500) + "\n";
    expect(checkAgentDocFillerRuns("AGENTS.md", mutated).length).toBe(1);
  });
});
