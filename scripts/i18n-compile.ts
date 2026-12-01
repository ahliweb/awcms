#!/usr/bin/env bun
/**
 * `bun run i18n:compile` — compiles `locales/*.po` into
 * `src/lib/i18n/catalogs/<locale>.generated.ts` (ADR-0095 §"Keputusan 3").
 *
 * ## Why compile at all, instead of reading `.po` at request time
 *
 * `Dockerfile.production`'s `runtime` stage copies `dist/`, `node_modules/`, and
 * `package.json`. It does NOT copy `locales/`, any more than it copies
 * `scripts/` — and that omission is exactly how 29 registered jobs came to exit
 * `Script not found` in production while every gate stayed green
 * (`docs/PROJECT_STATE.md` §4). A catalog read from disk at request time is the
 * same defect one subsystem over, with a quieter failure: no error, no log line,
 * just every screen silently reverting to English.
 *
 * Compiling to a TS module makes the catalog part of the bundle, so it either
 * ships with the app or fails the build. There is no third state.
 *
 * ## Why a `.generated` suffix, and why this script is in the `check` chain
 *
 * A `.generated` file whose generator is not run by CI is a claim, not a fact —
 * this repo has the scar. `bun run i18n:catalog:check` recompiles and compares
 * bytes, so a hand-edited catalog or a stale one fails `bun run check`.
 *
 * Pure: reads `locales/`, writes `src/lib/i18n/catalogs/`. No database, no
 * network.
 */
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  readdirSync,
  statSync
} from "node:fs";
import { join, relative } from "node:path";

import { parsePo, catalogKey, type PoFile } from "../src/lib/i18n/po";
import {
  PLURAL_FORM_COUNT,
  SUPPORTED_LOCALES,
  isSupportedLocale,
  type Locale
} from "../src/lib/i18n/locales";

const REPO_ROOT = join(import.meta.dir, "..");
const LOCALES_DIR = join(REPO_ROOT, "locales");
const OUTPUT_DIR = join(REPO_ROOT, "src", "lib", "i18n", "catalogs");
const MODULES_DIR = join(REPO_ROOT, "src", "modules");

/** Directory, inside a module, that holds its catalogue fragments (#1460). */
export const MODULE_LOCALES_DIRNAME = "locales";

/**
 * One parsed `.po` source of a locale: the central catalogue or a module
 * fragment. `label` is the repo-relative path, used in every error message so a
 * duplicate or a bad header names the FILE it is in, not just a line number.
 */
export interface PoSource {
  readonly label: string;
  readonly parsed: PoFile;
  /** True for `src/modules/<module>/locales/<locale>.po`. */
  readonly fragment: boolean;
}

export interface CompiledLocale {
  readonly locale: Locale;
  /** The generated module source, exactly as it should exist on disk. */
  readonly source: string;
  /** Entries carrying at least one non-empty translation. */
  readonly translatedCount: number;
  /** Entries present but untranslated or fuzzy. */
  readonly untranslatedCount: number;
  /** Every key the catalog declares, translated or not. */
  readonly declaredKeys: readonly string[];
}

export class CatalogCompileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CatalogCompileError";
  }
}

export function poPathFor(locale: Locale): string {
  return join(LOCALES_DIR, `${locale}.po`);
}

export function outputPathFor(locale: Locale): string {
  return join(OUTPUT_DIR, `${locale}.generated.ts`);
}

/**
 * Validates a parsed catalog and renders its generated module.
 *
 * Exported so `i18n-catalog-check.ts` can produce the expected bytes without
 * writing anything — the freshness check is a byte comparison against this
 * exact function's output.
 */
