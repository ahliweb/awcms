/**
 * Scanner behind `bun run runtime:singletons:check` (Issue #1507, ADR-0172
 * Decision 4): finds process-wide MUTABLE state declared at the top level of a
 * `src/` module. State like that is one copy per process, so with
 * `APP_PROCESS_COUNT` above 1 every process has its own and they can disagree.
 *
 * ## What counts (the definition the gate enforces)
 *
 * A declaration that starts in column 0 of a non-test `src/**\/*.ts` file and is
 *
 * - any `let` (a reassignable binding is mutable module state by definition), or
 * - a `const` initialised with `new Map(`, `new Set(`, `new WeakMap(` or
 *   `new WeakSet(` that the SAME file mutates (`.set(`, `.add(`, `.delete(`,
 *   `.clear(`) or that is EXPORTED with a mutable type (a `ReadonlySet`/
 *   `ReadonlyMap` annotation is the author saying "never mutated"), or
 * - a `const` initialised with `[]` or `{}` that the same file mutates
 *   (`.push(`, `.splice(`, `.length =`, `NAME[...] =`, `NAME.prop =`).
 *
 * ## What it deliberately does NOT see (so nobody trusts it for more)
 *
 * - state hidden in a class instance, a closure, or a `const` object whose
 *   property is reassigned from ANOTHER file;
 * - `.astro` frontmatter (it runs per request, not per process);
 * - `scripts/` (jobs are separate containers, ADR-0172 Decision 5).
 *
 * It is a SYNTAX scan: it keeps a new singleton from landing unclassified, it
 * does not prove that a classified one is classified correctly.
 */

export type SingletonShape = "let" | "collection" | "plain_object_or_array";

export type FoundSingleton = {
  file: string;
  name: string;
  shape: SingletonShape;
  line: number;
};

export function singletonKey(file: string, name: string): string {
  return `${file}#${name}`;
}

const DECLARATION = /^(export\s+)?(const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)/;
const COLLECTION_INIT = /=\s*new\s+(Map|Set|WeakMap|WeakSet)\b/;
const PLAIN_INIT = /=\s*(\[\s*\]|\{\s*\})\s*(as\b[^;]*)?;?\s*$/;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Text of the declaration from its first line to the line that carries the `=` initialiser (a type annotation may span lines). */
function declarationHead(lines: string[], index: number): string {
  let head = lines[index]!;

  for (let i = index + 1; i < Math.min(lines.length, index + 8); i += 1) {
    if (/=/.test(head.replace(/=>/g, ""))) break;

    head += `\n${lines[i]}`;
  }

  return head;
}

export function scanSingletons(file: string, text: string): FoundSingleton[] {
  const lines = text.split("\n");
  const found: FoundSingleton[] = [];
  let inBlockString = false;

  lines.forEach((line, index) => {
    // Skip the inside of a multi-line template literal (generated HTML/JS
    // strings often start lines in column 0 with code-looking text).
    const backticks = (line.match(/(?<!\\)`/g) ?? []).length;
    const wasInside = inBlockString;

    if (backticks % 2 === 1) inBlockString = !inBlockString;

    if (wasInside) return;

    const match = line.match(DECLARATION);

    if (!match) return;

    const exported = Boolean(match[1]);
    const kind = match[2]!;
    const name = match[3]!;
    const head = declarationHead(lines, index);
    const nameRe = escapeRegex(name);

    if (kind === "let") {
      found.push({ file, name, shape: "let", line: index + 1 });

      return;
    }

    if (COLLECTION_INIT.test(head)) {
      const mutated = new RegExp(
        `\\b${nameRe}\\.(set|add|delete|clear)\\(`
      ).test(text);
      const readonlyTyped = /:\s*Readonly(Set|Map)\b/.test(head);

      if (mutated || (exported && !readonlyTyped)) {
        found.push({ file, name, shape: "collection", line: index + 1 });
      }

      return;
    }

    if (PLAIN_INIT.test(head.split("\n").join(" "))) {
      const mutated = new RegExp(
        `\\b${nameRe}\\.(push|splice|unshift|pop|shift)\\(|\\b${nameRe}\\.length\\s*=(?!=)|\\b${nameRe}\\[[^\\]]+\\]\\s*=[^=]|\\b${nameRe}\\.[A-Za-z_$][\\w$]*\\s*=[^=]`
      ).test(text);

      if (mutated) {
        found.push({
          file,
          name,
          shape: "plain_object_or_array",
          line: index + 1
        });
      }
    }
  });

  return found;
}

export type SingletonRegistryEntry = {
  class: "pure_or_derived" | "bounded_staleness" | "needs_coordination";
  reason: { en: string; id: string };
  /** Required for `needs_coordination`: the issue or ADR that owns the fix. */
  followUp?: string;
};

export type SingletonProblem =
  | { kind: "unclassified"; key: string; line: number; shape: SingletonShape }
  | { kind: "stale"; key: string }
  | { kind: "invalid"; key: string; message: string };

const CLASSES = new Set([
  "pure_or_derived",
  "bounded_staleness",
  "needs_coordination"
]);

/** Two-way comparison of what the scanner found against the registry. */
export function compareWithRegistry(
  found: FoundSingleton[],
  registry: Record<string, SingletonRegistryEntry>
): SingletonProblem[] {
  const problems: SingletonProblem[] = [];
  const foundKeys = new Set<string>();

  for (const item of found) {
    const key = singletonKey(item.file, item.name);

    foundKeys.add(key);

    if (!(key in registry)) {
      problems.push({
        kind: "unclassified",
        key,
        line: item.line,
        shape: item.shape
      });
    }
  }

  for (const [key, entry] of Object.entries(registry)) {
    if (!foundKeys.has(key)) {
      problems.push({ kind: "stale", key });
    }

    if (!CLASSES.has(entry.class)) {
      problems.push({
        kind: "invalid",
        key,
        message: `unknown class "${String(entry.class)}"`
      });
    }

    for (const lang of ["en", "id"] as const) {
      if (!entry.reason?.[lang] || entry.reason[lang].trim().length < 12) {
        problems.push({
          kind: "invalid",
          key,
          message: `reason.${lang} is missing or too short to be a reason`
        });
      }
    }

    if (entry.class === "needs_coordination" && !entry.followUp?.trim()) {
      problems.push({
        kind: "invalid",
        key,
        message: "a needs_coordination entry must name its followUp"
      });
    }
  }

  return problems;
}

export function formatSingletonProblem(problem: SingletonProblem): string {
  switch (problem.kind) {
    case "unclassified":
      return `${problem.key} (line ${problem.line}, ${problem.shape}) is process-wide mutable state with no row in src/lib/server/process-singleton-registry.ts. Classify it (pure_or_derived, bounded_staleness or needs_coordination) with a reason in en and id.`;
    case "stale":
      return `${problem.key} has a registry row but the scanner no longer finds that singleton. Remove the row (or fix the key if the declaration was renamed or moved).`;
    case "invalid":
      return `${problem.key}: ${problem.message}.`;
  }
}
