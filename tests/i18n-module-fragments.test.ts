/**
 * #1460 — per-module gettext catalogue fragments merged by `i18n:compile`.
 *
 * Pure: builds throwaway `locales/` + `src/modules/` trees in a temp directory
 * and drives the same functions the gate runs. The control being proven is the
 * gate's REFUSAL of a bad declaration, so every refusal test below goes red if
 * its check is removed (see the mutation notes in the PR).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CatalogCompileError,
  compileLocale,
  discoverFragments,
  loadLocaleSources
} from "../scripts/i18n-compile";
import { placeholderMismatches } from "../scripts/i18n-catalog-check";

const HEADER = {
  en: `msgid ""\nmsgstr ""\n"Language: en\\n"\n"Plural-Forms: nplurals=2; plural=(n != 1);\\n"\n\n`,
  id: `msgid ""\nmsgstr ""\n"Language: id\\n"\n"Plural-Forms: nplurals=1; plural=0;\\n"\n\n`
};

const roots: string[] = [];

function tree(options: {
  central?: { en?: string; id?: string };
  modules?: Record<
    string,
    { moduleTs?: boolean; files?: Record<string, string> }
  >;
}) {
  const root = mkdtempSync(join(tmpdir(), "awcms-i18n-frag-"));
  roots.push(root);

  mkdirSync(join(root, "locales"), { recursive: true });
  writeFileSync(
    join(root, "locales", "en.po"),
    HEADER.en + (options.central?.en ?? "")
  );
  writeFileSync(
    join(root, "locales", "id.po"),
    HEADER.id + (options.central?.id ?? "")
  );

  for (const [name, spec] of Object.entries(options.modules ?? {})) {
    const dir = join(root, "src", "modules", name);
    mkdirSync(join(dir, "locales"), { recursive: true });

    if (spec.moduleTs !== false) writeFileSync(join(dir, "module.ts"), "");

    for (const [file, body] of Object.entries(spec.files ?? {})) {
      writeFileSync(join(dir, "locales", file), body);
    }
  }

  return {
    root,
    options: {
      localesDir: join(root, "locales"),
      modulesDir: join(root, "src", "modules"),
      repoRoot: root
    }
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

const entry = (msgid: string, msgstr = "") =>
  `msgid ${JSON.stringify(msgid)}\nmsgstr ${JSON.stringify(msgstr)}\n\n`;

describe("module catalogue fragments (#1460)", () => {
  test("a deployment that declares no fragments compiles exactly as before", () => {
    const { options } = tree({ central: { id: entry("Save", "Simpan") } });

    expect(discoverFragments(options.modulesDir, options.repoRoot)).toEqual([]);

    const compiled = compileLocale("id", options);
    expect(compiled.declaredKeys).toEqual(["Save"]);
    expect(compiled.translatedCount).toBe(1);
  });

  test("a fragment's entries are merged with the central file's, output sorted", () => {
    const { options } = tree({
      central: { id: entry("Save", "Simpan") },
      modules: {
        alpha: { files: { "id.po": entry("Alpha thing", "Hal alfa") } }
      }
    });

    const merged = compileLocale("id", options);
    expect([...merged.declaredKeys].sort()).toEqual(["Alpha thing", "Save"]);
    expect(merged.translatedCount).toBe(2);
    expect(merged.source).toContain('"Alpha thing": ["Hal alfa"]');
    expect(merged.source).toContain('"Save": ["Simpan"]');

    // Same entries, all central: byte-identical generated module. This is why
    // moving an entry to its owning module is a no-op for the bundle.
    const central = tree({
      central: {
        id: entry("Save", "Simpan") + entry("Alpha thing", "Hal alfa")
      }
    });
    expect(compileLocale("id", central.options).source).toBe(merged.source);
  });

  test("the same msgid in the central file and a fragment is refused, naming both files", () => {
    const { options } = tree({
      central: { id: entry("Save", "Simpan") },
      modules: { alpha: { files: { "id.po": entry("Save", "Simpan lagi") } } }
    });

    expect(() => compileLocale("id", options)).toThrow(CatalogCompileError);
    expect(() => compileLocale("id", options)).toThrow(
      /src\/modules\/alpha\/locales\/id\.po line \d+: duplicate entry for msgid "Save".*locales\/id\.po line \d+/
    );
  });

  test("the same msgid in two modules is refused", () => {
    const { options } = tree({
      modules: {
        alpha: { files: { "en.po": entry("Shared") } },
        beta: { files: { "en.po": entry("Shared") } }
      }
    });

    expect(() => compileLocale("en", options)).toThrow(
      /beta\/locales\/en\.po line \d+: duplicate entry for msgid "Shared"/
    );
  });

  test("a fragment under a directory that is not a module is refused", () => {
    const { options } = tree({
      modules: {
        ghost: { moduleTs: false, files: { "en.po": entry("Boo") } }
      }
    });

    expect(() => compileLocale("en", options)).toThrow(
      /src\/modules\/ghost has no module\.ts/
    );
  });

  test("a fragment for a locale nobody compiles is refused", () => {
    const { options } = tree({
      modules: { alpha: { files: { "fr.po": entry("Bonjour") } } }
    });

    expect(() =>
      discoverFragments(options.modulesDir, options.repoRoot)
    ).toThrow(
      /alpha\/locales\/fr\.po is not a catalogue fragment of a supported locale/
    );
  });

  test("a stray non-.po file in a fragment directory is refused", () => {
    const { options } = tree({
      modules: { alpha: { files: { "notes.txt": "x" } } }
    });

    expect(() => loadLocaleSources("en", options)).toThrow(
      /notes\.txt is not a catalogue fragment/
    );
  });

  test("a fragment whose header names another language is refused; a header-less one is accepted", () => {
    const wrong = tree({
      modules: {
        alpha: { files: { "id.po": HEADER.en + entry("A") } }
      }
    });
    expect(() => compileLocale("id", wrong.options)).toThrow(
      /declares "Language: en" but must declare "id"/
    );

    const bare = tree({
      modules: { alpha: { files: { "id.po": entry("A", "Aa") } } }
    });
    expect(compileLocale("id", bare.options).declaredKeys).toEqual(["A"]);
  });

  test("a fragment's untranslated entry counts against the id ledger like a central one", () => {
    const { options } = tree({
      modules: { alpha: { files: { "id.po": entry("Pending") } } }
    });

    const compiled = compileLocale("id", options);
    expect(compiled.untranslatedCount).toBe(1);
    expect(compiled.source).not.toContain("Pending");
  });

  test("a fragment's plural entry is held to the locale's form count", () => {
    const { options } = tree({
      modules: {
        alpha: {
          files: {
            "id.po": `msgid "one"\nmsgid_plural "many"\nmsgstr[0] "satu"\nmsgstr[1] "banyak"\n\n`
          }
        }
      }
    });

    expect(() => compileLocale("id", options)).toThrow(
      /alpha\/locales\/id\.po line \d+: plural entry "one" has 2 form\(s\), expected 1/
    );
  });

  test("placeholder parity covers fragment entries", () => {
    const { options } = tree({
      modules: {
        alpha: { files: { "id.po": entry("Hi {name}", "Halo") } }
      }
    });

    const sources = loadLocaleSources("id", options);
    const fragment = sources.find((source) => source.fragment)!;
    const mismatches = fragment.parsed.entries.flatMap((e) =>
      placeholderMismatches(e)
    );
    expect(mismatches).toHaveLength(1);
  });

  test("the real tree: every in-repo fragment (if any) merges without error", () => {
    expect(() => compileLocale("en")).not.toThrow();
    expect(() => compileLocale("id")).not.toThrow();
  });
});
