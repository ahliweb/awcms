#!/usr/bin/env bun
/**
 * `bun run design:token-contrast:check` — ADR-0120.
 *
 * Reads the colour tokens out of `src/styles/tokens.css` and asserts that every
 * foreground/background pair the design system actually PUTS ON SCREEN clears
 * WCAG 2.1 AA, in BOTH themes.
 *
 * ## Why this gate exists
 *
 * `docs/awcms/14_ui_ux_design_system.md` §Aksesibilitas promises AA. Until now
 * nothing checked it, and the promise was kept by whoever remembered to measure.
 * Twice it was not:
 *
 *   1. Issue #434 found `--color-primary` + white text at 3.68:1 in the dark
 *      theme. The fix was the `-strong` token family, and the docblock in
 *      `tokens.css` explaining it is excellent — and it is prose. It could not
 *      stop the next one.
 *   2. PR #720 found the SAME defect again in `StatusBadge`'s `info` variant,
 *      3.68:1 light / 2.43:1 dark, sitting in a file whose own comment already
 *      described the rule it was breaking.
 *
 * The redesign then found it a third and fourth time, in the opposite direction
 * — dark text on a pale tint. Three of the five obvious `--color-X` on
 * `--color-X-soft` pairs measured 4.07–4.48:1, and `--color-text-faint` passed
 * on `--color-surface` while failing at 4.39:1 on `--color-surface-3`, which is
 * the `<thead>` background where that token is used most.
 *
 * Four occurrences of one defect class is the point at which a comment is the
 * wrong instrument. This is the right one.
 *
 * ## What it checks, and what it deliberately does not
 *
 * It checks PAIRS THAT ARE DECLARED BELOW — a registry, not a sweep. A sweep
 * over every token combination would report hundreds of pairs nobody renders
 * and train its readers to ignore it (the same reasoning
 * `i18n:screens:check` gives for not scanning attributes).
 *
 * The cost of a registry is stated rather than hidden: a NEW pairing introduced
 * in CSS without a line here is not measured. Two things push against that —
 * every entry names the rule that renders it, so an unregistered pairing is
 * visible in review as a rule with no entry; and the registry fails when a
 * token it names disappears, so it cannot quietly stop measuring after a rename.
 *
 * `--color-bg` counts as a surface: the page head, the breadcrumb and a row of
 * buttons outside a card stand straight on it. This docblock used to say that
 * nothing does, and a red button shipped there at 4.4999:1 (Issue #2246).
 *
 * Pure arithmetic on one file. No database, no network, no build output.
 */
import { readFile } from "node:fs/promises";

import { safeErrorDetail } from "../src/lib/logging/error-sanitizer";
import {
  BRAND_OVERRIDE_FILE,
  BrandOverrideError,
  parseBrandOverride,
  resolveEffectiveThemes,
  type BrandOverride
} from "../src/lib/ui/brand-token-override";

const TOKENS_FILE = "src/styles/tokens.css";

/** WCAG 2.1 AA for normal-size text (1.4.3). */
const AA_NORMAL = 4.5;

/**
 * WCAG 2.1 AA for large text (>=18.66px bold or >=24px) and for UI component
 * boundaries (1.4.11 Non-text Contrast). Used only where the entry says so.
 */
const AA_LARGE = 3;

type Pair = {
  /** Custom property holding the text/foreground colour, without `--`. */
  readonly fg: string;
  /** Custom property holding the background it sits on, without `--`. */
  readonly bg: string;
  /** Minimum acceptable ratio. */
  readonly min: number;
  /** The rule that renders this pairing — so an unregistered one shows up. */
  readonly renderedBy: string;
};

/**
 * The registry.
 *
 * `renderedBy` is not documentation: it is the thing a reviewer compares the
 * stylesheet against. If a rule sets `color:` and `background:` from two tokens
 * and does not appear here, that is the finding.
 */
