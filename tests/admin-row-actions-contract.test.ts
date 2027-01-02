/**
 * Contract for Issue #1728: table rows carry one primary action and a "more"
 * menu, destructive items last, instead of several equal buttons.
 *
 * Source-text assertions plus the pure key model of the menu: no database, no
 * rendering, no DOM.
 */
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import {
  rowMenuKeyTarget,
  rowMenuSpaceActivatesLink,
  rowMenuTriggerOffscreen
} from "../src/lib/ui/row-actions-client";
import { lockElement } from "../src/lib/ui/admin-form-client";
import { rowTooltipPosition } from "../src/lib/ui/row-icon-actions-client";
import { ROW_ICON_PATHS } from "../src/lib/ui/row-icon-paths";

const SCREENS = [
  "src/pages/admin/invitations.astro",
  "src/pages/admin/registrations.astro",
  "src/pages/admin/users.astro",
  // Issue #1796: the sweep.
  "src/pages/admin/offices.astro",
  "src/pages/admin/omes/jobs.astro",
  "src/pages/admin/seo.astro",
  "src/pages/admin/user-groups.astro",
  "src/pages/admin/business-scope.astro",
  "src/pages/admin/channel-accounts/[id].astro",
  // Issue #1796: the second sweep (plain rows only).
  "src/pages/admin/abac-policies.astro",
  "src/pages/admin/booking/resources.astro",
  "src/pages/admin/booking/offerings.astro",
  "src/pages/admin/website-engagement/sources.astro"
];

// ADR-0211: content lists whose rows are icons with a tooltip. Rule 8's menu
// no longer applies to them; destructive-last and the confirmation still do.
// The value is the destructive actions each row block of that screen draws:
// Delete and Purge, or only Delete where nothing can be purged (slice S4).
const ICON_SCREENS: Record<string, number> = {
  "src/pages/admin/blog.astro": 2,
  "src/pages/admin/blog-institutions.astro": 2,
  "src/pages/admin/blog-pages.astro": 2,
  "src/pages/admin/blog-ads.astro": 1,
  "src/pages/admin/blog-homepage.astro": 1,
  "src/pages/admin/blog-presentation.astro": 1,
  "src/pages/admin/blog-taxonomy.astro": 1,
  "src/pages/admin/media.astro": 2
};

// Issue #1796: System screens deliberately NOT converted, and why. The sweep is
// complete when every System table is either in SCREENS or here.
const EXCLUDED: Record<string, string> = {
  "modules.astro": "per-row reason panel (data-reason-*)",
  "tenant/domains.astro": "per-row reason panel (data-reason-*)",
  "newsletter.astro": "per-row reason panel (data-reason-*)",
  "inventory.astro": "per-row reason panel (data-reason-*)",
  "procurement.astro": "per-row reason panel (data-reason-*)",
  "comments.astro": "per-row reason panel (data-reason-*)",
  "approvals.astro": "per-row hidden edit form / details",
  "sync.astro": "per-row hidden edit form / details",
  "reporting.astro": "per-row hidden edit form / details",
  "form-drafts.astro": "per-row details panel",
  "booking/schedules.astro": "cell carries a date input beside the button",
  "booking/blocks.astro": "single action per row",
  "push-notifications.astro": "single action per row (Cancel)",
  "theming.astro": "single action per row (Roll back)",
  "sidebar-menu.astro": "rows are ordering inputs, no per-row buttons"
};

describe("Issue #1728: row-actions keyboard model", () => {
  test("ArrowDown / ArrowUp move and wrap, Home / End jump", () => {
    expect(rowMenuKeyTarget("ArrowDown", -1, 3)).toBe(0);
    expect(rowMenuKeyTarget("ArrowDown", 0, 3)).toBe(1);
    expect(rowMenuKeyTarget("ArrowDown", 2, 3)).toBe(0);
    expect(rowMenuKeyTarget("ArrowUp", -1, 3)).toBe(2);
    expect(rowMenuKeyTarget("ArrowUp", 0, 3)).toBe(2);
    expect(rowMenuKeyTarget("ArrowUp", 2, 3)).toBe(1);
    expect(rowMenuKeyTarget("Home", 2, 3)).toBe(0);
    expect(rowMenuKeyTarget("End", 0, 3)).toBe(2);
  });

  test("Escape and Tab close; other keys are left alone", () => {
    expect(rowMenuKeyTarget("Escape", 1, 3)).toBe("close");
    expect(rowMenuKeyTarget("Tab", 1, 3)).toBe("close");
    expect(rowMenuKeyTarget("a", 1, 3)).toBeNull();
    expect(rowMenuKeyTarget("Enter", 1, 3)).toBeNull();
    expect(rowMenuKeyTarget("ArrowDown", -1, 0)).toBeNull();
    expect(rowMenuKeyTarget("Escape", -1, 0)).toBe("close");
  });
});