export function compileCatalog(
  locale: Locale,
  parsed: PoFile,
  fragments: readonly PoSource[] = []
): CompiledLocale {
  const declaredLanguage = parsed.headers["language"];

  if (declaredLanguage !== locale) {
    throw new CatalogCompileError(
      `locales/${locale}.po declares "Language: ${declaredLanguage ?? "<missing>"}" but must declare "${locale}". A catalog whose header disagrees with its filename is one wrong import away from serving the wrong language.`
    );
  }

  const expectedForms = PLURAL_FORM_COUNT[locale];
  const pluralForms = parsed.headers["plural-forms"] ?? "";
  const npluralsMatch = /nplurals\s*=\s*(\d+)/.exec(pluralForms);
  const declaredNplurals = npluralsMatch ? Number(npluralsMatch[1]) : null;

  if (declaredNplurals !== expectedForms) {
    throw new CatalogCompileError(
      `locales/${locale}.po declares nplurals=${declaredNplurals ?? "<missing>"} but src/lib/i18n/locales.ts declares ${expectedForms} plural form(s) for "${locale}". The header is verified against the code, never evaluated (ADR-0095) — so the two must be made to agree by hand.`
    );
  }

  // A fragment may omit its header (the central file owns Project-Id-Version
  // and the plural rule), but one that DOES declare a language must agree with
  // its filename, for the same reason the central header must.
  for (const fragment of fragments) {
    const fragmentLanguage = fragment.parsed.headers["language"];

    if (fragmentLanguage !== undefined && fragmentLanguage !== locale) {
      throw new CatalogCompileError(
        `${fragment.label} declares "Language: ${fragmentLanguage}" but must declare "${locale}" (or omit the header).`
      );
    }
  }

  const sources: readonly PoSource[] = [
    {
      label: `locales/${locale}.po`,
      parsed,
      fragment: false
    },
    ...fragments
  ];

  // A duplicate key means two translations of the same string, and whichever
  // lost the race is dead weight that a translator will keep maintaining. The
  // entry is identified by file + line so the second one is findable. Across
  // files it is an error too: a msgid owned by a module AND by the central
  // file (or by two modules) has no single owner to maintain it.
  const seen = new Map<string, string>();
  const catalog: Record<string, string[]> = {};
  const declaredKeys: string[] = [];
  let translatedCount = 0;
  let untranslatedCount = 0;

  for (const source of sources)
    for (const entry of source.parsed.entries) {
      const key = catalogKey(entry.msgid, entry.context);
      const previous = seen.get(key);

      if (previous !== undefined) {
        throw new CatalogCompileError(
          `${source.label} line ${entry.line}: duplicate entry for msgid "${entry.msgid}"${entry.context ? ` (context "${entry.context}")` : ""}, first defined at ${previous}.`
        );
      }

      seen.set(key, `${source.label} line ${entry.line}`);
      declaredKeys.push(key);

      if (entry.msgidPlural !== null && entry.msgstr.length !== expectedForms) {
        throw new CatalogCompileError(
          `${source.label} line ${entry.line}: plural entry "${entry.msgid}" has ${entry.msgstr.length} form(s), expected ${expectedForms}.`
        );
      }

      // Fuzzy is UNTRANSLATED, as gettext treats it: the string changed and the
      // old translation may now be wrong. Emitting it would ship a translation
      // nobody approved.
      const usable = entry.fuzzy
        ? []
        : entry.msgstr.filter((form) => form !== "");

      if (usable.length === 0) {
        untranslatedCount += 1;
        // Omitted from the emitted object entirely — `createTranslator` falls back
        // to the msgid, which is the correct English.
        continue;
      }

      translatedCount += 1;
      catalog[key] = [...entry.msgstr];
    }

  const body = Object.keys(catalog)
    .sort()
    .map((key) => {
      const forms = catalog[key] ?? [];

      return `  ${JSON.stringify(key)}: [${forms
        .map((form) => JSON.stringify(form))
        .join(", ")}]`;
    })
    .join(",\n");

  const source = `// GENERATED by \`bun run i18n:compile\` from locales/${locale}.po — DO NOT EDIT.
//
// Freshness is enforced by \`bun run i18n:catalog:check\`, which recompiles the
// .po and compares bytes. Edit locales/${locale}.po and recompile instead.
//
// Untranslated and fuzzy entries are deliberately ABSENT rather than present as
// empty strings: a lookup miss falls back to the msgid, which is the English
// source text (ADR-0095).
import type { CompiledCatalog } from "../catalog";

export const ${locale.toUpperCase()}_CATALOG: CompiledCatalog = {
${body}
};
`;

  return {
    locale,
    source,
    translatedCount,
    untranslatedCount,
    declaredKeys
  };
}