const PAIRS: readonly Pair[] = [
  // ---- Body text on the three surfaces -----------------------------------
  {
    fg: "color-text",
    bg: "color-surface",
    min: AA_NORMAL,
    renderedBy: "admin.css .admin-card, .data-table td"
  },
  {
    fg: "color-text",
    bg: "color-surface-2",
    min: AA_NORMAL,
    renderedBy: "admin.css .badge, .admin-note"
  },
  {
    fg: "color-text",
    bg: "color-surface-3",
    min: AA_NORMAL,
    renderedBy: "admin.css .admin-form input, .data-table tbody tr:hover"
  },
  {
    fg: "color-text-muted",
    bg: "color-surface",
    min: AA_NORMAL,
    renderedBy: "admin.css .admin-page-description, .admin-sidebar a"
  },
  {
    fg: "color-text-muted",
    bg: "color-surface-2",
    min: AA_NORMAL,
    renderedBy: "admin.css .badge, .admin-status-pill[data-tone='neutral']"
  },
  {
    fg: "color-text-muted",
    bg: "color-surface-3",
    min: AA_NORMAL,
    renderedBy:
      "admin.css .admin-table-foot, .admin-form-card-footer, .admin-form-card-aside"
  },
  // `--color-text-faint` on `--color-surface-3` is the pair that caught the
  // fourth occurrence: it passed on `--color-surface` and failed here, and
  // here is where table column headings live.
  {
    fg: "color-text-faint",
    bg: "color-surface",
    min: AA_NORMAL,
    renderedBy: "admin.css .admin-breadcrumb, .admin-sidebar-module-label"
  },
  {
    fg: "color-text-faint",
    bg: "color-surface-2",
    min: AA_NORMAL,
    renderedBy: "admin.css .admin-kbd inside a tinted control"
  },
  {
    fg: "color-text-faint",
    bg: "color-surface-3",
    min: AA_NORMAL,
    renderedBy: "admin.css .data-table th, .admin-table th, .admin-palette-open"
  },

  // ---- Text straight on the page ground, with no card under it -----------
  {
    fg: "color-text",
    bg: "color-bg",
    min: AA_NORMAL,
    renderedBy: "admin.css .admin-main h1"
  },
  {
    fg: "color-text-muted",
    bg: "color-bg",
    min: AA_NORMAL,
    renderedBy: "admin.css .admin-page-description"
  },
  {
    fg: "color-text-faint",
    bg: "color-bg",
    min: AA_NORMAL,
    renderedBy: "admin.css .admin-breadcrumb"
  },
  {
    fg: "color-primary",
    bg: "color-bg",
    min: AA_NORMAL,
    renderedBy: "tokens.css `a` in a page description"
  },
  {
    fg: "color-danger-on-soft",
    bg: "color-bg",
    min: AA_NORMAL,
    renderedBy: "admin-screens.css .btn-inline--danger outside a card"
  },

  // ---- Solid fills carrying `--color-primary-contrast` --------------------
  // The `-strong` family exists for exactly these. See tokens.css.
  {
    fg: "color-primary-contrast",
    bg: "color-primary-strong",
    min: AA_NORMAL,
    renderedBy:
      "admin.css .btn-primary, .admin-brand-mark, .admin-avatar; auth.css .auth-brand-panel (lightest gradient point), .auth-brand-panel-tile"
  },
  {
    fg: "color-primary-contrast",
    bg: "color-danger-strong",
    min: AA_NORMAL,
    renderedBy: "admin.css .btn-danger--solid, .admin-create-error"
  },
  {
    fg: "color-primary-contrast",
    bg: "color-success-strong",
    min: AA_NORMAL,
    renderedBy: "admin-screens.css solid success affordances"
  },
  {
    fg: "color-primary-contrast",
    bg: "color-info-strong",
    min: AA_NORMAL,
    renderedBy:
      "admin.css .admin-status-pill[data-tone='info'] (the PR #720 finding)"
  },

  // ---- Tinted status pairs: the `-on-soft` family -------------------------
  // Three of these five failed with the obvious `--color-X` foreground.
  {
    fg: "color-primary-on-soft",
    bg: "color-primary-soft",
    min: AA_NORMAL,
    renderedBy:
      "admin.css .admin-sidebar a[aria-current], .admin-chip--active; admin-screens.css .btn-inline:hover"
  },
  {
    fg: "color-primary-on-soft",
    bg: "color-surface-2",
    min: AA_NORMAL,
    renderedBy: "admin.css links in .admin-note, .admin-empty"
  },
  {
    fg: "color-success-on-soft",
    bg: "color-success-soft",
    min: AA_NORMAL,
    renderedBy: "admin.css .admin-status-pill[data-tone='success']"
  },
  {
    fg: "color-warning-on-soft",
    bg: "color-warning-soft",
    min: AA_NORMAL,
    renderedBy:
      "admin.css .admin-status-pill[data-tone='warning'], .admin-sync-pill"
  },
  {
    fg: "color-danger-on-soft",
    bg: "color-danger-soft",
    min: AA_NORMAL,
    renderedBy:
      "admin.css .admin-status-pill[data-tone='danger'], .admin-sidebar-count; .btn-danger:hover, .btn-inline--danger:hover"
  },
  {
    fg: "color-info-on-soft",
    bg: "color-info-soft",
    min: AA_NORMAL,
    renderedBy: "admin.css .admin-status-pill[data-tone='info']"
  },

  // ---- Status colours used as TEXT/BORDER on a plain surface --------------
  // This is the job the plain (non-`-strong`, non-`-on-soft`) tokens are tuned
  // for, and the `.btn-danger` outline is the case that proved the three roles
  // genuinely need three values.
  {
    fg: "color-primary",
    bg: "color-surface",
    min: AA_NORMAL,
    renderedBy: "tokens.css `a`, admin.css .link-button"
  },
  {
    fg: "color-danger",
    bg: "color-surface",
    min: AA_NORMAL,
    renderedBy:
      "admin.css .btn-danger (outlined), .admin-error, .form-error, .reason-panel-error, .admin-stat-card-delta[data-tone='negative'], admin/index.astro .dd-alert"
  },
  {
    fg: "color-success",
    bg: "color-surface",
    min: AA_NORMAL,
    renderedBy: "admin.css .admin-stat-card-delta[data-tone='positive']"
  },
  {
    fg: "color-danger-on-soft",
    bg: "color-surface",
    min: AA_NORMAL,
    renderedBy: "admin-screens.css .btn-inline--danger in a card or a table"
  },
  {
    fg: "color-danger-on-soft",
    bg: "color-surface-3",
    min: AA_NORMAL,
    renderedBy: "admin-screens.css .btn-inline--danger in a hovered table row"
  },

  // ---- Non-text contrast (1.4.11): control boundaries --------------------
  // A border that cannot be seen is a control that cannot be found. `3:1` is
  // the standard's own threshold for this, not a relaxation of the one above.
  //
  // Only `--color-border-strong` is asserted, and `--color-border` deliberately
  // is NOT: 1.4.11 governs boundaries that identify an operable component, not
  // decorative separators. See that token's docblock in tokens.css for why the
  // role was split rather than the value darkened. All three surfaces are
  // checked because a control border has a fill on one side and a card on the
  // other, and either can be the lighter one.
  {
    fg: "color-border-strong",
    bg: "color-surface",
    min: AA_LARGE,
    renderedBy: "admin.css input/select/textarea borders, .btn-secondary"
  },
  {
    fg: "color-border-strong",
    bg: "color-surface-2",
    min: AA_LARGE,
    renderedBy: "admin.css controls sitting on a tinted panel"
  },
  {
    fg: "color-border-strong",
    bg: "color-surface-3",
    min: AA_LARGE,
    renderedBy: "admin.css the recessed input fill inside its own border"
  },
  {
    fg: "color-focus",
    bg: "color-surface",
    min: AA_LARGE,
    renderedBy: "tokens.css :focus-visible outline"
  },
  {
    fg: "color-focus",
    bg: "color-bg",
    min: AA_LARGE,
    renderedBy: "tokens.css :focus-visible outline over the page ground"
  },

  // ---- Sidebar (always-dark, independent of `data-theme`) — awcms-one#170 --
  // Same three-role split as the theme-aware families above, on the sidebar's
  // own surfaces rather than `--color-surface*`.
  {
    fg: "color-sidebar-text",
    bg: "color-sidebar-bg",
    min: AA_NORMAL,
    // ahliweb/awcms#877 — `.admin-logout` joined this rendering group: it
    // used to be `--color-text-muted` (a theme-aware token, wrong family for
    // an always-dark surface), which axe caught at 3.07:1 in the light theme
    // (`--color-text-muted` there is tuned for a pale card, not this rail).
    renderedBy:
      "admin.css .admin-sidebar a, .admin-sidebar-count, .admin-logout"
  },
  {
    fg: "color-sidebar-text",
    bg: "color-sidebar-surface",
    min: AA_NORMAL,
    renderedBy: "admin.css .admin-sidebar-status"
  },
  {
    fg: "color-sidebar-text",
    bg: "color-sidebar-badge",
    min: AA_NORMAL,
    renderedBy: "admin.css .admin-sidebar-count"
  },
  {
    fg: "color-sidebar-text-strong",
    bg: "color-sidebar-bg",
    min: AA_NORMAL,
    renderedBy: "admin.css .admin-sidebar-brand-text, .admin-sidebar-tenant"
  },
  {
    fg: "color-sidebar-text-strong",
    bg: "color-sidebar-surface",
    min: AA_NORMAL,
    renderedBy: "admin.css .admin-sidebar-status-title"
  },
  {
    fg: "color-sidebar-text-strong",
    bg: "color-sidebar-active",
    min: AA_NORMAL,
    renderedBy: "admin.css .admin-sidebar a[aria-current='page']"
  },
  {
    fg: "color-sidebar-text-faint",
    bg: "color-sidebar-bg",
    min: AA_NORMAL,
    renderedBy:
      "admin.css .admin-sidebar-group-label, .admin-sidebar-module-label"
  },
  {
    fg: "color-sidebar-text-faint",
    bg: "color-sidebar-surface",
    min: AA_NORMAL,
    renderedBy: "admin.css .admin-sidebar-status-meta"
  }
];

