/**
 * Sidebar tools (Issue #1780, amends ADR-0120) — the rules that carry the
 * amendment, as pure functions, plus the contracts that keep the script safe.
 *
 * The DOM wiring is covered by `tests/e2e/admin-sidebar-tools.e2e.ts` in CI;
 * what is pinned here is what an owner decision rests on: only CLOSED folds are
 * remembered, the fold holding the current page always opens, the stored value
 * can never grow without bound or crash a page, and nothing leaves the browser.
 */
import { describe, expect, test } from "bun:test";

import {
  foldStartsOpen,
  foldStateAfterBulk,
  MAX_REMEMBERED_FOLDS,
  menuItemMatches,
  normaliseMenuText,
  parseClosedFolds,
  recordFoldState,
  serialiseClosedFolds,
  SIDEBAR_FOLDS_STORAGE_KEY
} from "../src/lib/ui/admin-sidebar-tools";

describe("filter matching", () => {
  test("normalisation ignores case, accents and runs of space", () => {
    expect(normaliseMenuText("  Pengguna   &  AKSES ")).toBe(
      "pengguna & akses"
    );
    expect(normaliseMenuText("Café Ünïcode")).toBe("cafe unicode");
  });

  test("an empty query matches everything", () => {
    expect(menuItemMatches("", "Users")).toBe(true);
    expect(menuItemMatches("   ", "Users")).toBe(true);
  });

  test("every word must occur in the label or in a heading that holds the link", () => {
    expect(menuItemMatches("audit", "Audit trail")).toBe(true);
    expect(menuItemMatches("trail audit", "Audit trail")).toBe(true);
    expect(menuItemMatches("audit email", "Audit trail")).toBe(false);
    // A section heading finds every link under it.
    expect(menuItemMatches("logs", "Audit trail", ["Logs & audit"])).toBe(true);
    expect(menuItemMatches("logs", "Audit trail", ["Email"])).toBe(false);
  });

  test("a non-matching query matches nothing, so the empty message can show", () => {
    expect(menuItemMatches("zzzz", "Users", ["Users & access", "System"])).toBe(
      false
    );
  });
});

describe("remembered folds: storage shape", () => {
  test("the key is one versioned name", () => {
    expect(SIDEBAR_FOLDS_STORAGE_KEY).toBe("awcms:admin-sidebar:closed:v1");
  });

  test("nothing, junk and the wrong shape all read as 'nothing closed'", () => {
    for (const raw of [
      null,
      "",
      "not json",
      "{}",
      '"a"',
      "42",
      "null",
      "[1,2,{}]"
    ]) {
      expect([...parseClosedFolds(raw)], String(raw)).toEqual([]);
    }
  });

  test("only non-empty short strings survive", () => {
    const long = "k".repeat(301);
    const parsed = parseClosedFolds(
      JSON.stringify(["a", "", 7, null, long, "b", "a"])
    );

    expect([...parsed].sort()).toEqual(["a", "b"]);
  });

  test("a corrupted value cannot grow without bound", () => {
    const many = Array.from(
      { length: MAX_REMEMBERED_FOLDS + 50 },
      (_, i) => `k${i}`
    );

    expect(parseClosedFolds(JSON.stringify(many)).size).toBe(
      MAX_REMEMBERED_FOLDS
    );
    expect((JSON.parse(serialiseClosedFolds(many)) as string[]).length).toBe(
      MAX_REMEMBERED_FOLDS
    );
  });

  test("serialising is sorted, so an unchanged state writes the same text", () => {
    expect(serialiseClosedFolds(["b", "a"])).toBe(
      serialiseClosedFolds(new Set(["a", "b"]))
    );
    expect(serialiseClosedFolds(["b", "a"])).toBe('["a","b"]');
  });

  test("round trip", () => {
    const closed = new Set([
      "type:system",
      "section:admin.layout.section_system_email"
    ]);

    expect(parseClosedFolds(serialiseClosedFolds(closed))).toEqual(closed);
  });
});

