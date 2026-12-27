#!/usr/bin/env bun
/**
 * `bun run i18n:screens:check` — ADR-0095, the coverage half.
 *
 * `i18n:catalog:check` answers "is every msgid the code ASKS FOR declared?" —
 * consistency. It says nothing about the English sentence sitting in a template
 * that nobody ever wrapped in `t()`, and its own header records that fusing the
 * two would produce a gate that is green while every answer it gives is wrong.
 *
 * This is the other question: **which admin screens still render untranslated
 * literal text?** It is deliberately a SEPARATE gate with a SEPARATE ledger.
 *
 * ## Why a ledger rather than a pass/fail
 *
 * Forty-three screens carry roughly 1,300 literal strings between them. A gate
 * that demanded all of them at once would have exactly two outcomes: the whole
 * i18n capability waits months behind one enormous unreviewable change, or the
 * gate is switched off. The ledger takes the third option — every screen not yet
 * translated is NAMED, the count may only SHRINK, and a newly added screen has
 * to be translated because it cannot join a list that never grows.
 *
 * That is the same instrument ADR-0094 used to take the subject-data ledger from
 * 139 to 0, and the same one `data-lifecycle:table-coverage:check` uses for its
 * 108 predating tables.
 *
 * ## What counts as an untranslated literal
 *
 * A literal that a reader sees and no translation call produced, wherever it
 * stands in the template: between two tags, inside an expression, or after one.
 * `lib/astro-template-text.ts` reads it from the syntax tree and says what it
 * leaves out: attributes, and a text that reaches the template under a name (a
 * label map in the frontmatter, the argument of a helper).
 *
 * So a screen that passes may still have an untranslated `placeholder` or a
 * stored value in an option list. `aria-label` is read since Issue #2247. Claiming otherwise would be the "green while every answer is
 * wrong" failure this gate was written to avoid, and it has had it once: until
 * Issue #2233 it reported every screen as translated while 143 texts, nearly all
 * of them inside an expression, were English for every reader.
 *
 * ## Text written by a browser script (Issue #2223)
 *
 * The template scan skips `<script>` because code is not template text. What a
 * script WRITES to the page is, and a script cannot translate: the catalogue is
 * a server module. So every error, confirmation and busy label written there is
 * English for every reader. An empty screen ledger never said so, and more than
 * six hundred of them had collected behind it.
 *
 * They are now counted per file, against a ledger of their own
 * (`lib/i18n-script-text-ledger.ts`) that may only shrink. The fix is to render
 * the text with `t()` into a `data-msg-*` attribute and read it from there.
 *
 * What this half does not see: text in the shared modules under `src/lib/ui`,
 * a sentence put together from single lower-case words, and text that arrives
 * in an API response.
 *
 * Pure: reads source text. No database, no network.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import {
  extractTemplateText,
  isTranslatableText
} from "./lib/astro-template-text";
import { SCRIPT_TEXT_AWAITING_TRANSLATION } from "./lib/i18n-script-text-ledger";
import { listFilesRecursive } from "./lib/repo-files";
import { astroScripts } from "./lib/single-flight-scan";
import {
  stringLiterals,
  stripComments,
  type StringLiteral
} from "./lib/source-text";

const REPO_ROOT = join(import.meta.dir, "..");
const SCREENS_ROOT = join(REPO_ROOT, "src", "pages", "admin");

/** Where the admin's browser scripts are written inside `.astro` files. */
const SCRIPT_ROOTS = ["src/pages/admin", "src/components", "src/layouts"];

