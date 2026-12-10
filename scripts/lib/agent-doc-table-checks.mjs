/**
 * agent-doc-table-checks.mjs — pure logic for the agent-doc table-cell gate
 * (Issue #1711).
 *
 * ## Why this exists
 *
 * Prettier aligns every column of a markdown table to its WIDEST cell. One cell
 * of 1,000 characters therefore pads EVERY other row of that column with up to
 * 1,000 spaces, and the separator row becomes a run of 1,000 dashes. The file
 * stays valid markdown and renders fine, but an agent that loads it pays for
 * thousands of tokens of whitespace and — worse — has to read rows whose real
 * content is buried in padding. `AGENTS.md` and `.claude/**` are read by EVERY
 * agent session, so this is where the cost multiplies.
 *
 * ## The rule
 *
 * Inside a table row of an agent-loaded file, neither of these may occur:
 *
 * 1. a CELL whose trimmed text is longer than `MAX_CELL_LENGTH` (300) — long
 *    prose belongs in a list or a paragraph under the table, where prettier does
 *    not pad it;
 * 2. a RUN of spaces or dashes longer than `MAX_RUN_LENGTH` (300) — the visible
 *    symptom, which also catches a table that was padded by hand or by a tool
 *    other than prettier.
 *
 * 300 is the owner's decision (Issue #1711 comment, 2026-12-06): above ~300
 * characters a cell is a paragraph pretending to be a table cell; below it,
 * prettier's padding stays under a few hundred characters per row. The two
 * checks are separate on purpose — rule 2 is what actually costs tokens, rule 1
 * names the cause and keeps working if the formatter ever changes.
 *
 * Scope is deliberately NARROW (agent-loaded files only); the other `docs/**`
 * files are tidied separately and are not gated (see `isAgentDocPath`).
 *
 * ## Filler runs anywhere in the file
 *
 * The owner's decision names a second shape besides the long cell: repeated
 * text of 500 characters or more. `checkAgentDocFillerRuns` rejects a run of
 * `MIN_FILLER_RUN_LENGTH` (500) or more of ONE padding character (space, `-`,
 * `=`, `_`, `.`) on any line of an agent-loaded file, table or not, fenced or
 * not: a rule line of 600 `=` or a padded code block costs the same tokens and
 * carries the same refusal risk as a padded table. Inside a table row the
 * stricter 300 limit above already applies; this rule covers the rest.
 */

export const MAX_CELL_LENGTH = 300;
export const MAX_RUN_LENGTH = 300;
/** A run of this many identical padding characters (or more) fails. */
export const MIN_FILLER_RUN_LENGTH = 500;

const FILLER_RUN = new RegExp(
  `( |-|=|_|\\.)\\1{${MIN_FILLER_RUN_LENGTH - 1},}`,
  "g"
);

/** @typedef {{ file: string, line: number, message: string }} Problem */

/**
 * True for the files an agent session loads: `AGENTS*.md` and `CLAUDE*.md` at
 * the repo root, and every `.claude/**\/*.md` (skills, agents) EXCEPT
 * `.claude/worktrees/**`, which holds checkouts of other branches.
 *
 * @param {string} relPath POSIX path relative to the repo root
 */
export function isAgentDocPath(relPath) {
  if (/^(AGENTS|CLAUDE)(\.[^/]+)?\.md$/.test(relPath)) return true;
  if (!relPath.startsWith(".claude/") || !relPath.endsWith(".md")) return false;
  return !relPath.startsWith(".claude/worktrees/");
}

/**
 * Split a table row into its cells, honouring `\|` escapes.
 *
 * @param {string} row
 * @returns {string[]}
 */
function cellsOf(row) {
  return row
    .trim()
    .split(/(?<!\\)\|/)
    .slice(1, -1)
    .map((/** @type {string} */ c) => c.trim());
}

/**
 * @param {string} file path used in the report
 * @param {string} text file contents
 * @returns {Problem[]}
 */
export function checkAgentDocTables(file, text) {
  /** @type {Problem[]} */
  const problems = [];
  /** @type {string | null} */
  let fence = null;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const fenceMatch = /^\s*(?:>\s*)*(`{3,}|~{3,})/.exec(raw);
    if (fenceMatch) {
      const marker = (fenceMatch[1] ?? "").charAt(0);
      if (fence === null) fence = marker;
      else if (marker === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;
    // a table row, possibly inside a blockquote
    const row = raw.replace(/^\s*(?:>\s?)*/, "");
    if (!row.startsWith("|")) continue;

    const longestCell = Math.max(
      0,
      ...cellsOf(row).map((/** @type {string} */ c) => c.length)
    );
    if (longestCell > MAX_CELL_LENGTH) {
      problems.push({
        file,
        line: i + 1,
        message: `table cell of ${longestCell} characters (max ${MAX_CELL_LENGTH}); move the prose out of the table into a list or paragraph (Issue #1711)`
      });
    }
    const runs = row.match(/ +|-+/g) ?? [];
    const longestRun = Math.max(0, ...runs.map((r) => r.length));
    if (longestRun > MAX_RUN_LENGTH) {
      problems.push({
        file,
        line: i + 1,
        message: `run of ${longestRun} spaces/dashes in a table row (max ${MAX_RUN_LENGTH}); a long cell makes prettier pad the whole column (Issue #1711)`
      });
    }
  }
  return problems;
}

/**
 * Runs of `MIN_FILLER_RUN_LENGTH` or more of one padding character, on any line
 * (tables, prose, blockquotes and fenced blocks alike).
 *
 * @param {string} file path used in the report
 * @param {string} text file contents
 * @returns {Problem[]}
 */
export function checkAgentDocFillerRuns(file, text) {
  /** @type {Problem[]} */
  const problems = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    for (const match of (lines[i] ?? "").matchAll(FILLER_RUN)) {
      const char = match[1] === " " ? "space" : `"${match[1]}"`;
      problems.push({
        file,
        line: i + 1,
        message: `run of ${match[0].length} identical ${char} characters (max ${MIN_FILLER_RUN_LENGTH - 1}); repeated padding is rejected anywhere in an agent-loaded file (Issue #1711)`
      });
    }
  }
  return problems;
}
