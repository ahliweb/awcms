/**
 * Text that reached the screen in one language by a route the template gate
 * does not read (Issues #2237 and #2247).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { getTranslatorFor } from "../src/lib/i18n";
import {
  extractTemplateText,
  isTranslatableText
} from "../scripts/lib/astro-template-text";

const read = (path: string): string => readFileSync(path, "utf8");
const screen = (name: string): string => read(`src/pages/admin/${name}.astro`);

const screens = [...new Bun.Glob("src/pages/admin/**/*.astro").scanSync(".")];

describe("one term for one thing (Issue #2237)", () => {
  const { t, tx } = getTranslatorFor("id");

  test("the omnichannel inbox says Label; blog and procurement keep Tag", () => {
    expect(tx("omnichannel", "Tags")).toBe("Label");
    expect(t("Tags")).toBe("Tag");

    for (const name of [
      "omnichannel-inbox",
      "omnichannel-inbox/[id]",
      "omnichannel-inbox/settings"
    ]) {
      expect(screen(name), name).not.toContain('t("Tags")');
      expect(screen(name), name).toContain('tx("omnichannel", "Tags")');
    }
  });

  test("a chosen person is Orang, a kind of profile stays Perorangan", () => {
    expect(tx("assignee", "Person")).toBe("Orang");
    expect(t("Person")).toBe("Perorangan");

    for (const name of [
      "omnichannel-inbox/[id]",
      "crm-leads/[id]",
      "crm-follow-up/rules",
      "channel-accounts/[id]"
    ]) {
      expect(screen(name), name).not.toContain('t("Person")');
    }
  });

  test("the Indonesian catalogue says lembaga, never institusi", () => {
    const lines = read("locales/id.po").split("\n");

    expect(lines.filter((line) => /institusi/i.test(line))).toEqual([]);
  });
});

/**
 * Option lists that show a stored value as it is, on purpose: a technical key
 * or a number, the same in every language.
 */
const TECHNICAL_OPTIONS: Record<string, readonly string[]> = {
  // Lifecycle descriptor keys.
  "src/pages/admin/data-lifecycle.astro": ["key"],
  // Reporting projection keys.
  "src/pages/admin/reporting.astro": ["key"],
  // E-mail template keys, as the API names them.
  "src/pages/admin/email-templates.astro": ["category"],
  // A column count.
  "src/pages/admin/blog-presentation.astro": ["value:number"],
  // HTTP status codes.
  "src/pages/admin/seo.astro": ["value:number"]
};

describe("option lists and names are translated (Issue #2247)", () => {
  test("no option shows a stored value unless it is a technical key", () => {
    const bare =
      /<option\b(?:[^<>]|=>|\{[^{}]*\})*?>\s*\{(value|mode|contentClass|type|status|option|style|category|key|placement)\}\s*<\/option>/g;
    const found: string[] = [];

    for (const path of screens) {
      for (const match of read(path).matchAll(bare)) {
        const name = match[1]!;
        const kind = match[0].includes("value={String(")
          ? `${name}:number`
          : name;

        if (!TECHNICAL_OPTIONS[path]?.includes(kind)) {
          found.push(`${path} {${name}}`);
        }
      }
    }

    expect(found).toEqual([]);
  });

  // The same field as an option list on that screen, shown in a table or link.
  test.each([
    ["omes/deployments", "{deployment.reconciliationStatus}"],
    ["blog-homepage", "{section.sectionType}"],
    ["blog-homepage", "set:text={editing.sectionType}"],
    ["blog-ads", "{placement.rotationMode}"],
    ["blog-ads", "set:text={placement.targetType}"],
    ["blog-ads", "set:text={placement.contentClass}"],
    ["blog-pages", "{entry.pageType}"],
    ["blog-presentation", "{entry.position}"],
    ["tenant/domains", "{domain.domainType}"],
    ["tenant/domains", "{domain.routeMode}"],
    ["seo", "{redirectSettings.urlChangeAutoPolicy}"],
    ["business-scope", "{option}"]
  ])("%s does not show the stored value %s", (name, raw) => {
    const shown = screen(name)
      .split("\n")
      .filter((line) =>
        raw.startsWith("set:text")
          ? line.includes(raw)
          : line.trim() === raw || line.includes(`>${raw}</`)
      );

    expect(shown).toEqual([]);
  });

  test.each([
    ["security", /(?:label|hint): "|\? "Available|: "Off|`(?:Ina|A)ctive \(/],
    ["blog-presentation", /templates: "Templates"/],
    ["analytics", /Label: "(?:Human|Bot)"/],
    ["form-drafts", /return "empty payload"|field\(s\)`/],
    ["machine-credentials", /\? "Read-only"|`Write: /],
    ["business-scope", /return "tenant-wide"/]
  ])("%s keeps no name in English only", (name, raw) => {
    expect(screen(name)).not.toMatch(raw);
  });

  test("the sidebar menu screen translates menu and section names", () => {
    const source = screen("sidebar-menu");
    const plain = source.match(
      /(?<!t\(|tx\("menu-section", )resolveSidebarLabel\(\w/g
    );

    expect(plain).toBeNull();
    expect(source).toContain('tx("menu-section", ');
  });

  test("every reason panel is given a translated busy label", () => {
    const panel = read("src/components/ReasonPanel.astro");

    expect(panel).not.toContain('= "Please wait');
    expect(panel).not.toContain("defaultBusyLabel?:");

    let panels = 0;

    for (const path of screens) {
      for (const [element] of read(path).matchAll(
        /<ReasonPanel\b[\s\S]*?\/>/g
      )) {
        panels += 1;
        expect(element, path).toMatch(/defaultBusyLabel=\{t[xn]?\(/);
      }
    }

    expect(panels).toBeGreaterThanOrEqual(10);
  });

  test.each(["register", "accept-invitation"])(
    "/%s shows no untranslated template text",
    (page) => {
      const source = read(`src/pages/${page}.astro`);

      expect(extractTemplateText(source).filter(isTranslatableText)).toEqual(
        []
      );
      expect(source).toContain("resolveAuthPageLocale(");
      expect(source).toContain("<html lang={locale}>");
    }
  );
});