describe("Issue #1900: a scroll keeps the menu, only an offscreen trigger closes it", () => {
  test("closes only when the trigger is fully out of the viewport", () => {
    expect(rowMenuTriggerOffscreen({ top: 100, bottom: 130 }, 800)).toBe(false);
    expect(rowMenuTriggerOffscreen({ top: -10, bottom: 20 }, 800)).toBe(false);
    expect(rowMenuTriggerOffscreen({ top: -40, bottom: 0 }, 800)).toBe(true);
    expect(rowMenuTriggerOffscreen({ top: 800, bottom: 830 }, 800)).toBe(true);
  });

  test("the client no longer closes the menu on every scroll", async () => {
    const client = await readFile("src/lib/ui/row-actions-client.ts", "utf8");
    expect(client).not.toContain('addEventListener("scroll", dismiss');
    expect(client).toContain('addEventListener("scroll", follow, true)');
  });
});

describe("Issue #1796: Space activates a link menu item", () => {
  test("only Space on an <a>; buttons keep native behaviour", () => {
    expect(rowMenuSpaceActivatesLink(" ", "A")).toBe(true);
    expect(rowMenuSpaceActivatesLink(" ", "a")).toBe(true);
    expect(rowMenuSpaceActivatesLink(" ", "BUTTON")).toBe(false);
    expect(rowMenuSpaceActivatesLink("Enter", "A")).toBe(false);
  });
});

describe("Issue #1728: the RowActions component and its client", () => {
  test("the trigger is a menu button and the list is a menu", async () => {
    const card = await readFile("src/components/RowActions.astro", "utf8");
    expect(card).toContain('aria-haspopup="menu"');
    expect(card).toContain('aria-expanded="false"');
    expect(card).toContain("aria-controls={menuId}");
    expect(card).toContain('role="menu"');
    expect(card).toContain("data-row-menu-trigger");
    expect(card).toContain('<slot name="primary" />');
  });

  test("the client implements Enter/Space (click), Esc and the arrow keys", async () => {
    const client = await readFile("src/lib/ui/row-actions-client.ts", "utf8");
    expect(client).toContain("export function initRowActions");
    expect(client).toContain('"Escape"');
    expect(client).toContain('"ArrowDown"');
    expect(client).toContain('"ArrowUp"');
    expect(client).toContain("event.detail === 0");
  });

  test("the cell never wraps and the destructive item has a danger tone", async () => {
    const css = await readFile("src/styles/admin.css", "utf8");
    expect(css).toMatch(/\.admin-row-actions \{[^}]*white-space: nowrap;/);
    expect(css).toMatch(
      /\.admin-row-menu-item--danger \{[^}]*color: var\(--color-danger\);/
    );
  });
});

describe("Issue #1796: the excluded screens are recorded and do not use it", () => {
  for (const [file, reason] of Object.entries(EXCLUDED)) {
    test(`${file} stays as is: ${reason}`, async () => {
      const source = await readFile(`src/pages/admin/${file}`, "utf8");
      expect(source).not.toContain("<RowActions");
    });
  }
});

describe("Issue #1728: the System screens use it", () => {
  for (const file of SCREENS) {
    test(`${file} uses RowActions, inits it, and lists destructive items last`, async () => {
      const source = await readFile(file, "utf8");
      expect(source).toMatch(
        /import RowActions from "(\.\.\/)+components\/RowActions\.astro"/
      );
      expect(source).toContain("<RowActions");
      expect(source).toMatch(
        /import \{ initRowActions \} from "(\.\.\/)+lib\/ui\/row-actions-client"/
      );
      expect(source).toContain("initRowActions();");

      // Inside each <RowActions>, no menu item follows a danger item.
      for (const block of source.split("<RowActions").slice(1)) {
        const body = block.slice(0, block.indexOf("</RowActions>"));
        const items = [
          ...body.matchAll(/role="menuitem"[\s\S]*?class="([^"]*)"/g)
        ].map((m) => m[1] ?? "");
        const lastSafe = items.findLastIndex(
          (cls) => !cls.includes("admin-row-menu-item--danger")
        );
        const firstDanger = items.findIndex((cls) =>
          cls.includes("admin-row-menu-item--danger")
        );
        if (firstDanger !== -1) expect(firstDanger).toBeGreaterThan(lastSafe);
      }
    });

    test(`${file} gates every danger item (data-confirm, or the screen's own confirmation)`, async () => {
      const source = await readFile(file, "utf8");
      const ownGate =
        source.includes("confirmAction(") || source.includes("window.prompt(");
      for (const tag of source.matchAll(
        /<button[^>]*admin-row-menu-item--danger[^>]*>/g
      )) {
        expect(tag[0].includes("data-confirm") || ownGate).toBe(true);
      }
    });
  }
});