/**
 * Admin screens NOT yet migrated to `t()`, and therefore still rendering English
 * to every reader.
 *
 * **This list may only SHRINK.** A screen that gains translations must be
 * removed from it in the same change, and the gate reports an entry that no
 * longer belongs — a stale ledger reads as debt that does not exist, which is
 * how a counter stops being believed.
 *
 * A NEW screen may not be added here. That is the point: the migration is
 * finite, and the way it stays finite is that nothing new joins it.
 *
 * **IT IS NOW EMPTY, AND THAT IS THE END STATE.** All 43 screens render their
 * template text through `t()`. The list stays rather than being deleted because
 * emptiness is what makes the gate absolute: with no entries, the FIRST
 * untranslated literal on any screen fails the build, and there is no existing
 * row for it to hide behind.
 *
 * What the last 23 literals had in common is worth keeping: every one was a
 * sentence split by an interpolated value or a `<code>`/`<strong>` — the shape
 * the bulk migration could not mechanise. They are merged into whole msgids
 * with placeholders. Where the value is OPTIONAL (a tenant code that may not
 * resolve) that means TWO msgids, one per branch, because a single `{code}`
 * entry renders "platform tenant ()" when it is absent.
 */
export const SCREENS_AWAITING_TRANSLATION: readonly string[] = [];

interface Finding {
  readonly screen: string;
  readonly samples: readonly string[];
  readonly count: number;
}

function listScreens(): string[] {
  const found: string[] = [];

  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);

      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }

      if (entry.endsWith(".astro")) {
        found.push(relative(SCREENS_ROOT, full));
      }
    }
  };

  walk(SCREENS_ROOT);

  return found.sort();
}

/**
 * Positions whose string is a name for the machine, whatever it looks like: a
 * compared value, a class, a selector, an event, a developer error. The audit
 * `reason` belongs here as well: it is stored data, and a record must not
 * change language with the person who caused it.
 */