/**
 * Finds every module catalogue fragment (`src/modules/<m>/locales/<locale>.po`,
 * #1460), validated against the objects it names:
 *
 * - the directory must belong to a real module (`module.ts` beside it) — a
 *   fragment under a name that is not a module is orphaned text no one owns;
 * - the file must be `<locale>.po` for a locale in `SUPPORTED_LOCALES` — a
 *   `fr.po` nobody compiles would be a translation that silently never ships;
 * - nothing else may live in the directory.
 *
 * Returned sorted by path so the merge order is deterministic. A deployment
 * with no fragment directories gets an empty list and compiles exactly as
 * before.
 */
export function discoverFragments(
  modulesDir: string = MODULES_DIR,
  repoRoot: string = REPO_ROOT
): readonly { readonly locale: Locale; readonly path: string }[] {
  if (!existsSync(modulesDir)) return [];

  const found: { locale: Locale; path: string }[] = [];

  for (const moduleName of readdirSync(modulesDir).sort()) {
    const localesDir = join(modulesDir, moduleName, MODULE_LOCALES_DIRNAME);

    if (!existsSync(localesDir) || !statSync(localesDir).isDirectory())
      continue;

    const label = relative(repoRoot, localesDir);

    if (!existsSync(join(modulesDir, moduleName, "module.ts"))) {
      throw new CatalogCompileError(
        `${label} declares catalogue fragments, but src/modules/${moduleName} has no module.ts — a fragment must belong to a real module.`
      );
    }

    for (const fileName of readdirSync(localesDir).sort()) {
      const match = /^([A-Za-z0-9_-]+)\.po$/.exec(fileName);
      const locale = match?.[1];

      if (locale === undefined || !isSupportedLocale(locale)) {
        throw new CatalogCompileError(
          `${label}/${fileName} is not a catalogue fragment of a supported locale. Allowed: ${SUPPORTED_LOCALES.map((l) => `${l}.po`).join(", ")}.`
        );
      }

      found.push({ locale, path: join(localesDir, fileName) });
    }
  }

  return found;
}

/**
 * Every parsed `.po` source of `locale`: the central file first, then module
 * fragments in path order. Both are read during the transition; entries may
 * live in either (but never both — see the duplicate check).
 */
export function loadLocaleSources(
  locale: Locale,
  options: {
    readonly localesDir?: string;
    readonly modulesDir?: string;
    readonly repoRoot?: string;
  } = {}
): readonly PoSource[] {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const path = join(options.localesDir ?? LOCALES_DIR, `${locale}.po`);

  if (!existsSync(path)) {
    throw new CatalogCompileError(
      `locales/${locale}.po does not exist, but "${locale}" is in SUPPORTED_LOCALES. Either add the catalog or remove the locale.`
    );
  }

  const sources: PoSource[] = [
    {
      label: `locales/${locale}.po`,
      parsed: parsePo(readFileSync(path, "utf8")),
      fragment: false
    }
  ];

  for (const fragment of discoverFragments(
    options.modulesDir ?? MODULES_DIR,
    repoRoot
  )) {
    if (fragment.locale !== locale) continue;

    sources.push({
      label: relative(repoRoot, fragment.path),
      parsed: parsePo(readFileSync(fragment.path, "utf8")),
      fragment: true
    });
  }

  return sources;
}

/** Reads and compiles one locale, throwing on a missing or invalid file. */
export function compileLocale(
  locale: Locale,
  options: Parameters<typeof loadLocaleSources>[1] = {}
): CompiledLocale {
  const [central, ...fragments] = loadLocaleSources(locale, options);

  return compileCatalog(locale, central!.parsed, fragments);
}

export function compileAll(): readonly CompiledLocale[] {
  return SUPPORTED_LOCALES.map((locale) => compileLocale(locale));
}

function main(): void {
  mkdirSync(OUTPUT_DIR, { recursive: true });

  for (const compiled of compileAll()) {
    writeFileSync(outputPathFor(compiled.locale), compiled.source, "utf8");

    const total = compiled.translatedCount + compiled.untranslatedCount;
    process.stdout.write(
      `${compiled.locale}: ${compiled.translatedCount}/${total} translated -> src/lib/i18n/catalogs/${compiled.locale}.generated.ts\n`
    );
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exit(1);
  }
}
