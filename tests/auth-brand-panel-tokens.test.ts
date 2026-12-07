/**
 * The auth brand panel reads brand tokens, not literal colours (Issue #1784).
 *
 * A deployment that overrides its brand tokens must see its own colours on the
 * sign-in, recovery, register and invitation pages. A literal hex inside the
 * `.auth-brand-panel` / `.auth-brand-panel-tile` declarations silently pins
 * the platform blue again, and no render check notices. This is a source
 * contract: it goes red when a literal colour returns to those two blocks.
 * The white text and its translucent overlays are not brand colours and stay.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const css = readFileSync("src/styles/auth.css", "utf8");

function block(selector: string): string {
  const start = css.indexOf(`\n${selector} {`);

  expect(start).toBeGreaterThan(-1);

  return css.slice(start, css.indexOf("}", start));
}

const PANEL = block(".auth-brand-panel");
const TILE = block(".auth-brand-panel-tile");

describe("auth brand panel colours", () => {
  test("the panel gradient is built from the brand tokens", () => {
    expect(PANEL).toContain(
      `linear-gradient(
    160deg,
    var(--color-sidebar-bg) 0%,
    var(--color-sidebar-surface) 55%,
    var(--color-primary-strong) 140%
  )`
    );
  });

  test("the tile fill is the brand token", () => {
    expect(TILE).toContain("background: var(--color-primary-strong);");
  });

  test("no literal hex colour in either block", () => {
    expect(PANEL.replace(/color: #ffffff;/, "")).not.toMatch(
      /#[0-9a-f]{3,8}\b/i
    );
    expect(TILE).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });
});