describe("ADR-0211: content lists draw every row action as a glyph", () => {
  for (const [file, destructive] of Object.entries(ICON_SCREENS)) {
    test(`${file}: every action has a known glyph, danger goes last and is gated`, async () => {
      const source = await readFile(file, "utf8");
      expect(source).not.toContain("<RowActions");
      expect(source).toContain("initRowActions();");

      const blocks = source.split("<RowIconActions>").slice(1);
      expect(blocks.length).toBeGreaterThan(0);

      for (const block of blocks) {
        const body = block
          .slice(0, block.indexOf("</RowIconActions>"))
          .replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
        // All or nothing: no hand-written control beside the annotated ones.
        expect(body).not.toMatch(/<(button|a|input|select)\b/);

        // Any white space after the tag name, so the layout does not matter.
        const actions = body.split(/<RowIconAction(?=\s)/).slice(1);
        const glyphs = actions.map((action) => {
          const name = action.match(/\sicon="([a-z]+)"/)?.[1] ?? "";
          expect(Object.keys(ROW_ICON_PATHS)).toContain(name);
          expect(action).toContain("label={t(");
          return name;
        });
        // One action, one glyph.
        expect(new Set(glyphs).size).toBe(glyphs.length);

        const danger = actions.map((a) => /\sdanger(?=[\s/])/.test(a));
        expect(danger).toEqual([...danger].sort());
        expect(danger.filter(Boolean)).toHaveLength(destructive);

        // Each destructive action is gated by its OWN confirmation.
        for (const [i, action] of actions.entries()) {
          if (!danger[i] || action.includes("data-reason-action")) continue;
          const hook = action.match(/class="([a-z-]+)"/)?.[1];
          // Wired through `wireLifecycle` with a question, or through its
          // own `onAction` handler that asks before it acts.
          const wiring = (marker: string) =>
            source
              .split(marker)
              .slice(1)
              .find((call) => call.trimStart().startsWith(`".${hook}"`));
          const lifecycle = wiring("wireLifecycle(");
          if (lifecycle) expect(lifecycle).toContain("confirm:");
          else {
            // The handler stops when the answer is no.
            expect(wiring("onAction(")).toContain("if (!(await confirmAction(");
          }
        }
      }
    });
  }

  test("glyphs differ from one another", () => {
    const paths = Object.values(ROW_ICON_PATHS);
    expect(new Set(paths).size).toBe(paths.length);
  });

  test("an action renders its words, a hidden glyph and no title or aria-label", async () => {
    const source = await readFile("src/components/RowIconAction.astro", "utf8");
    const markup = source.slice(source.indexOf("---", 3) + 3);
    expect(markup).toContain("data-icon={icon}");
    expect(markup).toContain("<span data-row-label>{label}</span>");
    expect(markup).toContain('aria-hidden="true"');
    expect(markup).not.toMatch(/\stitle=|aria-label|\sstyle=/);
  });

  test("the tooltip stays inside the viewport and flips below at the top", () => {
    const tip = { width: 80, height: 24 };
    const viewport = { width: 360, height: 640 };
    const at = (left: number, top: number) =>
      rowTooltipPosition(
        { left, top, bottom: top + 36, width: 36 },
        tip,
        viewport
      );

    expect(at(100, 200)).toEqual({ left: 78, top: 170 });
    expect(at(0, 200).left).toBe(4);
    expect(at(324, 200).left).toBe(276);
    expect(at(100, 10).top).toBe(52);
  });

  test("a busy label goes into the words, so the glyph survives", () => {
    const words = { textContent: "Publish" };
    const button = {
      disabled: false,
      textContent: "glyph and words",
      ownerDocument: { activeElement: null, body: null },
      querySelector: () => words
    } as unknown as HTMLButtonElement;

    const unlock = lockElement(button, "Publishing…");
    expect(words.textContent).toBe("Publishing…");
    expect(button.textContent).toBe("glyph and words");

    unlock();
    expect(words.textContent).toBe("Publish");
    expect(button.disabled).toBe(false);
  });
});
