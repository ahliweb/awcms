/**
 * Every `pattern` a template puts on a form field compiles as a browser
 * compiles it (Issue #2327).
 *
 * A browser reads `pattern` as `new RegExp("^(?:" + pattern + ")$", "v")`.
 * The `v` flag is stricter than a plain `RegExp`: inside a character class a
 * literal hyphen must be written `\-`. A pattern that does not compile is
 * ignored as a whole, with nothing but a console message, so the field accepts
 * anything until the server refuses it.
 */
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import { NEW_ACCOUNT_ADDRESS_PATTERN } from "../src/modules/identity-access/domain/new-account-address";

/** The templates that hand `pattern` a constant instead of a literal. */
const CONSTANTS: Record<string, string> = { NEW_ACCOUNT_ADDRESS_PATTERN };

/** `pattern="…"`, `pattern={NAME}` and `setAttribute("pattern", "…")`. */
const PATTERN_USE =
  /(?<![\w.-])pattern=(?:"([^"]*)"|\{([^}]*)\})|setAttribute\(\s*"pattern",\s*"([^"]*)"\s*\)/g;

type Found = { at: string; pattern: string | undefined; source: string };

async function templatePatterns(): Promise<Found[]> {
  const found: Found[] = [];

  for await (const path of new Bun.Glob("src/**/*.astro").scan(".")) {
    const source = await readFile(path, "utf8");

    for (const match of source.matchAll(PATTERN_USE)) {
      const line = source.slice(0, match.index).split("\n").length;
      const literal = match[1] ?? match[3];

      found.push({
        at: `${path}:${line}`,
        pattern: literal ?? CONSTANTS[match[2]!],
        source: match[0]
      });
    }
  }

  return found;
}

/** What the browser compiles for one `pattern`. */
function asBrowser(pattern: string): RegExp {
  return new RegExp(`^(?:${pattern})$`, "v");
}

describe("template pattern attributes (Issue #2327)", () => {
  test("each one is a literal or a known constant", async () => {
    const found = await templatePatterns();

    // The scan reading nothing would pass every other test here.
    expect(found.length).toBeGreaterThan(15);
    expect(found.filter((entry) => entry.pattern === undefined)).toEqual([]);
  });

  test("each one compiles with the v flag", async () => {
    const ignored: string[] = [];

    for (const entry of await templatePatterns()) {
      try {
        asBrowser(entry.pattern ?? "");
      } catch {
        ignored.push(`${entry.at} ${entry.source}`);
      }
    }

    expect(ignored, "a browser ignores these patterns").toEqual([]);
  });

  test.each([
    [
      "src/pages/admin/blog-homepage.astro",
      "section-key",
      ["news", "top-stories_2"],
      ["-news", "Top", "a b"]
    ],
    [
      "src/pages/admin/omes/progres-hermes.astro",
      "repo-progress-owner",
      ["ahliweb", "my.org-1"],
      ["a/b", "a b"]
    ],
    [
      "src/pages/admin/omes/progres-hermes.astro",
      "repo-progress-name",
      ["awcms", "a_b.c-d"],
      ["a/b", "a b"]
    ]
  ])("%s #%s accepts and refuses", async (path, id, accepted, refused) => {
    const source = await readFile(path, "utf8");
    const field = source.match(
      new RegExp(`id="${id}"[^>]*?pattern="([^"]*)"`)
    )?.[1];

    expect(field, `#${id} has a pattern`).toBeDefined();

    const rule = asBrowser(field!);

    for (const value of accepted) expect(rule.test(value), value).toBe(true);
    for (const value of refused) expect(rule.test(value), value).toBe(false);
  });

  test("the repository form is checked by the browser", async () => {
    const source = await readFile(
      "src/pages/admin/omes/progres-hermes.astro",
      "utf8"
    );
    const form = source.match(/<form[^>]*id="repo-progress-config-form"[^>]*>/);

    expect(form?.[0]).toBeDefined();
    expect(form![0]).not.toContain("novalidate");
  });
});