/** sRGB channel -> linear, per WCAG 2.x relative luminance. */
function channelToLinear(value8Bit: number): number {
  const channel = value8Bit / 255;

  return channel <= 0.04045
    ? channel / 12.92
    : ((channel + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const body = hex.replace("#", "");
  const red = Number.parseInt(body.slice(0, 2), 16);
  const green = Number.parseInt(body.slice(2, 4), 16);
  const blue = Number.parseInt(body.slice(4, 6), 16);

  return (
    0.2126 * channelToLinear(red) +
    0.7152 * channelToLinear(green) +
    0.0722 * channelToLinear(blue)
  );
}

function contrastRatio(foreground: string, background: string): number {
  const a = relativeLuminance(foreground);
  const b = relativeLuminance(background);
  const lighter = Math.max(a, b);
  const darker = Math.min(a, b);

  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Six-digit hex only.
 *
 * Three-digit shorthand, `rgb()` and `color-mix()` are REJECTED rather than
 * parsed. A gate that silently skips a value it cannot read is the "green while
 * wrong" mode this repo keeps finding; refusing loudly means the next person to
 * introduce one has to teach this script about it, which is the correct order.
 */
const HEX = /^#[0-9a-fA-F]{6}$/;

type Theme = { readonly name: string; readonly tokens: Map<string, string> };

function resolve(
  theme: Theme,
  token: string,
  failures: string[]
): string | null {
  const value = theme.tokens.get(token);

  if (value === undefined) {
    failures.push(
      `[${theme.name}] token \`--${token}\` is referenced by this gate but not declared in ${TOKENS_FILE}.`
    );

    return null;
  }

  if (!HEX.test(value)) {
    failures.push(
      `[${theme.name}] token \`--${token}\` is \`${value}\`, which this gate cannot measure. Use a 6-digit hex, or teach this script the new notation — do not drop the assertion.`
    );

    return null;
  }

  return value;
}

async function main(): Promise<void> {
  const source = await readFile(TOKENS_FILE, "utf8");

  /*
   * Effective values: shipped tokens with the deployment brand override
   * (#1355) layered on as the cascade does it. No override file = exactly the
   * shipped values, so the report is unchanged. `--brand=<file>` points at
   * another file (used by the tests); an explicit path must exist.
   */
  const explicit = process.argv
    .find((arg) => arg.startsWith("--brand="))
    ?.slice("--brand=".length);
  const brandFile = explicit ?? BRAND_OVERRIDE_FILE;
  let override: BrandOverride | null = null;

  if (explicit !== undefined || (await Bun.file(brandFile).exists())) {
    try {
      override = parseBrandOverride(
        JSON.parse(await readFile(brandFile, "utf8")),
        source
      );
    } catch (error) {
      const detail =
        error instanceof BrandOverrideError
          ? error.message
          : `${brandFile}: ${safeErrorDetail(error)}`;

      console.error(`design:token-contrast:check FAILED — ${detail}`);
      process.exit(1);
    }
  }

  const { light, dark } = resolveEffectiveThemes(source, override);

  const themes: readonly Theme[] = [
    { name: "light", tokens: light },
    { name: "dark", tokens: dark }
  ];

  const failures: string[] = [];
  let measured = 0;

  for (const theme of themes) {
    for (const pair of PAIRS) {
      const foreground = resolve(theme, pair.fg, failures);
      const background = resolve(theme, pair.bg, failures);

      if (foreground === null || background === null) {
        continue;
      }

      const ratio = contrastRatio(foreground, background);
      measured += 1;

      if (ratio < pair.min) {
        failures.push(
          `[${theme.name}] --${pair.fg} (${foreground}) on --${pair.bg} (${background}) = ${(Math.floor(ratio * 100) / 100).toFixed(2)}:1, below the required ${pair.min}:1.\n` +
            `    rendered by: ${pair.renderedBy}\n` +
            `    fix the TOKEN, not this threshold — see the \`-strong\` and \`-on-soft\` docblocks in ${TOKENS_FILE} for why one hue needs more than one value.`
        );
      }
    }
  }

  if (failures.length > 0) {
    console.error(
      `design:token-contrast:check FAILED — ${failures.length} problem(s):\n`
    );

    for (const failure of failures) {
      console.error(`  - ${failure}`);
    }

    process.exit(1);
  }

  console.log(
    `design:token-contrast:check OK — ${measured} token pairs measured across ${themes.length} themes, all at or above WCAG 2.1 AA.`
  );
}

await main();