describe("remembered folds: the rules ADR-0120's concern rests on", () => {
  const closed = new Set(["type:system", "section:email"]);

  test("a fold the person closed starts closed", () => {
    expect(foldStartsOpen(closed, "section:email", false)).toBe(false);
  });

  test("the fold holding the current page ALWAYS opens, even when stored closed", () => {
    expect(foldStartsOpen(closed, "type:system", true)).toBe(true);
    expect(foldStartsOpen(closed, "section:email", true)).toBe(true);
  });

  test("a fold that was never closed, or is new, or has no key, starts open", () => {
    expect(foldStartsOpen(closed, "type:content", false)).toBe(true);
    expect(foldStartsOpen(new Set(), "section:new", false)).toBe(true);
    expect(foldStartsOpen(closed, undefined, false)).toBe(true);
  });

  test("recording stores CLOSED folds only; opening forgets", () => {
    const afterClose = recordFoldState(new Set(), "section:data", false);

    expect([...afterClose]).toEqual(["section:data"]);
    expect([...recordFoldState(afterClose, "section:data", true)]).toEqual([]);
    // Opening a fold that was never closed stores nothing.
    expect([...recordFoldState(new Set(), "section:data", true)]).toEqual([]);
  });

  test("recording never mutates its input", () => {
    const input = new Set(["a"]);

    recordFoldState(input, "b", false);
    recordFoldState(input, "a", true);

    expect([...input]).toEqual(["a"]);
  });

  test("'Show all' opens everything; 'Collapse all' keeps the path to the current page open", () => {
    expect(foldStateAfterBulk(true, false)).toBe(true);
    expect(foldStateAfterBulk(true, true)).toBe(true);
    expect(foldStateAfterBulk(false, false)).toBe(false);
    expect(foldStateAfterBulk(false, true)).toBe(true);
  });
});

describe("the script stays inside the browser and fails safe", () => {
  test("it never talks to a server or reads anything personal", async () => {
    const source = await Bun.file("src/lib/ui/admin-sidebar-tools.ts").text();
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");

    expect(code).not.toMatch(/\bfetch\s*\(/);
    expect(code).not.toMatch(/XMLHttpRequest|sendBeacon|WebSocket/);
    expect(code).not.toMatch(/document\.cookie|sessionStorage|indexedDB/);
  });

  test("every localStorage access is inside a try/catch", async () => {
    const source = await Bun.file("src/lib/ui/admin-sidebar-tools.ts").text();
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    const accesses = [...code.matchAll(/localStorage/g)];

    expect(accesses).toHaveLength(2);

    for (const access of accesses) {
      const before = code.slice(0, access.index);
      const lastTry = before.lastIndexOf("try {");
      const lastCatch = before.lastIndexOf("} catch");

      expect(lastTry, "a localStorage access outside try").toBeGreaterThan(
        lastCatch
      );
    }
  });
});

describe("the shell wiring", () => {
  test("the tools ship hidden, are labelled, and every fold carries a key", async () => {
    const layout = await Bun.file("src/layouts/AdminLayout.astro").text();
    const group = await Bun.file(
      "src/components/admin/AdminSidebarGroup.astro"
    ).text();

    expect(layout).toMatch(/data-sidebar-tools\s+hidden/);
    expect(layout).toContain("data-sidebar-nav");
    expect(layout).toContain('for="admin-sidebar-filter"');
    expect(layout).toContain('id="admin-sidebar-filter"');
    expect(layout).toMatch(/role="status"[^>]*aria-live="polite"/);
    expect(layout).toContain("data-sidebar-key={`type:${section.typeKey}`}");
    expect(group).toContain("data-sidebar-key");
    // The script is loaded through the layout's existing bundled <script>.
    expect(layout).toContain(
      'import { initAdminSidebarTools } from "../lib/ui/admin-sidebar-tools"'
    );
    expect(layout).toContain("initAdminSidebarTools();");
  });
});