const MACHINE_POSITION =
  /(?:[=!]==?|\bcase|\breason:|\bclassName\s*=|\b(?:querySelector(?:All)?|closest|matches|matchMedia|getElementById|createElement(?:NS)?|[gs]etAttribute(?:NS)?|(?:has|remove|toggle)Attribute|(?:add|remove)EventListener|classList\.\w+|console\.\w+|onAction|onSubmit|onSubmitAll|fetch)(?:<[^()]*>)?\(|\bnew\s+\w*(?:Error|Event|URL)\()\s*$/;

/** A selector, a path, a URL or a media type. */
const MACHINE_SHAPE =
  /^(?:[.#[*@/<]|https?:|data:)|\[[\w-]+[~|^$*]?[=\]]|^[\w.+-]+\/[\w.+*-]+$/;

/** `btn btn-secondary`: lower-case names, at least one of them hyphenated. */
const CLASS_LIST = /^(?=.*[-_])[a-z][\w-]*(?:\s+[a-z][\w-]*)*$/;

/** A capitalised word on its own ("Remove", "Saving…"), or two words in a row. */
const READER_SHAPE =
  /^\W*[A-Z][a-z]{2,}(?:[\s….,:;!?'")]|$)|[A-Za-z]{2,}[.,:;!?)]*\s+[("“—]*\s*[A-Za-z]{2,}/;

function isReaderText({ text, before }: StringLiteral): boolean {
  const plain = text.trim();
  // A value standing where a word would ("expires {} UTC") counts as one.
  const sentence = plain.replace(/(?<=^|\s)\{\}(?=$|[\s.,:;!?)])/g, "value");

  return (
    /[A-Za-z]{3}/.test(plain) &&
    READER_SHAPE.test(sentence) &&
    !MACHINE_SHAPE.test(plain) &&
    !CLASS_LIST.test(plain) &&
    !MACHINE_POSITION.test(before)
  );
}

/** The reader text an `.astro` file writes in its browser scripts. */
export function extractScriptText(source: string): string[] {
  return stringLiterals(stripComments(astroScripts(source)))
    .filter(isReaderText)
    .map((literal) => literal.text);
}

/** What the script ledger and the tree disagree about, one line per file. */
export function scriptLedgerProblems(
  found: ReadonlyMap<string, readonly string[]>,
  ledger: Readonly<Record<string, number>>
): string[] {
  const problems: string[] = [];

  for (const file of new Set([...found.keys(), ...Object.keys(ledger)])) {
    const texts = found.get(file) ?? [];
    const allowed = ledger[file] ?? 0;

    if (texts.length > allowed) {
      problems.push(
        `${file} writes ${texts.length} text(s) in a browser script and the ledger allows ${allowed}. A script cannot translate: render the text with t() into a data-msg-* attribute and read it from there (see /admin/users for the pattern). Texts: ${texts.map((text) => JSON.stringify(text.slice(0, 60))).join(", ")}`
      );
    } else if (texts.length < allowed) {
      problems.push(
        `${file} is on the script ledger with ${allowed} text(s) but has ${texts.length} now: ${texts.length === 0 ? "remove the entry" : `lower the entry to ${texts.length}`}, so the number cannot grow back.`
      );
    }
  }

  return problems;
}

/** The untranslated text of one screen. A file that does not parse is named. */
function untranslatedText(screen: string): string[] {
  const source = readFileSync(join(SCREENS_ROOT, screen), "utf8");

  try {
    return extractTemplateText(source).filter(isTranslatableText);
  } catch (error) {
    throw new Error(`${screen}: ${(error as Error).message}`, { cause: error });
  }
}

function scan(screen: string): Finding | null {
  const offenders = untranslatedText(screen);

  if (offenders.length === 0) return null;

  return {
    screen,
    count: offenders.length,
    samples: offenders.slice(0, 3)
  };
}

/** Reader text in browser scripts, by repo-relative file. */
export function findScriptText(): Map<string, string[]> {
  const found = new Map<string, string[]>();

  for (const root of SCRIPT_ROOTS) {
    for (const full of listFilesRecursive(join(REPO_ROOT, root), {
      extensions: [".astro"]
    })) {
      const texts = extractScriptText(readFileSync(full, "utf8"));

      if (texts.length > 0) found.set(relative(REPO_ROOT, full), texts);
    }
  }

  return found;
}

function main(): void {
  const screens = listScreens();

  // Guard the fixture: an empty scan would report "all translated" while
  // checking nothing — the failure mode PROJECT_STATE §4 records for gates that
  // stop matching.
  if (screens.length < 20) {
    process.stderr.write(
      `i18n:screens:check FAILED — found only ${screens.length} admin screens, which means the scan stopped working rather than that the screens went away.\n`
    );
    process.exit(1);
  }

  const ledger = new Set(SCREENS_AWAITING_TRANSLATION);
  const untranslated = screens
    .map((screen) => scan(screen))
    .filter((finding): finding is Finding => finding !== null);

  const problems: string[] = [];

  for (const finding of untranslated) {
    if (ledger.has(finding.screen)) continue;

    problems.push(
      `${finding.screen} renders ${finding.count} untranslated literal(s) and is not on the ledger — wrap them in t() (see /admin/account for the pattern). Examples: ${finding.samples.map((sample) => JSON.stringify(sample.slice(0, 60))).join(", ")}`
    );
  }

  const untranslatedNames = new Set(
    untranslated.map((finding) => finding.screen)
  );

  for (const entry of SCREENS_AWAITING_TRANSLATION) {
    if (!screens.includes(entry)) {
      problems.push(
        `${entry} is on the ledger but no longer exists — remove the entry.`
      );
      continue;
    }

    if (!untranslatedNames.has(entry)) {
      problems.push(
        `${entry} is on the ledger but renders no untranslated literals any more — remove the entry so the count keeps meaning something.`
      );
    }
  }

  const scriptText = findScriptText();

  problems.push(
    ...scriptLedgerProblems(scriptText, SCRIPT_TEXT_AWAITING_TRANSLATION)
  );

  if (problems.length > 0) {
    process.stderr.write(
      `i18n:screens:check FAILED — ${problems.length} problem(s):\n\n`
    );

    for (const problem of problems) process.stderr.write(`  - ${problem}\n`);

    process.stderr.write("\n");
    process.exit(1);
  }

  const done = screens.length - untranslated.length;
  const inScripts = [...scriptText.values()].flat().length;

  process.stdout.write(
    `i18n:screens:check OK — template text translated on ${done}/${screens.length} admin screens, ${SCREENS_AWAITING_TRANSLATION.length} on the shrink-only ledger; ${inScripts} text(s) in the browser scripts of ${scriptText.size} files still on the script ledger.\n`
  );
}

if (import.meta.main) {
  main();
}
