🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](14_ui_ux_design_system.id.md)

# Part 14 — UI/UX Design System and Screen Specifications

> **Document status (2026-09-02):** **No ERP module code has been implemented yet** ([ADR-0001](../adr/0001-rebuild-on-awcms-foundation-erp-scope.md)) — the ledger/purchase-order/payroll screens below remain a target architecture. Everything that is not ERP-specific **is live in this repo and describes running code**: the design tokens, the admin shell and its header band, the five auth screens, the state pattern, theming, and i18n. Two sections are labelled where they diverge — there is still no `src/components/ui` component library (screens use shared CSS classes instead), and the client error-code map described under i18n does not exist. Sections that say "planned" mean it; sections that do not, do not.

## Purpose

This document defines the AWCMS **UI/UX design** requirements that will complement the operational SOP and the module blueprint when they are written. It covers design principles, design tokens, the component library, information architecture, screen specifications (wireframes), state patterns, accessibility, i18n, and theming — so that the ERP frontend can be implemented consistently from the first module onwards.

Related: `15_frontend_architecture_integration.md` (architecture & wiring), the operational SOP document (to follow). The enforcing skills: **`awcms-ui-screen`** (building a screen) and **`awcms-ux-review`** (auditing one), both in `.claude/skills/`.

## UI/UX design principles

1. **Offline-first is visible** — connection & sync status is always clear; actions still work while offline (e.g. warehouse stock entry with no LAN connection).
2. **Keyboard-first for high-volume entry operators** — every journal entry/warehouse cashier/stock count action can be done without a mouse.
3. **Role-aware** — navigation & actions follow permissions (not the primary control; the backend still validates RBAC/ABAC).
4. **Explicit state** — every screen has a loading, empty, error, and success state.
5. **Safe** — never shows sensitive data in full (salary, bank account, NPWP); follows the data masking rules.
6. **Accessible** — targets **WCAG 2.2 AA** (the admin's target since 2026-11-20, the same level as the public pages, ADR-0166), sufficient contrast, visible focus, keyboard navigation.
7. **Responsive** — admin/back-office desktop-first, field entry (warehouse/production) fullscreen-tablet, vendor/employee portal mobile-first.
8. **Consistent** — every screen uses the same tokens & components across all ERP modules (finance, inventory, procurement, manufacturing, HR/payroll).

## Design tokens

Tokens are implemented as CSS custom properties, scoped to `:root` and overridden via `:root[data-theme="dark"]`. The values below are **brand-neutral placeholders** that a tenant's brand may replace.

### Semantic colours

| Token                      | Light     | Dark      | Function                         |
| -------------------------- | --------- | --------- | -------------------------------- |
| `--color-bg`               | `#f5f7fa` | `#0d1117` | Application background           |
| `--color-surface`          | `#ffffff` | `#151b23` | Card/panel                       |
| `--color-surface-2`        | `#eef1f5` | `#1c232c` | Secondary panel, chips           |
| `--color-surface-3`        | `#f7f9fc` | `#11171e` | Recessed: `<thead>`, input fill  |
| `--color-border`           | `#dde3ea` | `#2a323c` | Decorative line/divider          |
| `--color-border-soft`      | `#e8edf3` | `#232a33` | Internal rule (table/panel rows) |
| `--color-border-strong`    | `#858b92` | `#656d77` | Control boundary (WCAG 1.4.11)   |
| `--color-text`             | `#141a21` | `#e6edf3` | Primary text                     |
| `--color-text-muted`       | `#5b6672` | `#9aa7b2` | Secondary text                   |
| `--color-text-faint`       | `#646f7a` | `#808a95` | Column labels, timestamps, hints |
| `--color-primary`          | `#2563eb` | `#3b82f6` | Primary action                   |
| `--color-primary-contrast` | `#ffffff` | `#ffffff` | Text on top of primary           |
| `--color-success`          | `#12873d` | `#3fbf6b` | Success/posted                   |
| `--color-warning`          | `#b45309` | `#e0a13a` | Warning/held/pending approval    |
| `--color-danger`           | `#dc2626` | `#f26a6a` | Error/insufficient balance       |
| `--color-info`             | `#0e7490` | `#3cb8cf` | Info/sync                        |
| `--color-focus`            | `#2563eb` | `#60a5fa` | Focus ring                       |
| `--color-primary-strong`   | `#2563eb` | `#3472d8` | Solid fill + white text          |
| `--color-success-strong`   | `#12873d` | `#178841` | Solid fill + white text          |
| `--color-danger-strong`    | `#dc2626` | `#d73d3d` | Solid fill + white text          |
| `--color-info-strong`      | `#0e7490` | `#0e7490` | Solid fill + white text          |
| `--color-primary-soft`     | `#e8effc` | `#16233b` | Tinted background for a state    |
| `--color-success-soft`     | `#e4f5ea` | `#12301d` | Tinted background for a state    |
| `--color-warning-soft`     | `#fdf1de` | `#2e2312` | Tinted background for a state    |
| `--color-danger-soft`      | `#fdeaea` | `#331818` | Tinted background for a state    |
| `--color-info-soft`        | `#e0f2f6` | `#0f2a30` | Tinted background for a state    |
| `--color-primary-on-soft`  | `#1d4ed8` | `#60a5fa` | Text on `--color-primary-soft`   |
| `--color-success-on-soft`  | `#0f7434` | `#3fbf6b` | Text on `--color-success-soft`   |
| `--color-warning-on-soft`  | `#9a4507` | `#e0a13a` | Text on `--color-warning-soft`   |
| `--color-danger-on-soft`   | `#c81e1e` | `#f26a6a` | Text on `--color-danger-soft`    |
| `--color-info-on-soft`     | `#0b6076` | `#3cb8cf` | Text on `--color-info-soft`      |

> **One hue, three roles ([ADR-0120](../adr/0120-the-admin-redesign-splits-one-hue-into-three-roles.md)).** A semantic colour carries up to three values, because the contrast arithmetic differs by what it sits on:
>
> | Family      | Job                                         | Used by                                |
> | ----------- | ------------------------------------------- | -------------------------------------- |
> | `--color-X` | text/icon/border on `--color-surface`       | links; the outlined `.btn-danger`      |
> | `-strong`   | solid fill under `--color-primary-contrast` | `.btn-primary`; the topbar avatar disc |
> | `-on-soft`  | text on `--color-X-soft`                    | status badges; the active sidebar link |
>
> Using the wrong one of the three is the single most-repeated defect in this repo's UI history — Issue #434, PR #720, and twice more during the ADR-0120 redesign. **It is no longer a matter of remembering.** `bun run design:token-contrast:check` (part of `bun run check`) measures a registry of 33 pairs across both themes and fails below WCAG 2.1 AA. Adding a pairing to CSS means adding a line to that registry.
>
> `--color-border` vs `--color-border-strong` is the same split applied to lines. WCAG 2.1 **1.4.11 Non-text Contrast** requires 3:1 for a boundary that identifies an operable component; `--color-border` measures 1.29:1 and deliberately stays that way, because 1.4.11 governs controls, not decorative separators. Inputs, selects, textareas and the search shell use `--color-border-strong`; card edges and table rules use `--color-border`.

### Sidebar tokens (always dark — awcms-one#170)

The admin sidebar rail is a FOURTH colour family, `--color-sidebar-*`, deliberately independent of `data-theme`: it renders one dark navigation surface whether the rest of the admin is in light or dark theme, so it does not flip between `:root` and `:root[data-theme="dark"]` the way every token above does (both blocks declare the same values — see `tokens.css`'s own comment on why that is stated rather than left to inherit).

| Token                         | Value     | Function                                                                |
| ----------------------------- | --------- | ----------------------------------------------------------------------- |
| `--color-sidebar-bg`          | `#101722` | Rail background                                                         |
| `--color-sidebar-surface`     | `#1a222e` | Raised block on the rail (the status card)                              |
| `--color-sidebar-border`      | `#1f2733` | Rail's own outer border/rule                                            |
| `--color-sidebar-card-border` | `#2a323c` | Border of a raised block on the rail                                    |
| `--color-sidebar-text`        | `#9aa7b2` | Nav item text on `--color-sidebar-bg`                                   |
| `--color-sidebar-text-strong` | `#f0f4f9` | Brand wordmark, active nav item text                                    |
| `--color-sidebar-text-faint`  | `#838d99` | Group labels — see below for why this is not the mockup's literal value |
| `--color-sidebar-active`      | `#1e2836` | Active nav item background                                              |
| `--color-sidebar-badge`       | `#2b3444` | Count badge background                                                  |

`--color-sidebar-text-faint` is **not** the redesign reference's literal `#6b7581`: measured against both surfaces the token actually sits behind, that value is 3.84:1 on `--color-sidebar-bg` and 3.42:1 on `--color-sidebar-surface`, below the 4.5:1 WCAG 2.1 AA bar this same page already promises — the uppercase group labels it colours carry information, not decoration. `#838d99` keeps the same blue-grey hue and clears both (5.34:1 / 4.75:1), the same correction this design system has already made for the theme-aware families above.

### Other scales

| Category    | Token                                  | Value                                            |
| ----------- | -------------------------------------- | ------------------------------------------------ |
| Font family | `--font-sans`                          | Public Sans (self-hosted), system-ui, sans-serif |
| Font mono   | `--font-mono`                          | JetBrains Mono (self-hosted), ui-monospace       |
| Font size   | `--fs-2xs..3xl`                        | 11 · 12 · 14 · 16 · 18 · 20 · 24 · 32 · 40 px    |
| Spacing     | `--sp-1..8`                            | 4 · 8 · 12 · 16 · 24 · 32 · 48 · 64 px           |
| Radius      | `--radius-sm/md/lg/full`               | 4 · 8 · 12 · 9999 px                             |
| Shadow      | `--shadow-sm/md/lg`                    | card/dialog elevation                            |
| Z-index     | `--z-nav/drawer/dropdown/dialog/toast` | 100 · 150 · 200 · 300 · 400                      |
| Breakpoint  | `sm/md/lg/xl`                          | 640 · 768 · 1024 · 1280 px                       |

> **The typeface is self-hosted, and that is a CSP requirement rather than a preference.** This repo's `default-src 'self'` policy names no `font-src` or `style-src`, so both fall through to it and `fonts.googleapis.com`/`fonts.gstatic.com` are blocked with no visible error on the page. Five latin/latin-ext `woff2` subsets live in `public/fonts/` (104,004 B), are `unicode-range`-gated, and are measured against their own `FONT_BUDGET_BYTES` in `scripts/client-asset-budget.ts`. A public content page loads none of them — `css/public-content.css` declares no `@font-face`. The system stack stays behind them and is what renders during `font-display: swap` and on a LAN/offline deployment whose font files fail.

### Theming

```mermaid
flowchart LR
  Sys[OS preference<br/>prefers-color-scheme] --> Resolve
  Pref[User choice<br/>light/dark/system] --> Resolve[Theme resolver]
  Resolve --> Attr[data-theme on html]
  Attr --> Tokens[Active CSS variables]
  Tokens --> UI[All components]
```

The planned rules: default `system`; the personal per-browser choice is stored in localStorage (it always wins when present) with a fallback to the tenant preference `awcms_tenants.default_theme` (changeable by an admin at `/admin/settings`) for browsers that have never chosen; `data-theme` is set on `<html>` before paint to prevent a flash.

### Motion & animation

The motion system lives in `src/styles/motion.css` (imported globally): the duration tokens `--motion-instant/fast/base/slow` (80/140/240/400ms) + the easings `--ease-standard/out/in/spring`, keyframes prefixed with `awcms-` (`awcms-fade-in`, `awcms-fade-in-up`, `awcms-scale-in`, `awcms-slide-in-left`, etc.), and their matching utility classes (`.fade-in-up`, `.scale-in`, `.hover-lift`, `.transition-base`, `.skeleton`). Animation = micro-interaction: subtle, fast, clarifying a state change — not a performance.

Rules:

- **`prefers-reduced-motion: reduce` MUST be honoured** — `motion.css` already neutralises its motion utilities in the reduced-motion block. That block targets the utility classes (not `*`), so a new animation that is **scoped** to a single page/component must carry its own local reduced-motion guard.
- **Public pages also honour the reader's own choice.** The reading-preferences panel (below) sets `data-a11y-motion="reduce"` on `<html>`, and `public-a11y.css` then switches every CSS animation, transition and smooth scroll off. A script-driven ticker, carousel or autoplay on a public page must stop on that attribute **and** on `prefers-reduced-motion`, and should listen for the `awcms-a11y-change` event on `document` so it reacts when the reader changes the setting without a reload.
- **No layout shift** — animate only `opacity`/`transform`/colour/`box-shadow`, never `width`/`height`/`top`/`left`.
- **The entrance of main content that is already visible at SSR should be `transform`-only (e.g. `translateY`), not from `opacity: 0`.** An axe-core scan can read half-transparent text mid-animation as a contrast violation if it happens to scan before the animation finishes. The login card (`login.astro`) uses `@keyframes auth-card-rise` (translateY-only) as the canonical example. An `opacity:0` fade (e.g. the `.fade-in-up` utility) is still fine for elements revealed **after** load (post-action banners/dialogs) or for secondary elements — avoid it only for the main text content of auth/entry screens.

### Deployment brand override (`brand/tokens.override.json`)

A deployment can change its brand colours without editing `src/styles/tokens.css`, which stays upstream-owned. Create the optional file `brand/tokens.override.json` (Issue #1355):

```json
{
  "light": { "color-primary": "#1d4ed8", "color-primary-strong": "#1e3a8a" },
  "dark": { "color-primary": "#93c5fd" }
}
```

- Only the families `--color-primary*`, `--color-info*` and `--color-sidebar*` can be overridden, and only tokens that already exist in `tokens.css`. An unknown or non-allow-listed token, a value that is not a 6-digit hex colour, or any other top-level key fails the build and `design:token-contrast:check`, listing every problem.
- Both schemes are optional. `light` writes into the `:root` block; `dark` writes into `:root[data-theme="dark"]`. A token you give only under `light` keeps its shipped dark value when the shipped dark block restates it, so give both when the brand needs it.
- The override is appended to `tokens.css` at build time (a Vite transform in `astro.config.mjs`), so it ships inside the same external stylesheet: no inline style, no CSP change, no extra request, admin and public pages alike.
- `bun run design:token-contrast:check` measures the EFFECTIVE values (shipped plus override), so a brand that drops a registered pair below WCAG 2.1 AA fails `bun run check`. The pair registry is unchanged.
- With no file, the output is identical to a build without the feature.
- The override is deployment data, not upstream code growth: `build:asset-budget:check` does not count the bytes it adds (it discounts the exact length of the generated override CSS from the stylesheet that carries it), so using it never requires editing the budget. The override size is bounded by the allow-list and hex-only values; non-override growth is still caught.
- Out of scope: new tokens, per-tenant runtime theming (that is the `theming` module), typography and spacing.

## Component library

The base components are planned to live in `src/components/ui`, used across personas and across ERP modules.

| Component                                 | Key notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Button                                    | primary/secondary/ghost/danger variants; loading & disabled states                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Input / NumberInput                       | label, hint, error; NumberInput for qty/price/journal amounts (mono)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Select / Combobox                         | Combobox supports account/product/vendor/employee search                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Checkbox / Radio / Switch                 | switch for consent & feature toggles                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Dialog / Drawer                           | focus trapped, `Esc` closes — a native `<dialog>` opened with `showModal()`, which supplies the focus trap, Esc-to-close, inertness, the backdrop and focus restore without a line of script. The **command palette** (`src/lib/ui/admin-command-palette.ts`, ADR-0120) was the first worked example; `ConfirmDialog` and `ReasonPanel` (ADR-0125, §Confirm dialog / reason panel / settings save bar below) are the second and third, replacing `window.confirm()`/`window.prompt()` on every admin screen that fits their shape. The admin sidebar itself (mobile drawer) is NOT a `<dialog>` — it stays a static `<nav>` on desktop, its focus trap written by hand.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Toast                                     | success/error/info; non-blocking                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Table / DataGrid                          | sorting, keyset pagination, sticky columns, row density — used for the journal entry, purchase order, stock adjustment and payroll run lists; scroll-container shell + accessible `<caption>` + standard empty row; row rendering (badges, forms, per-row buttons) remains the caller's responsibility                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Badge / StatusPill                        | colour-coded lifecycle status (draft/pending approval/posted/rejected/void/quarantine) — `success/warning/danger/info/neutral/primary` tones. Since [ADR-0120](../adr/0120-the-admin-redesign-splits-one-hue-into-three-roles.md) the class is a **tint** badge: `--color-X-soft` fill with `--color-X-on-soft` text. Use `-strong` + white text only where the badge is a solid fill. `.admin-status-pill` (added by PR #813) is the ONLY status-pill class in the codebase — the legacy `.status-badge`/`.status-dot` pair it superseded was retired repo-wide by Issue #866 (`admin-ui-parity-matrix.md` §7 wave 7); every admin screen with a lifecycle status renders `<span class="admin-status-pill" data-tone="…">` + `<span class="admin-status-pill-dot" aria-hidden="true" />`, `data-tone` never `data-variant`. `/admin/media` (both status columns), `/admin/account` (SSO-connected/current-session/two-factor state) and `/admin/access-policies` (the simulator's Allow/Deny verdict, built client-side from translated `data-verdict-*` attributes) migrated onto it in Issue #864, wave 5                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| SegmentedControl                          | `.admin-segmented` (added by PR #813; first real consumer Issue #862): `.admin-segmented-option`s inside it. For a genuine mutually-exclusive filter that is real page NAVIGATION (a plain `<a href>` per option, not a JS panel switch), render `<nav class="admin-segmented" aria-label=…>` and mark the current option `aria-current="page"` (`comments.astro`'s status filter) — never `role="tablist"`/`role="tab"` on links, which promises arrow-key roving focus and a tab panel that page links do not have. `aria-selected="true"` is styled too, for a real in-page tab/radio group with that behaviour. The filter keeps working with no JavaScript. Do not reach for this when the control is `<select>`-driven (no tab semantics) — see [`admin-ui-parity-matrix.md`](admin-ui-parity-matrix.md) §4's `.filter-bar`/`.admin-filter-form` distinction                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| BulkActionBar                             | `.admin-bulk-bar` (added by PR #813; first real consumer Issue #862, `comments.astro`): appears above a table once `.admin-bulk-bar-count` (an `aria-live="polite"` region) reports at least one row selected via a header select-all + per-row checkboxes, with `.admin-bulk-bar-actions` holding the action buttons. Only adopt this where a real, already-ABAC-guarded, `Idempotency-Key`'d bulk endpoint exists and is bounded (ADR-0041) — never build one just to justify the bar (`admin-ui-parity-matrix.md` §5). Every string the bar's client script shows is read from a `data-*` attribute the server rendered translated, never a literal in the script, because client scripts cannot import the i18n catalog (a server-only module) — see `src/lib/ui/admin-bulk-bar-client.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| StatCard / KPI tile                       | `.admin-stat-card` (added by PR #813): `.admin-stat-card-label`/`-value`/`-caption`, plus an optional `.admin-stat-card-grid` responsive wrapper (shares its breakpoint with `.kpi-grid`/`.dashboard-grid`), an `.admin-stat-card-value--mono` modifier for identifier-like values, an `.admin-stat-card-head` row for an `.admin-tile` icon, and an `.admin-stat-card-delta[data-tone="positive"\|"negative"]` signed-delta modifier. `.admin-stat-card` is the ONLY KPI-tile class in the codebase — the legacy `.stat-card`/`.stat-grid`/`.stat-label`/`.stat-value`/`.stat-hint`/`.stat-head`/`.stat-delta` family it superseded was retired repo-wide by Issue #866 (`admin-ui-parity-matrix.md` §7 wave 7). The delta modifier carries colour only; the **consumer** is required to write the leading "+"/"-"/"±" character into the value's own text and pair a visually-hidden translated word, so the sign is never conveyed by colour alone (WCAG 1.4.1). Every admin screen with a KPI tile — `/admin`, `/admin/analytics`, `/admin/reporting`, `/admin/omes/*`, `/admin/media`, `/admin/data-lifecycle`, `/admin/site-search`, `/admin/idn-regions`, `/admin/tenants`, `/admin/sync`, `/admin/push-notifications`, `/admin/domain-events` — renders `.admin-stat-card` only, per [`admin-ui-parity-matrix.md`](admin-ui-parity-matrix.md) §4/§7 waves 2–7                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Timeline                                  | `.admin-timeline` (added by PR #813, first CONSUMED by Issue #863, wave 4 of the admin-ui-parity-matrix): a real semantic `<ol class="admin-timeline">` of `<li class="admin-timeline-item">`, each holding `.admin-timeline-label` + `.admin-timeline-meta` — never a styling-only `<div>` list, so assistive tech reports "N items" and each one's position. Reserve it for genuinely ORDERED event/history data (an instance's decision log, a legal hold's own history, a projection's rebuild runs) — a "latest one row per entity" table (e.g. OMES health's tenant-wide summary) is not a history and stays a `.data-table`. Every item's meta line carries a real `<time datetime>` (an ISO string, never the page's own "—" placeholder), and any status inside an item uses `.admin-status-pill`, not colour/position alone. `.admin-timeline` itself only resets `list-style`/margin/padding for the `<ol>` — it carries no numbering or bullet of its own; the connecting line and dot come from `.admin-timeline-item`'s own left border + `::before`. See [`admin-ui-parity-matrix.md`](admin-ui-parity-matrix.md) §6.4/§7 wave 4 for the worked screens.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| MediaGrid                                 | `.admin-media-grid` (added by PR #813): a `grid-template-columns: repeat(auto-fill, minmax(150px, 1fr))` wrapper around square `.admin-media-grid-tile[data-selected]` tiles, each expected to contain an `<img>` filling the tile via `object-fit: cover`. **Usage rule (Issue #864):** only adopt it where the screen already renders a grid of real thumbnails — never retrofit an `<img>` onto a data-table just to reach for this class. `/admin/media`'s object registry deliberately renders **no** `<img>` (a row can be `pending_upload`/`failed`, and re-showing a policy-violating image to the person removing it is the wrong outcome — see that file's own header comment), so it stays a `.data-table` with `.admin-stat-card`/`.admin-status-pill` only; forcing a grid there would reverse a documented security decision, not restyle one. **The real consumer (Issue #872, follow-up to #864):** the shared media picker (`src/lib/ui/media-picker-client.ts`), rendered from `/admin/blog`, `/admin/blog-ads` and `/admin/site-profile` — `/admin/blog-homepage` mentions the picker only in a doc comment explaining why it does NOT use it (its `gallery_block` field is an ordered id list, not a pick-one control). Each `.media-picker-panel` carries `admin-media-grid` alongside its own bordered/scrollable chrome, and every thumbnail `wireMediaPickers` builds is a real `.admin-media-grid-tile` — `aria-pressed`/`data-selected` mark the tile matching the field's current value (never colour/outline alone, WCAG 1.4.1). Because the tile's `<img>` fills it edge-to-edge, the picker's human-readable label (`describePickableMedia`: alt text, then caption, then filename) moved to a `.media-option-caption` overlay (`src/styles/admin-screens.css`) rather than a below-image line, and that same visible text is the button's accessible name — no separate `aria-label`. The picker's own duplicate grid/box CSS (`display: grid` + `grid-template-columns` on `.media-picker-panel`, the box/colour styling `.media-option` used to repeat) is gone from `admin-screens.css` now that the primitive supplies it. The caption sits on `--color-media-scrim` with `--color-on-media-scrim` text — theme-independent tokens (not `--color-overlay`, whose light-theme value is too translucent for white text over a white image) |
| ArchiveFilter                             | `active`, `archived`, `all` toggle/filter for permitted roles                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Card / Panel                              | content container                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| FormField                                 | wraps label+input+error consistently — a label/hint/error wrapper with a default slot for the native control (the caller still sets `type`/`name`/`required`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Tabs                                      | entity detail (account, purchase order, product, employee)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Pagination                                | keyset (next/prev), not large offsets — two prev/next buttons dispatching `CustomEvent("awcms:paginate")` — admin lists use the server-rendered `KeysetPager` of the [data-page pattern](#data-page-pattern-adr-0149) instead (links and an opaque `cursor`, no client event)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `FilterBar`                               | container toolbar for list filter controls (`role="search"` + a mandatory label); it does not handle the filter logic itself — that remains the page's responsibility, same as `DataTable` — admin lists use `DataListToolbar` of the [data-page pattern](#data-page-pattern-adr-0149)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ActionBanner`                            | post-mutation success/error feedback banner (`role="alert"`); used consistently by `showBanner()` in the admin client helper (see doc 15) without manual duplication per screen                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| SearchBar                                 | debounced, fast results (target <300ms)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| EmptyState / ErrorState / LoadingSkeleton | mandatory for every list/detail                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| KeyboardHint                              | shows the active shortcuts on high-volume entry screens (journal, goods receipt, stock count)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| SyncIndicator / OfflineBanner             | connection status & sync queue                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| MoneyText / MaskedText                    | IDR formatting & masking of sensitive data (salary, bank account, NPWP)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `StateNotice`                             | shared denied/error banner; `kind="error"` closes the Error branch of the state pattern on SSR screens (see §Mandatory state pattern)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

The non-visual client helper `src/lib/ui/admin-form-client.ts` **exists and is shared by the `<script>` of every admin screen** for fetch + message + anti-double-submit. Its real surface is `onSubmit`/`onSubmitAll`/`onAction`/`mutateAndReload` (the wiring), `sendJson`/`sendJsonRequest`/`sendJsonForData` (the request), `lockElement` + `messageBox` (the feedback), and the field readers `field`/`inputValue`/`blankToNull`/`checkboxChecked`/`integerValue`/`localDateTimeToInstant`. **Read the exports before writing against it** — `grep -n "^export" src/lib/ui/admin-form-client.ts` — because earlier revisions of this document named a `submitJson`/`showBanner` pair that never existed, and several skills still tell you to call `postJson`, which was **deleted on 22 August 2026** (PROJECT_STATE D12 — zero callers, and a docblock claiming otherwise).

Importing from this module is mandatory rather than merely DRY: under `default-src 'self'` Astro inlines an import-free `<script>` and the CSP then blocks it silently, while a script that imports from this module is bundled to an external `/_astro/*.js` that `'self'` permits.

**Single flight is the default for every form (Issue #1224).** `onSubmit`, `onSubmitAll` and `onAction` own an in-flight flag per form (per button for `onAction`): while the handler's promise is pending a further `submit`/`click` is **ignored, not queued**, the native POST is still cancelled (so Enter and implicit submission cannot fall through), and the flag is released in `finally` — a throw, an `{ ok: false }` and a network error all leave the form usable, which is what keeps a refused Turnstile challenge or a wrong MFA code retryable. While pending the form shows `aria-busy="true"` and its submit button is disabled **without changing its label**; a page that also calls `lockElement(submit, "Saving…")` keeps its own busy label (`lockElement` is idempotent, release restores exactly what was there). A handler that navigates on success keeps the form locked until the page leaves (`mutateAndReload` does this; a page doing its own `location.reload()/assign()` calls `holdForNavigation()` first) and a bfcache back button (`pageshow` with `persisted`) restores it. Consequences for a screen author: bind through these helpers, never with `addEventListener("submit", …)` or a hand-rolled `disabled` flag; do not add an `Idempotency-Key` to a naturally idempotent operation (the server stays authoritative — the guard only removes the duplicate request). [`ui-single-flight-audit.md`](ui-single-flight-audit.md) lists every entry point and is enforced by `tests/single-flight-source-contract.test.ts`.

### Incremental migration of large screens (a pattern, not a status)

When a large ERP admin screen (e.g. journal entry, a multi-line purchase order form) is implemented, follow the atomic-per-issue pattern proven in awcms-mini: build it directly out of the primitives above (`DataTable`, `StatusBadge`, `ActionBanner`, `FormField`, `ConfirmDialog`) instead of ad-hoc markup, and migrate old screens one at a time if any exist — do not do a full redesign all at once. The SSR-read-directly/mutation-through-the-API pattern (doc 15) is not changed by a markup/CSS/client-script migration.

### Confirm dialog / reason panel / settings save bar (ADR-0125)

Three admin v2 primitives, ported from `ahliweb/media-lenterakalteng`'s local
build so every consumer of this template gets them (Issue #854 part 1 of 2 —
a separate PR handles the raw-enum/`data-label` i18n sweep that is part 2).

- **`ConfirmDialog`** (`src/components/ConfirmDialog.astro` +
  `src/lib/ui/confirm-dialog-client.ts`) replaces `window.confirm()`. One
  `<dialog id="confirm-dialog" role="alertdialog">`, rendered ONCE by
  `AdminLayout.astro` — not per-page. A screen's own script converts a call
  site in one line:

  ```diff
  - if (!window.confirm(message)) return;
  + if (!(await confirmAction(message))) return;
  ```

  `confirmAction` (imported from `../../lib/ui/confirm-dialog-client`) lazily
  finds and wires the layout's dialog on first call and caches the result, so
  no setup call is needed. `showModal()` supplies the focus trap, Escape,
  `::backdrop` and focus restoration.

- **`SettingsSaveBar`** (`src/components/SettingsSaveBar.astro` +
  `src/lib/ui/settings-save-bar-client.ts`) is a sticky bar for a screen with
  exactly one settings `<form>`, rendered per-page right after that form's
  closing tag. Its Save/Reset buttons use `type="submit"/"reset" form="<id>"`
  and work with **no JavaScript at all** — `initSettingsSaveBars()` only adds
  a dirty-state class toggle and an optional status-text swap. Adopted on
  `/admin/site-profile`, `/admin/blog-settings`, and `/admin/theming`. Because
  the submit button now lives OUTSIDE the `<form>` by design,
  `admin-form-client.ts`'s `onSubmit()`/`submitContext()` gained a fallback
  lookup (`button[type="submit"][form="<id>"]`) alongside its original
  form-descendant query.

- **`ReasonPanel`** (`src/components/ReasonPanel.astro` +
  `src/lib/ui/reason-panel-client.ts`) replaces `window.prompt()` for an
  action whose endpoint records a reason (module disable, newsletter
  suppress, media object delete, and others — see ADR-0125 for the full
  list, and for the sites deliberately left on `window.prompt()` because
  they do not fit ReasonPanel's one-endpoint/one-required-field/reload- (or
  existing-form-submit-) on-success shape). Declarative:
  `data-reason-title`/`-action`/`-form`/`-field`/`-min-length`/`-max-length`/
  `-label`/`-danger`/`-idempotent` on any opener `<button type="button">`,
  wired by one `initReasonPanel()` call — no page-specific handler needed.

All three use only existing tokens (`src/styles/tokens.css`) — the save bar's
dark fill reuses `--color-sidebar-bg`/`--color-sidebar-surface` rather than a
new colour, since it is the same "dark chrome on a light canvas" role as the
topbar/sidebar.

### System-screen components: AdminFormCard, RowActions, field hints (Issues #1725, #1726, #1728, #1796)

Three shared pieces keep the System screens (`/admin/*`) from drifting. Use them before writing bespoke markup.

**`AdminFormCard`** (`src/components/AdminFormCard.astro`) renders a create/edit form as a titled card.

- Props: `formId` and `headingId` (keep the ids the page script and its contract test already rely on), `title`, optional `note` (footer, left) and `headingLevel` (`3` when it sits under a section `<h2>`).
- Slots: default (fields, then the page script's `<p class="admin-create-error">`), `actions` (the submit button, with a button class), and optional `aside` (an `<h3>` plus short paragraphs; it drops under the card below 56rem and at 360 px).
- The page script still binds the form by `formId` through `onSubmit`.

**Field hints and section intros.** Help text under one control is `<p class="admin-field-hint" id="...">` and the control points at it with `aria-describedby`. An introduction under a section heading, outside a form, is `<p class="admin-card-hint">`. `CheckboxChoiceList` takes `describedby` (the id of one `.admin-field-hint` that explains the whole list) and puts it on the group. Never use `.form-hint` or a bare `<p>` for these.

**`RowActions`** (`src/components/RowActions.astro`, client `src/lib/ui/row-actions-client.ts`) is the actions cell of a table row: one primary action and a "More" menu.

- `primary` slot: one `<button class="btn-secondary admin-row-primary ...">` (or `<a class="btn btn-secondary admin-row-primary">` for a link). Omit it when no action is the obvious main one.
- Default slot: menu items, each `<button type="button" role="menuitem" class="admin-row-menu-item ...">` keeping its `js-*`/`data-*` hooks, so `onAction()` handlers work unchanged. A pure navigation item (Revisions, Preview) may instead be `<a role="menuitem" class="admin-row-menu-item" href="...">`; the client makes Space activate it like a button. **Destructive items go last**, add `admin-row-menu-item--danger` and keep a confirmation (`confirmAction()` or `data-confirm`).
- `menuId` is unique per row; `label` is the translated accessible name and contains the word "More" (WCAG 2.5.3). Pass `menu={false}` when no menu item applies.
- The page script imports `initRowActions` from the client and calls it once (CSP: only a bundled script runs). The menu opens on click or Enter/Space, moves with the arrow keys, and closes on Esc or Tab. An e2e test opens the row's `[data-row-menu-trigger]` before clicking a menu item.
- **Use it** for rows that have several equal plain buttons. **Do not use it** for a row whose actions open a per-row reason panel (`data-reason-*`) or a hidden edit form: those need their own design. The sweep of Issue #1796 records which screens were converted and which were left out, and why.

`tests/admin-row-actions-contract.test.ts` lists the converted screens; add yours to it.

### Data-page pattern (ADR-0149)

A list screen that readers search, narrow or page through is built from four
server-rendered primitives in `src/components/admin/` — `DataListToolbar`
(labelled `role="search"` GET form, filter and sort selects, removable filter
chips with "Clear filters", a polite result summary), `DataEmptyState` (names
the query when a search matches nothing, distinct from a genuinely empty list),
`SortableHeader` (`<th>` with a sort link and `aria-sort` on the sorted column
only) and `KeysetPager` (range, page size 10/25/50, Previous/Next with an opaque
`cursor`, `aria-disabled` when a direction is unavailable, an "of N" total only
when it is exact and cheap). State is the URL (`q`, filters, `sort`, `dir`,
`cursor`, `limit`); the pure rules are in `src/lib/ui/admin-data-page.ts`. There
is no client script, so the pattern adds nothing to the CSP surface. It changes
no token and no contrast-measured value; targets are 24px minimum and 44px under
a coarse pointer. `/admin/users` is the first adopter. Decision, URL contract,
cursor rules and trade-offs: [ADR-0149](../adr/0149-the-admin-data-page-is-a-server-rendered-keyset-paged-pattern-with-shared-primitives.md).

## Information architecture (role-aware navigation)

```mermaid
flowchart TD
  Root[AWCMS] --> Auth[Login]
  Auth --> Setup[Setup Wizard - before locked]
  Auth --> Shell{Persona}
  Shell -->|Admin/Owner| Admin[Admin Shell]
  Shell -->|Operational Staff| Ops[Fullscreen Operational Entry]
  Shell -->|Vendor/Employee| Portal[External Portal]

  Admin --> Dash[Dashboard]
  Admin --> Fin[Finance & Accounting]
  Admin --> Inv[Inventory & Warehouse]
  Admin --> Proc[Procurement]
  Admin --> Mfg[Manufacturing]
  Admin --> Hr[HR & Payroll]
  Admin --> Tax[Tax/Coretax]
  Admin --> Rep[Reports]
  Admin --> Usr[Users & Access]
  Admin --> Logs[Logs & Security]
  Admin --> Setg[Settings]
```

Menu items are filtered by the user's effective permissions (RBAC/ABAC). Menus without access are hidden, but the endpoints stay protected by ABAC.

## Admin role profiles, page templates and screen rules

> **Status of this section.** It states the standard every admin screen is
> held to ([epic #1786](https://github.com/ahliweb/awcms/issues/1786), owner
> decision of 7 December 2026, internal cross-portfolio standard). What the
> code already does is stated as fact; what it does not do yet is marked
> **Target** with the issue that tracks it. A target is not a claim.

### Two role profiles in one shell

There is **one** admin shell (`/admin/*`, `AdminLayout.astro`). It shows one of
two menu profiles depending on what the signed-in principal may do:

| Profile               | Who                      | Menu                                                                                                                                                                       |
| --------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Owner / platform**  | `owner`, platform admins | The **System** menu in six fixed sections (tenant and organisation, users and access, log and audit, data and privacy, modules/menu/sync, email), then the domain menu     |
| **Operational admin** | Tenant staff             | The **domain menu grouped by kind** (summary, master data, programmes, verification, import/export, and so on). The System menu does not appear without System permissions |

Rules that hold for both:

- **Permissions decide what appears.** The menu is filtered by effective
  permission, so an operational admin without System permissions never sees
  the System sections. This is presentation only: **authorisation stays on the
  server** (`authorizeInTransaction`, default deny, RLS). Hiding an entry never
  replaces the check behind it.
- **One shell, no second product.** A screen built by a domain module and a
  screen shipped by the platform look the same to the operator: same header
  band, same templates, same rules below.
- **Section names for domain entries come from the module descriptor, not from
  the shell.** The shell holds no product-specific section name.

Where the code stands today: the shell, permission-filtered navigation,
collapsible sidebar sections, and descriptor-declared sidebar sections
(`sectionLabelKey`, `sectionLabel`, `sectionScope`, module contract `4.20.0`,
[#1779](https://github.com/ahliweb/awcms/issues/1779), below) exist, and the
System menu is shown as six fixed sections declared by the platform modules
([#1781](https://github.com/ahliweb/awcms/issues/1781), below), with sidebar
tools (filter menu, expand all, collapse all, remembered closed folds,
[#1780](https://github.com/ahliweb/awcms/issues/1780), below), and a topbar
indicator slot declared by module descriptors (`topbarIndicators`, module
contract `4.21.0`, [#1782](https://github.com/ahliweb/awcms/issues/1782),
below) (see _Admin shell_ below). No module declares an indicator yet.

### Sidebar sections declared by modules (Issue #1779)

A module groups its sidebar entries into labelled folds by declaring `sectionLabelKey` on each `ModuleNavigationEntry` (module contract `4.20.0`), with the optional `sectionLabel` (the English text, also the gettext msgid) and `sectionScope: "shared"`. Entries of one module naming the same section render as ONE fold (`<details class="admin-sidebar-subgroup">`, open by default) under the module's menu type; with `sectionScope: "shared"`, entries of SEVERAL modules in the same menu type that name the same section render as one fold. A module that declares no section renders exactly as before. The shell carries no product-specific code: `AdminSidebarGroup.astro` draws whatever the descriptors declare.

Grouping is presentation only. It changes no `requiredPermission`, route, guard or tenant-module filter, and `tests/sidebar-sections.test.ts` proves, for a spread of permission sets, that the set of visible paths is identical before and after grouping. A fold whose entries are all filtered out is dropped, never shown as a bare heading.

**The platform ("System") menu (Issue #1781).** The owner/platform profile is the System menu, shown in six fixed sections on every deployment: **Tenant & organisation**, **Users & access**, **Logs & audit**, **Data & privacy**, **Modules, menus & sync** and **Email**, in that order, with **System dashboard** and **My account** above them. The platform modules declare their own entries into these sections (`sectionLabelKey` from `src/modules/_shared/platform-sidebar-sections.ts` with `sectionScope: "shared"`), so no deployment needs a path-to-section map; the platform modules sit in the `system` menu type, and the six sections rank straight after the core group, fixed rather than derived from each entry's `order`. Labels are unique on one rail, so a platform entry that would share a label with a product entry is qualified: "System dashboard" (the `/admin` entry) and "Subject requests (platform)".

**Sidebar tools and remembered folds (Issue #1780, amends ADR-0120).** Above the rail, with script: a menu filter, "Show all" and "Collapse all"; every section is a fold. The filter opens every fold that holds a match and says so when nothing matches; it hides only links already rendered for the viewer, so it never shows more than the menu does. The folds a person **closed** are remembered per browser in `localStorage` (key `awcms:admin-sidebar:closed:v1`, closed keys only, never sent to the server, no personal data); the fold holding the current page always opens, and while the filter has text nothing is stored. The tools ship `hidden` and every storage access is guarded, so without script or storage the menu is the all-open `<details>` menu. Section and type folds carry `data-sidebar-key`.

### Topbar indicators declared by modules (Issue #1782)

A module can put a counted icon in the topbar by declaring `topbarIndicators` on its descriptor (module contract `4.21.0`): `key`, `labelKey` (+ `label`, the English text), `icon`, `href` (an admin path), `countPath` (a same-origin `/api/v1/...` GET path without a query string), `requiredPermission` (a permission the module declares) and an optional `order`. The shell draws an icon link with a count badge for every indicator the viewer holds the permission for (an empty permission set draws nothing), and ONE generic poller (`src/lib/ui/admin-topbar-indicators.ts`) asks each `countPath` for one number: once a minute, never while the tab is hidden, one refresh when it becomes visible, exponential back-off after a failure, and it stops for an indicator whose endpoint answers 401/403/404.

The icon being drawn is visibility, not authorization. The `countPath` endpoint MUST authorize its own caller (default-deny, tenant context, `authorizeInTransaction`) and answer exactly `{ "success": true, "data": { "count": <non-negative integer> } }`; the poller reads nothing else and ignores a body that is not a clean count. The accessible name of the link is `label` at zero and `label: n` otherwise, so the state is never colour-only; the badge shows nothing at zero and `99+` above 99. `modules:compose:check` rejects a bad declaration (`invalid_topbar_indicator`), and `tests/topbar-indicators.test.ts` pins the rules. No base module declares an indicator yet; the slot ships as contract, poller and tests.

### Six page templates

Every admin screen uses one of these. The template fixes the frame; the
content follows the components.

| Template                         | When                                                      | Frame                                                                                                                                                    | Components                                                                               |
| -------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| **T1 Register**                  | A list of records that is searched, filtered, then opened | Page head, KPI row only if a state is being watched, one flush card: status segments with counts, filter bar, table, pager, then empty / no-result state | `DataListToolbar`, table, `SortableHeader`, `KeysetPager`, `DataEmptyState`, row actions |
| **T2 Form and settings**         | One set of values saved together                          | Page head, one form card per set (about 760 px wide, or main plus aside with a rules card), risky zone last                                              | Form card, field, choice list, settings save bar (ADR-0125)                              |
| **T3 Detail / profile**          | One record with many aspects                              | Head with status, sensitivity class and provenance, banner (revision, restriction), tabs, one card per aspect                                            | Tabs, masked value, sensitivity badge, timeline                                          |
| **T4 Stepped wizard**            | Creating a record in steps, or an import                  | Stepper, one form card per step, summary aside, sticky bottom bar on phones                                                                              | Stepper, form card, file upload                                                          |
| **T5 Master-detail / matrix**    | Pick one entry then edit its detail; review queues        | List on the left (search, count, `aria-current`), form card on the right (matrix or review panel), risky zone                                            | Choice list, matrix table, confirm dialog (ADR-0125)                                     |
| **T6 Dashboard, report and map** | Aggregates and spatial layers                             | KPI row labelled with what is counted, chart plus its equivalent table, secondary cards                                                                  | Stat card, chart, coverage bars                                                          |

**Page head (all templates).** The shell owns it (see _Admin shell_): a
breadcrumb, the `<h1>` once, one sentence of purpose that names the limit or
the consequence, and at most two page actions on the right (one secondary then
one primary).

Where the code stands today: T1 is built from the ADR-0149 data-page
primitives, and `/admin/users` is the first adopter. The other templates exist
as screens, not as shared components; every screen is **Target** to conform to
its template as the rule issues below land.

### Fourteen mandatory screen rules

A screen is finished when all fourteen are true.

1. **One primary.** At most one `.btn-primary` per card or dialog, rightmost.
2. **No browser-default buttons.** Every `<button>` carries a button class
   (`.btn-primary`, `.btn-secondary`, `.btn-ghost`, `.btn-danger`,
   `.btn-small`, or an icon button). The label is a verb plus an object.
3. **Forms live in a form card.** Header, body, then an action bar at the foot
   of the card. Buttons are never stretched to column width.
4. **Choice lists, never `<select multiple>`.** A single yes/no that has a
   consequence is a check row stating the consequence and is never ticked by
   default. `CheckboxChoiceList.astro` is the shared component.
5. **Hints tied to fields.** `.admin-field-hint` / an error under the field,
   wired with `aria-describedby`. A sentence about the whole form goes in the
   card head. `page-description` is for the page head only.
6. **Search and keyset paging on every list**, with page sizes 10 / 25 / 50
   (the ADR-0149 pattern), including lists in the System menu.
7. **Four states:** loading (skeleton), empty (explanation plus action),
   no results (distinct from empty, with "Clear search"), and error (banner,
   retry, correlation id).
8. **Row actions.** One secondary verb, the rest under "More". A destructive
   action is last and opens a confirm dialog with a mandatory reason. No solid
   red button inside a row.
9. **Risky actions go last, in a risky zone, and permission changes ask for
   step-up.** Anything that changes rights (roles, permissions, credentials)
   requires a fresh step-up.
10. **Read-only is visible.** A principal who may not edit gets a disabled
    fieldset and one sentence naming the missing permission. Nothing is hidden
    silently, and the server still refuses.
11. **Personal values are masked and carry a sensitivity label.** An e-mail
    shows as `pe•••@example.test`; revealing the full value is audit-logged.
12. **360 px without horizontal scroll.** Tables stack with `data-label`,
    and the end-of-flow action sits in a bottom bar.
13. **Words do not drift, and menu labels are unique.** No two menu entries
    share a label.
14. **Tokens only.** Colours, sizes, radii and shadows come from the tokens in
    _Design tokens_. A new pattern enters the tokens first, in the same change.

Where the code stands today: rules 5 (the class exists), 6 (data-page pattern,
adopted on `/admin/users`), 7 (_Mandatory state pattern_), 12 (the
responsive-360 e2e), and 14 (`design:token-contrast:check`) have a gate or a
shared primitive. **Target, not yet true everywhere:**

| Rule                     | Open work                                                                |
| ------------------------ | ------------------------------------------------------------------------ |
| 3 form cards             | [#1726](https://github.com/ahliweb/awcms/issues/1726) (D5)               |
| 2 button classes         | [#1723](https://github.com/ahliweb/awcms/issues/1723) (D2)               |
| 4 yes/no check rows      | [#1722](https://github.com/ahliweb/awcms/issues/1722) (D1)               |
| 4 no `<select multiple>` | [#1724](https://github.com/ahliweb/awcms/issues/1724) (D3)               |
| 5 hints tied to fields   | [#1725](https://github.com/ahliweb/awcms/issues/1725) (D4)               |
| 6 search and paging      | [#1727](https://github.com/ahliweb/awcms/issues/1727) (D6, System lists) |
| 8 row actions            | [#1728](https://github.com/ahliweb/awcms/issues/1728) (D7)               |

Rules 9, 10, 11 and 13 are enforced screen by screen through review today;
no gate measures them yet, and none is claimed.

### Accessibility and quality base

WCAG 2.2 AA (see _Accessibility_), ISO 9241-110 (task suitability,
self-description, error tolerance), ISO 9241-210 (human-centred design), and
ISO/IEC 25010 interaction capability (recognisable, learnable, protects against
user error).

### Static audit checklist

For each screen in `src/pages/admin/**`, answer yes or no and file a defect
for every no. The audit reads source; it does not render, so confirm a finding
on screen before fixing it.

- [ ] Template named (T1-T6) and the frame matches.
- [ ] No own `<h1>`; the title goes through `AdminLayout`.
- [ ] At most one `.btn-primary` per card or dialog.
- [ ] Every `<button>` has a button class (`grep` for `<button` without `class`).
- [ ] Every form sits in a form card with a foot action bar.
- [ ] No `<select multiple>` (`grep -rn "select[^>]*multiple" src/pages/admin`).
- [ ] No `page-description` inside a form; hints use `.admin-field-hint` with `aria-describedby`.
- [ ] Every list has search and keyset paging (10/25/50).
- [ ] Loading, empty, no-result and error states all exist.
- [ ] Row actions: one secondary verb, destructive last, with a reason.
- [ ] Risky zone is last; permission changes require step-up.
- [ ] Read-only state is visible and names the permission.
- [ ] Personal values are masked and labelled.
- [ ] No horizontal scroll at 360 px.
- [ ] No two menu entries share a label.
- [ ] No literal colour or size outside the tokens.

## Layout shell

### Auth screen (login) — split panel, mobile-first

`src/pages/login.astro` is the **canonical** public auth screen pattern (UI/UX overhaul, Issue #166/#215; split panel added by [ADR-0120](../adr/0120-the-admin-redesign-splits-one-hue-into-three-roles.md)). All **five** public auth screens — `login`, `register`, `forgot-password`, `reset-password`, `accept-invitation` — share it: `<main class="auth">` is a two-column grid at ≥900px holding `AuthBrandPanel.astro` and an `.auth-form-panel` wrapping the `.auth-card`.

```text
┌──────────────────────────┬────────────────────────────┐
│ [A] AWCMS                │  [A]  AWCMS                │ ← .auth-brand
│                          │  Sign in                   │ ← .auth-title (h1)
│ Headline                 │  Welcome back. Sign in…    │ ← .auth-subtitle
│ Subline                  │  ┌───────────────────────┐ │
│ · chip · chip · chip     │  │ SIGNING IN TO         │ │ ← .auth-tenant-context
│                          │  │ <Tenant name>         │ │   (single-tenant mode)
│                          │  └───────────────────────┘ │
│                          │  Login identifier  [_____] │
│                          │  Password     [____] [Show]│ ← + show/hide toggle
│ host.example             │  [      Sign in         ]  │ ← .auth-submit (primary)
│                          │  Secured workspace access  │ ← .auth-foot
│  AuthBrandPanel          │                            │
│  aria-hidden="true"      │                            │
└──────────────────────────┴────────────────────────────┘
        ↑ collapses away entirely below 900px
```

The brand half is **`aria-hidden="true"` and carries no information that is not also in the form half.** It is decoration that happens to be large; a screen reader that read it would announce the product name twice before reaching the first field. Below 900px it is not rendered at all rather than stacked above the card, because someone who came to sign in on a phone should reach the first field without scrolling. Its footer prints `Astro.url.host`, so a deployment identifies itself without a config value that could drift from the URL people actually typed.

Its gradient uses **literal colours rather than surface tokens**, deliberately: it is a brand surface, not a UI surface, and it must look the same in both themes. `--color-*` tokens flip with `data-theme`; a brand panel that inverted with the OS preference would be a different brand at night.

Pattern rules (already implemented — follow them, do not regress):

- **Stable DOM contract** (do not rename — the client script + the E2E spec `tests/e2e/login.e2e.ts` depend on it): `#login-form`, `#tenant-id`, `#login-identifier`, `#password`, `#login-submit`, `#login-error`. The tenant field is ALWAYS `id="tenant-id"` + `name="tenantId"` in all three of its shapes so that the submit (`FormData`) keeps working and the `X-AWCMS-Tenant-ID` header is still sent.
- **Adaptive tenant field** (`awcms_tenants` = the RLS-free root table, read SSR read-only without a tenant context, bounded by `TENANT_PICKER_LIMIT`): 0 rows / DB error / > limit → a manual text input (backwards-compatible + avoids mass tenant enumeration); exactly 1 → a read-only "Signing in to <name>" readout (`.auth-tenant-context`) + a hidden `#tenant-id`; 2..limit → a `<select>` of tenant names (value = UUID). Rendering tenant names to an unauthenticated visitor when count > 1 is an accepted product decision for the base repo (the query is bounded + read-only).
- **The show/hide password toggle** is wired in the bundled MODULE script (not an inline `onclick` — the CSP is `default-src 'self'` without `'unsafe-inline'`), with `aria-pressed` + `aria-label` that change when the state changes.
- **Custom select**: the caret is drawn via CSS (`.auth-select::after`, a border trick), not a `data:` URI SVG — staying CSP-safe; the native `<select>` is still used.
- **Card entrance** `@keyframes auth-card-rise` = `transform`-only (translateY), NOT the `.fade-in-up` utility which starts from `opacity:0` (see §Motion — avoid axe contrast flags on main text). Include a local reduced-motion guard.
- **Strict CSP (single-owner)**: `tokens.css`/`motion.css` + the scoped `<style>` are all emitted as external same-origin `<link>`s (`build.inlineStylesheets: "never"`, `astro.config.mjs`); the login script is a bundled module (not `is:inline`); the only `is:inline` `<script src>` is the Cloudflare Turnstile loader, and only when `isTurnstileRequired()` (`src/lib/security/turnstile.ts`).
- **XML documents get their own CSP (Issue #1798).** A response whose `Content-Type` is `application/xml`, `text/xml` or `application/*+xml` (the blog sitemap and feed; never `image/svg+xml`) carries `XML_DOCUMENT_CSP` (`default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`) instead of the page policy, because the browser's built-in XML viewer draws its tree with an inline style and the page policy blocks it. `'unsafe-inline'` exists only on that policy; HTML and JSON keep the page policy, which has none. The choice is made by `documentKindForContentType` in `src/lib/security/security-headers.ts`, still the single CSP owner.
- **i18n**: the strings on these five screens are still literal English. That is a real remaining gap, not a plan waiting on tooling — the catalogues exist (§Internationalization) and `i18n:screens:check` covers `/admin/*` rather than the public auth pages, so nothing measures this. Translating them means adding the sentences to `locales/*.po` and wrapping them; do it in one pass per page, and prefer doing all five together so the wording stays consistent.

### Admin shell (desktop-first, responsive drawer below `--bp-md`)

```text
┌────────────────────────────────────────────────────────────────────┐
│ [☰] [A] AWCMS │ [🔍 Search…        Ctrl K] │ [Tenant] [🌐] [◐] [👤] │
├──────────────────┬─────────────────────────────────────────────────┤
│ ▾ SECTION        │  AWCMS › Section › Screen        ← .admin-       │
│   Module         │  Screen title              [Primary action]      │
│   ▪ Screen       │  One line of description       ← page-actions    │
│   ▪ Screen ◄─────┼──────────────────────────────────── one rule ────│
│ ▾ SECTION        │  ┌───────────────────────────────────────────┐   │
│   ▪ Screen       │  │ Content (list/detail/form)                │   │
│                  │  │ LoadingSkeleton / EmptyState / StateNotice│   │
│ ─────────────    │  └───────────────────────────────────────────┘   │
│ [→] Log out      │                                                  │
│ Version v10.x    │                                                  │
└──────────────────┴─────────────────────────────────────────────────┘
```

**The shell owns the page title** ([ADR-0120](../adr/0120-the-admin-redesign-splits-one-hue-into-three-roles.md)). `AdminLayout.astro` renders the whole `.admin-page-head` band — breadcrumb, `<h1>`, description, and a `page-actions` slot for the screen's own primary button. **A screen must not render its own `<h1>` or its own `<header class="page-header">`.** Before this, all 45 such screens printed their name twice, once from the layout's `title` prop and once from their own heading — and for 20 of them the two were in different languages, because the prop was literal English while the heading went through `t()`.

- `title` (required) is the `<h1>` and the last breadcrumb crumb.
- `description` (optional) or the `page-description` slot fills the line beneath it; the slot exists for the screens whose description contains a link or a `<code>`.
- `breadcrumb` (optional) overrides the middle crumb, which is otherwise **derived** from the composed sidebar — `composeSidebarSections` already knows which entry is current, and asking 45 pages to name their own section would recreate exactly the drift the removed `active` prop caused.

**Sidebar sections collapse** via `<details open>`/`<summary>` — no script, which under this CSP is strictly better, and `<details>` brings the implicit `aria-expanded`, the keyboard behaviour and the disclosure semantics for free. The open state is deliberately **not** remembered: a section that came back collapsed would hide screens from someone who does not know it collapses. Each link carries an icon resolved from `ModuleDescriptor.navigation[].icon`, falling back to a `labelKey`-keyed default table (`sidebar-menu.ts`); path data is a frozen map in `src/lib/ui/admin-icons.ts` and an unknown name renders a neutral dot rather than being echoed into an SVG attribute.

**The command palette** (`Ctrl`/`⌘`+`K`, or the topbar search shell) is a native `<dialog>` opened with `showModal()`. It filters **the nav entries already rendered into the page** — so it structurally cannot surface a screen the sidebar would not, rather than relying on a second permission check staying in sync with the first. No fetch, 1,369 B.

**Desktop collapse**: at ≥1024px the same `#admin-nav-toggle` checkbox that drives the mobile drawer instead collapses the sidebar to zero width, so a dense table can have the full viewport. One control, two behaviours, no script.

**Responsive**: below `--bp-md` (768px), the sidebar turns into an off-canvas drawer — **CSS-only**, driven by a visually hidden but keyboard-focusable checkbox (`#admin-nav-toggle`) whose `<label>` is the topbar hamburger; a second `<label>` is the scrim that closes it on tap. Nothing to be blocked by CSP, and nothing to fail if a bundle does not load. The closed drawer is `visibility: hidden`, which is what takes its links out of the tab order — `transform` alone would leave them focusable behind the page.

**Verified widths (Issue #884)**: `tests/e2e/responsive-360.e2e.ts` loads every static `/admin/*` screen at **360px** (narrowest phone), **640×360** (a 1280×720 desktop at 200% browser zoom — WCAG 2.1 SC 1.4.10 measures reflow in CSS px, and Playwright has no real zoom API, so the equivalent CSS viewport stands in), **768px** (tablet portrait) and **1024px** (where the topbar controls overlap), and asserts the document never scrolls sideways at any of them.

The cost of choosing CSS is stated plainly: there is **no `Esc`-to-close and no focus trap** on this drawer, because both require script. That is acceptable for a nav drawer whose links are all still reachable and whose scrim is a large tap target; it would not be acceptable for a modal that takes input, which is why the command palette is a real `<dialog>` instead. The skip link (`.skip-link`) and `aria-current="page"` on the active link are consistent at both breakpoints. At `--bp-md` and above, the sidebar is static, and the same toggle takes on its desktop-collapse meaning at ≥1024px.

**Tenant badge, not a tenant switcher**: the topbar shows `TenantBadge.astro` — a non-interactive badge (`<div role="status">`) on a single-tenant deployment, NOT a dropdown control that looks active but is `disabled`. The reason: a REAL switcher control may only be rendered when `availableTenants` (a component prop) holds a list computed SERVER-side from real authorization data — showing an interactive control (even a disabled one) without a genuine tenant-switch capability would imply a security capability that does not exist and is not checked anywhere, violating the acceptance criterion "No authorization decision relies on hidden/disabled UI alone".

### Fullscreen operational entry (keyboard-first) — example: warehouse goods receipt

```text
┌───────────────────────────────────────────────────────────┐
│ Staff: <name> · Warehouse: <location> · Sync● · [F1 Help]  │
├──────────────────────────────┬────────────────────────────┤
│ [F2] Search/scan SKU/PO..... │  Receipt lines              │
│ ┌──────────────────────────┐ │  1. SKU-A     x20   received│
│ │ Search results           │ │  2. SKU-B     x5    received│
│ └──────────────────────────┘ │  ------------------------- │
│                              │  Total lines        25     │
│                              │  Variance vs PO       0    │
├──────────────────────────────┴────────────────────────────┤
│ [F4] Qty  [F6] Notes  [F8] Save draft  [F10] Post          │
└───────────────────────────────────────────────────────────┘
```

### Vendor/employee portal (mobile-first)

```text
┌─────────────────────┐
│  Payslip #PR-000123  │
│  Period · July 2026  │
├─────────────────────┤
│  Components ......   │
│  Net total   8.850   │
│  [⬇ Download PDF]    │
│  Consent WA  [switch]│
│  Consent Email[switch]│
└─────────────────────┘
```

## Screen inventory

> **A plan**, not an implementation. The routes, components, and endpoints below are the target architecture for ERP modules that have not been built — they will be updated/refined when the relevant module enters an implementation sprint (see doc `06_github_issues_detail.md`, once written).

| Route                           | Persona         | Purpose                                           | Main components                 | Main API (planned)                                            |
| ------------------------------- | --------------- | ------------------------------------------------- | ------------------------------- | ------------------------------------------------------------- |
| `/login`                        | Everyone        | Authentication                                    | FormField, Button               | `POST /auth/login`                                            |
| `/setup`                        | Initial owner   | Setup wizard                                      | Stepper, FormField              | `GET/POST /setup/*`                                           |
| `/admin`                        | Admin/Owner     | Dashboard                                         | Card, Chart, Table              | `GET /reports/*`                                              |
| `/admin/finance/ledger`         | Finance staff   | Journal entry data table (general ledger)         | DataGrid, SearchBar, Dialog     | `/finance/journal-entries`                                    |
| `/admin/finance/coa`            | Finance staff   | Chart of accounts                                 | Tabs, DataGrid                  | `/finance/accounts`                                           |
| `/admin/inventory/products`     | Admin/Inventory | Product & raw material list/CRUD                  | DataGrid, SearchBar, Dialog     | `/inventory/products`                                         |
| `/admin/inventory/stock`        | Admin/Inventory | Stock adjustment & opening balance                | DataGrid, NumberInput           | `/inventory/stock-adjustment-requests`                        |
| `/admin/warehouse`              | Warehouse       | Transfer, bin, cycle count                        | Tabs, StatusPill                | `/warehouses`, `/warehouse-transfers`                         |
| `/admin/procurement/po`         | Purchasing      | Purchase order form (multi-line) & approval       | FormField, DataGrid, StatusPill | `/procurement/purchase-orders`                                |
| `/admin/manufacturing`          | Production      | Work order, BOM, material consumption             | Tabs, DataGrid                  | `/manufacturing/work-orders`                                  |
| `/admin/hr/payroll`             | HR/Payroll      | Payroll run wizard                                | Stepper, DataGrid, StatusPill   | `/hr/payroll-runs`                                            |
| `/admin/tax`                    | Tax Officer     | Tax invoice, Coretax                              | DataGrid, MaskedText            | `/tax/*`                                                      |
| `/admin/reports`                | Analyst/Owner   | Financial & operational reports                   | Chart, Table                    | `/reports/*`                                                  |
| `/admin/users` + `/admin/roles` | Admin/Owner     | Users & access (two separate screens, not merged) | Table, FormField                | `/users/*`, `/roles/*`, `/permissions`, `/access/assignments` |
| `/admin/sync`                   | Admin/Owner     | Nodes, conflicts, sync queue                      | Table, StatusPill, FormField    | `/sync/nodes`, `/sync/conflicts/*`, `/sync/object-queue/*`    |
| `/admin/logs`                   | Auditor/Admin   | Logs & security                                   | DataGrid, Badge                 | `/logs/*`, `/security/*`                                      |
| `/admin/modules`                | Admin/Owner     | Module list, filter + health                      | DataGrid, StatusPill            | `/modules`, `/modules/{moduleKey}/health`                     |
| `/portal/vendor/{token}`        | Vendor          | PO & payment status                               | Card, Table                     | `/procurement/vendor-portal/*`                                |
| `/portal/employee/{token}`      | Employee        | Payslip & consent                                 | Card, Switch                    | `/hr/payslips/*`                                              |

## Mandatory state pattern

```mermaid
stateDiagram-v2
  [*] --> Loading
  Loading --> Empty: no data
  Loading --> Ready: data present
  Loading --> Error: failed
  Ready --> Submitting: mutation action
  Submitting --> Ready: success (toast)
  Submitting --> Error: failed (safe message)
  Error --> Loading: retry
```

- **Loading**: a skeleton, not an empty spinner, for lists.
- **Empty**: a message + call-to-action (e.g. "No purchase orders yet. Create a new PO").
- **Error**: a user-friendly message (map the standard error codes), without technical details.
- **Optimistic**: operational entry rows (e.g. goods receipt) update instantly; roll back if the server rejects.
- **Offline**: banner + queue; the action is still stored locally (doc 15).
- **Archived/deleted**: the list hides the items by default; a permitted role can open the archive filter, see the `Archived` badge, and run a restore.

## Accessibility (WCAG 2.2 AA)

The admin targets **WCAG 2.2 AA** (owner decision, 2026-11-20), raised from 2.1 AA and aligned with the public pages ([ADR-0166](../adr/0166-public-pages-carry-a-native-reading-preferences-panel-not-a-third-party-accessibility-overlay.md)). This is a design and review target, not a claim that the admin conforms: conformance is a property of the rendered pages, found by automated scans plus manual review. The criteria WCAG 2.2 adds at levels A and AA, and how each is checked here:

| Criterion                                 | Level | What it means for an admin screen                                                                                                                                                         | Checked by                                      |
| ----------------------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| 2.4.11 Focus Not Obscured (Minimum)       | AA    | A focused control is never entirely hidden by sticky chrome (topbar, drawer, `SettingsSaveBar`); give scroll containers a `scroll-padding` that clears the sticky parts                   | manual review                                   |
| 2.5.7 Dragging Movements                  | AA    | Anything done by dragging (reordering, drop zones) also has a single-pointer alternative, such as move up/down buttons                                                                    | manual review                                   |
| 2.5.8 Target Size (Minimum)               | AA    | A pointer target is at least 24 by 24 CSS px, or has enough spacing around it; admin form controls are 38px (see Target size below)                                                       | axe `target-size` (tag `wcag22aa`), plus review |
| 3.2.6 Consistent Help                     | A     | A help mechanism that appears on several screens sits in the same relative place                                                                                                          | manual review                                   |
| 3.3.7 Redundant Entry                     | A     | A multi-step flow does not ask again for information the person already entered in that flow, unless it is essential or for security                                                      | manual review                                   |
| 3.3.8 Accessible Authentication (Minimum) | AA    | Sign-in and MFA steps do not depend on a cognitive function test: password and one-time-code fields allow paste and autofill (`autocomplete` set correctly) and keep the show/hide toggle | manual review                                   |

WCAG 2.2 removes criterion 4.1.1 Parsing, so it is no longer a target. Only `target-size` is automated; the rest need a person, and a screen is not "2.2 AA" because axe is green.

- **1.4.3 Contrast (text)** — at least 4.5:1. Do not check this by eye or by reasoning about the tokens: run `bun run design:token-contrast:check`, which measures a registry of 25 pairs across both themes and is part of `bun run check`. Picking the wrong one of `--color-X` / `-strong` / `-on-soft` is the most-repeated UI defect in this repo's history (Issue #434, PR #720, and twice more in ADR-0120), and every one of those four was written by someone who had read this line.
- **1.4.11 Non-text Contrast (controls)** — 3:1 for the boundary that identifies an operable component. Inputs, selects, textareas and the search shell use `--color-border-strong`; an input's fill differs from the card behind it by 1.03:1, so that border is the only thing saying where the field is. `--color-border` (1.29:1) is for decorative separators only — card edges and table rules — and stays a hairline on purpose.
- Every control is focusable & keyboard-operable; the tab order is logical.
- The focus ring is visible (`--color-focus`); never `outline:none` without a replacement.
- Explicit labels for every input; errors are announced (`aria-live`).
- Dialogs trap focus; `Esc` closes; focus returns to the trigger. Prefer a native `<dialog>` + `showModal()`, which gives all three plus page inertness and the backdrop with no script.
- **Target size.** Touch targets ≥ 44px on the mobile portal and on genuinely touch-first controls (the nav toggle, the drawer links), which say so where they are defined. Admin form controls are **38px** since ADR-0120: WCAG 2.2 AA (2.5.8) asks 24px, this is a pointer-first back-office, and 44px inputs beside 36px buttons made every filter bar look mis-set. That is a deliberate trade, not an oversight — do not "restore" it to 44 without changing the buttons too.
- Do not rely on colour alone for status (add an icon/text).
- Show/hide password toggle: `aria-pressed` + `aria-label` that follow the state, wired via `addEventListener` (not an inline `onclick` — the CSP is `default-src 'self'`). Example: `login.astro` `#password-toggle`.
- Custom controls that hide the native one (e.g. a styled `<select>`): draw the affordance (caret) via CSS `::after`, not a `data:` URI; the native `<select>` is still used so the built-in keyboard + a11y behaviour remains.
- **Scrollable table wrappers are focusable, named regions (Issue #907).** Every `.data-table-scroll` (`overflow-x: auto`) carries `tabindex="0"`, `role="region"` and an accessible name — `aria-labelledby` pointing at the table's `<caption>` (or the nearest visible heading) when one exists, otherwise a translated `aria-label`. Without it a keyboard user cannot scroll a wide table sideways (WCAG 2.1.1; axe `scrollable-region-focusable`). `admin.css` gives the wrapper a visible `:focus-visible` outline from `--color-focus`. `tests/admin-scroll-region-a11y-contract.test.ts` fails CI when a new wrapper lacks any of the three. The axe e2e smoke still runs on an empty tenant, where a table never overflows, so overflow-only violations are caught by that source gate rather than by the browser pass.
- **Automated enforcement (Issue #877).** `bun run design:token-contrast:check` measures the tokens a registered rule declares it renders, which is necessary but not sufficient — an unregistered pairing, an animation mid-transition, or a component-scoped rule that shadows a token pairing is invisible to a pure-CSS check. `tests/e2e/a11y-axe.e2e.ts` closes that gap with `@axe-core/playwright` against a real rendered browser: representative admin routes, in light and dark theme, at 360px and desktop, plus the ADR-0125 `ConfirmDialog`/`ReasonPanel` opened, failing on any `critical`/`serious` WCAG 2.0/2.1/2.2 A+AA violation (the tag set includes `wcag22aa`, which adds axe's `target-size` rule; the other 2.2 criteria are reviewed by hand, see the table above). It is READ_WAVE (`tests/e2e/support/e2e-waves.ts`) and runs in CI's `e2e-smoke` job alongside `responsive-360.e2e.ts`/`admin-screens-render.e2e.ts`. Written against real waves-1–7 markup, it found and this repo fixed five `critical`/`serious` defects the token-contrast registry could not see: `.admin-brand`'s wordmark losing its accessible name below 768px (`display: none` removes an element from accessible-name computation, not only layout), `ReasonPanel`'s reason label being a bare `<span>` with no programmatic association to its textarea, `.reason-panel { display: flex }` applying unconditionally rather than scoped to `[open]` (author-origin CSS overrides the user-agent's native `dialog:not([open]) { display: none }` regardless of `!important`, so a closed panel stayed on-screen), `.admin-logout` using a theme-aware token on the always-dark sidebar background instead of `--color-sidebar-text`, and the dashboard's `.dd-alert` using `--color-danger-strong` as text on `--color-surface` (`color-contrast`, serious, dark theme only: 3.81:1 against 4.5:1), fixed by swapping to `--color-danger` (5.81:1 dark; light unchanged at 4.83:1 since both tokens are `#dc2626` there). See that spec's header comment for the full detail, including why it runs under `reducedMotion: "reduce"` (a genuine transient contrast dip during `.fade-in-up`'s entrance animation is not this smoke's subject).
- **Label in Name (WCAG 2.5.3).** axe-core 4.14 runs `label-content-name-mismatch` (serious) by default, and it found three topbar controls whose `aria-label` replaced visible text it did not contain: `.admin-brand` (name "AWCMS", visible "A AWCMS"), `#theme-toggle` (name "Change colour theme", visible "System"/"Light"/"Dark") and `.admin-account-link` (name "My account", visible role line). The rule for this shell is now: **an interactive element's accessible name comes from its content** — an `sr-only` span carrying the name, visible children `aria-hidden` — and an `aria-label` is used only on a control with no visible text at all. The theme toggle's `sr-only` name carries action plus mode ("Change colour theme: Dark") and `theme-toggle-client.ts` rewrites it on every change, replacing the earlier `aria-description` (ARIA 1.3, not announced by every screen reader); the account link's name carries the visible role line ("My account: owner") so a voice-control user can say what they see. Where an `aria-label` legitimately adds context to a visible verb (`/admin/users`' role-chip "Remove", the booking "Edit" links), it must go through `t()` and **every locale's** translation must keep the visible word verbatim: an untranslated `Remove role {code}` beside a translated "Hapus", and an `id` catalog rendering "Edit {code}" as "Ubah" beside a visible "Sunting", both failed the rule in the Indonesian locale CI renders.

### Public reading-preferences panel (Issue #1369, ADR-0166)

Every public HTML surface — the blog shell (`/blog/**`, `/{locale}/blog/**`), `/search` and the theme preview — carries a floating "Accessibility settings" button (bottom inline-start, 48 px, hidden until the script reveals it) that opens a **non-modal** dialog. It is a set of **display preferences the reader chooses**, not an overlay: it never rewrites content, injects ARIA, loads third-party code or claims conformance, and the pages must meet WCAG 2.2 AA in their own markup.

| Control                                  | Attribute on `<html>`                         | Effect                                                                                                                                                             |
| ---------------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Text size (normal / large / extra large) | `data-a11y-text="large"` or `"x-large"`       | root font size 120 % / 140 %; every public size is `rem`                                                                                                           |
| High contrast                            | `data-a11y-contrast`                          | colour tokens replaced by a palette with at least 7:1 text contrast (black on white; white on black in the dark scheme); not applied under `forced-colors: active` |
| Monochrome                               | `data-a11y-mono`                              | `filter: grayscale(1)` on the **root element** only (a filter on `body` breaks `position: fixed`)                                                                  |
| Dyslexia-friendly text                   | `data-a11y-dyslexia`                          | system sans stack and WCAG 1.4.12 spacing; **no bundled dyslexia font**                                                                                            |
| Underline all links / Highlight links    | `data-a11y-underline` / `data-a11y-highlight` | every `a[href]` underlined / yellow `#ffeb3b` with `#111` text                                                                                                     |
| Reduce motion                            | `data-a11y-motion="reduce"`                   | animation, transition and smooth scroll off                                                                                                                        |

- **Storage:** `localStorage["awcms-a11y"]`, JSON `{"v":1,"text":"normal|large|x-large","contrast":bool,"mono":bool,"dyslexia":bool,"underline":bool,"highlight":bool,"motion":bool}` (`motion: true` means reduce). Nothing is sent to a server, no cookie, no analytics. Unreadable storage or any invalid value means "nothing stored".
- **OS defaults:** with nothing stored, `prefers-contrast: more` and `prefers-reduced-motion: reduce` decide those two settings; they also work with JavaScript off, through the `html:not([data-a11y-ready])` fallbacks in the CSS.
- **Files:** `public/js/a11y-early.js` (classic, blocking, in `<head>`, so a saved choice is applied before first paint; the only owner of the storage contract, exposed as `window.awcmsA11y`), `public/js/a11y-panel.js` (deferred), `public/css/public-a11y.css`. The markup and `<head>` tags come from `src/lib/ui/reading-preferences-panel.ts`, in the page's language (Indonesian by default, English for `en`). All three assets are same-origin, so the CSP is unchanged, and they are `reader` weight in `scripts/client-asset-budget.ts`.
- **Behaviour:** the button has `aria-expanded` / `aria-controls`; focus moves to the dialog heading on open; `Esc` and the close button close it and return focus to the button; a click outside closes it. Switches are native checkboxes with `role="switch"`, labelled and described through `for` / `aria-describedby`. Targets are at least 44 px (the switch row is a full-width label), and the panel scrolls inside itself on a short viewport. It is hidden in print.
- **Colours come from the site's own tokens** (`--color-*`, with literal fallbacks), so the panel follows each theme and the dark scheme; the theme preview layout maps its `--_*` tokens to them.
- **A page that adds a font size in `px` defeats the text-size choice.** Use `rem` (or a token that is).
- **Tests:** `tests/reading-preferences.test.ts` (storage contract run against the shipped script, markup, CSS/script agreement) and `tests/e2e/public-reading-preferences.e2e.ts` (focus, persistence, each effect, axe with the panel open and with every preference on, no horizontal overflow at 360 and 320 px with extra-large text).
- **Not done here, by design:** usability testing with real readers is not run in this upstream repo (no UAT here; owner decision 2026-11-19, ADR-0166 amendment). Each implementing repo that adopts the panel runs it in its own UAT.

## Internationalization (i18n)

> **Status: implemented** ([ADR-0095](../adr/0095-the-interface-speaks-the-readers-language.md)) — a pure `.po` parser with no dependencies, compiled catalogues, `t()`/`tn()`/`tx()`, locale resolution in the middleware, and locale-aware formatters. This banner previously read "not yet implemented in this repo" and named an `i18n/` directory that has never existed; it aged in the opposite direction for long enough that the paragraphs below still describe a pipeline that was designed and then built differently. **Trust the script names in `package.json` over any prose here.**

i18n uses **two separate layers** according to the source of the text:

**1. Static UI strings** (application chrome: labels, buttons, titles, error messages, navigation) → **gettext `.po` catalogue files in `locales/`**, bundled with the application, not in the database. One file per locale (`en.po`, `id.po`); there is **no `.pot` template** and no extraction step. The **msgid is the English source string itself** (`t("Skip to main content")`), not a `namespace.key` — so an untranslated locale degrades to readable English rather than to `auth.login.submit`, and a reviewer reads the sentence in the diff. Every UI string goes through `t()` / `tn()` (plural) / `tx()` (context).

**2. User-entered data** (content typed by users that must appear in multiple languages, e.g. product descriptions/approval notes) → stored **in the database for every active locale** (one value per active language), **not** in `.po`. The per-language storage pattern will be documented in `docs/awcms/04_erd_data_dictionary.md` §Multi-language content (once written). `.po` is only for the developers' static text, the DB is for dynamic user content.

- **Minimum locales**: **en** and **id** (the architecture is ready for ms/ar — the `default_locale` column stays free `text`, not an `enum`/`CHECK`, so ms/ar can be added without a schema migration; the UI only shows locales that actually have a catalogue). **Default = `en`** (`awcms_tenants.default_locale`).
- **Locale resolution**: the `awcms_locale` cookie (set by the language switcher) → the tenant's `default_locale` → fallback `en`. Resolved in `src/middleware.ts` **before** any `/admin/*` page renders — not inside the layout, because a page's frontmatter runs before the frontmatter of the layout that wraps it.
- **Cookie, not localStorage**: unlike the theme toggle (pure CSS, which can be "fixed up" on the client before paint), the locale changes text that has already been SSR-rendered — the server must know the locale **before** rendering, and only a cookie is sent along with the request.
- **The language switcher** (`LanguageSwitcher.astro`) shows a **flag icon** per language + that language's own native name, not translated into the active locale (e.g. 🇬🇧 English, 🇮🇩 Bahasa Indonesia); choosing one sets the cookie and then does a full reload (not an instant swap like the theme).
- **Error messages, and the seam that is still open.** There is no `src/lib/i18n/error-messages.ts` and no injected `{code: message}` map — an earlier revision of this document described both as if they existed. What screens actually do is map `errorCode` to text **per screen**, inline (`blog-ads.astro`, `blog-homepage.astro`), which means the same code can read differently on two screens and a new code is easy to leave unhandled. The catalogue itself is a server module, so client code genuinely cannot reach it; the pattern that works today is the one `AdminLayout` uses for its own script — pass the translated string down as a `data-*` attribute. A central map is worth building; do not describe it as built.
- **Local formatting**: numbers/currency (IDR + locale-appropriate thousands separators) and dates (`Asia/Jakarta`, `Intl.DateTimeFormat`/`NumberFormat`) are locale-aware — `src/lib/i18n/format.ts`.

### Compilation, coverage, and the two gates

The catalogues are **hand-maintained and machine-verified** — the reverse of the extraction pipeline this section used to describe. `bun run i18n:compile` turns each `locales/*.po` into a `src/lib/i18n/catalogs/*.generated.ts` that the server imports; nothing parses `.po` at request time.

**Adding a new UI string:**

1. Use `t("The English sentence")` — or `tn()` for a count, `tx()` when the same English word needs two translations by context.
2. Add the `msgid`/`msgstr` pair to `locales/en.po` **and** `locales/id.po`. There is nothing to extract; the gate below is what tells you if you forgot.
3. Run `bun run i18n:compile` and commit the regenerated `catalogs/*.generated.ts` alongside the `.po` files.

**Two gates, deliberately separate** ([ADR-0095](../adr/0095-the-interface-speaks-the-readers-language.md)):

- `bun run i18n:catalog:check` — **consistency.** Recompiles every `.po` and compares bytes (so a `.generated.ts` cannot drift from its source); asserts every msgid the code asks for is declared; checks each catalogue's `nplurals` against the code's plural table; checks placeholder parity between msgid and msgstr; and reports the still-untranslated `id` count against a ledger that **may only shrink**.
- `bun run i18n:screens:check` — **coverage.** Finds admin screens still rendering literal English text nodes, against its own shrink-only ledger of named screens. A new screen cannot join a list that never grows.

Fusing the two would produce a gate that is green while every answer it gives is wrong; both scripts' headers say so at length.

What the coverage gate deliberately does **not** scan: attributes. `aria-label="Close"` needs translating just as much, but `class="admin-card"` looks identical to the scanner, and a gate that reports class names trains its readers to ignore it. So a screen that passes may still have an untranslated `placeholder` or `aria-label` — check those by hand.

### No raw enums, and `data-label` is translated (Issue #861, item 4 of #854)

A closed enum/status value (`request.status`, `post.visibility`, a `<select>`
option built from the literal value set) is **never** rendered as raw text —
`<td>{request.status}</td>` reads as an untranslated fallback in every
non-English locale, because the DB value (`pending_approval`) is not English
prose `t()` can translate. Render a translated label via `t()` instead, and
keep the raw value in a `data-*` attribute (`data-status={request.status}`)
so tests/CSS/JS keep a stable hook that does not change with the locale:

```astro
<td data-label={t("Status")} data-status={request.status}>
  {REQUEST_STATUS_LABEL[request.status]}
</td>
```

**Where the label map lives** is a decision made once, not per screen:

- The **same enum rendered on 2+ admin screens** gets **one shared helper**,
  co-located in the owning module or under `src/lib/i18n/labels/<domain>.ts`
  (e.g. `src/lib/i18n/labels/blog-content.ts` for `BlogContentStatus`, shared
  by `blog.astro` and `blog-pages.astro`; `audit-severity.ts` for the
  `info`/`warning`/`critical` severity shared by `audit-trail.astro` and
  `omes/audit.astro`). Sharing here is not merely DRY — it is what stops the
  two screens' labels drifting apart the way their pre-existing
  `STATUS_VARIANT`/`severityVariant` badge-colour helpers had already
  drifted into duplicates.
- A **one-off enum** (rendered on exactly one screen) gets a **local map at
  the render site**, in the page's frontmatter.
- Either way, the map is a TypeScript `Record<Enum, string>` **exhaustive
  over the enum type** — a new enum member fails typecheck until it is given
  a label, the same guarantee `STATUS_VARIANT`-style badge-colour maps never
  had. Where the underlying column is a plain `text` with no exported TS
  union (most of this repo's status columns predate one), declare the union
  locally in the label module/helper instead of widening to `Record<string,
string>` — see `src/lib/i18n/labels/audit-severity.ts` and
  `src/lib/i18n/labels/omes-enrollment.ts` for the pattern.
- **Unknown values must fall back to the raw value** — never crash, never
  render blank. A label map is read with `??`/a type guard, not indexed
  unchecked.
- A client `<script>` that re-renders status text into the DOM after a fetch
  (e.g. a polling activity stream) needs the SAME translated labels as the
  SSR render — pass them down as a `data-*` JSON attribute the same way
  `AdminLayout`'s own script receives translated strings (see
  `src/pages/admin/omes/orkestrasi-langsung.astro`'s `data-state-labels`),
  rather than leaving the client-rendered copy untranslated while the SSR
  copy is not.

**`data-label` on a stacked table** (`admin.css`'s `.data-table--stack td::before
{ content: attr(data-label); }`, which shows the column name on phones)
follows the same rule: never a literal English string, always
`data-label={t("…")}` reusing the exact msgid of that column's `<th>` — no new
msgid is needed where the header is already translated. This applies to `<td>`
and `<th>` cells specifically (the mechanism the CSS actually implements);
`data-label` also appears, unrelated, on a few media-picker `<button>`s as a
generic "id of the element to update" attribute consumed by
`src/lib/ui/media-picker-client.ts` — that is a different, coincidentally
same-named attribute, not a display label, and is out of scope for this rule.

`tests/admin-i18n-labels.test.ts` gates both halves: it fails on any literal
`data-label="…"` on a `<td`/`<th` in `src/pages/admin/**`, and it pins the
shared label helpers' exhaustiveness (every known enum value must translate
away from its raw form; an unrecognised value must fall back to it).

**Plural forms are implemented**, not deferred: `tn()` plus a `PLURAL_FORM_COUNT` table in `src/lib/i18n/locales.ts`. Indonesian declares `nplurals=1` because it does not inflect for number; the `plural=` expression in a `.po` header is read to be **verified, never evaluated**.

```mermaid
flowchart LR
  subgraph Static
    PO[locales/en.po · id.po] --> Gen["i18n:compile → catalogs/*.generated.ts"]
    Gen --> T["t / tn / tx"]
  end
  subgraph Content
    DB[(DB per active locale)] --> Pick[Pick the active locale value]
  end
  Cookie[Cookie awcms_locale] --> Mid[middleware.ts]
  Tenant[tenant default_locale] --> Mid
  Mid --> Loc[Effective locale]
  Loc --> T
  Loc --> Pick
  T --> Render[Render component]
  Pick --> Render
  Render --> Fmt[Number/date/currency formatter]
```

## Operational entry keyboard map (example: warehouse goods receipt)

| Shortcut | Function                           |
| -------- | ---------------------------------- |
| F1       | Help/shortcuts                     |
| F2       | Focus SKU/PO search/scan           |
| F4       | Change the selected row's quantity |
| F6       | Notes/variance (per permission)    |
| F8       | Save draft                         |
| F10      | Post                               |
| Enter    | Add the selected row               |
| ↑/↓      | Navigate results/row list          |
| Esc      | Close dialog                       |

## UI/UX acceptance criteria

- Design tokens installed & light/dark/system theming with no flash.
- Base components available with loading/disabled/error states.
- The admin shell, the fullscreen operational entry screen, and the external portal render according to the layouts.
- Every list/detail has a loading/empty/error state.
- Navigation is permission-filtered; the endpoints stay protected by ABAC.
- The operational entry screen can be fully operated via keyboard.
- Contrast & focus meet AA — **demonstrated by `bun run design:token-contrast:check` passing**, plus an axe pass in a real browser for anything the token registry cannot see (opacity, gradients, images behind text). A pairing added to CSS with no line in that registry is not measured; adding the line is part of adding the rule.
- No screen renders its own `<h1>`; the title, description and primary action go through `AdminLayout`'s header band and its `page-actions` slot.
- All strings go through i18n; numbers/currency/dates are locally formatted.
- Sensitive data is displayed masked according to role.
- Soft-deleted resources do not appear in the default list/search; the archive filter and restore only appear when the effective permissions allow it.

## Client asset budget: per-module allowance (Issue #1461)

`build:asset-budget:check` judges the APP audience (admin, auth, landing) against `APP_BUDGET_BYTES` **plus** the `clientAssetAllowance` the registered modules declare on their descriptors (module contract `4.11.0`):

```ts
clientAssetAllowance: {
  appBytes: 5_360,
  reason: "Source-management screen script: create, edit, pause, rotate ... (#1477)."
}
```

A module that ships a screen script declares its own room here instead of editing the central figure, so parallel branches no longer collide on one number. An allowance only ever **adds** room, only for the APP audience, and under central ceilings a descriptor cannot move: at most `MODULE_ASSET_ALLOWANCE_CEILING_BYTES` per module and `TOTAL_MODULE_ASSET_ALLOWANCE_CEILING_BYTES` summed. A non-integer figure, an over-ceiling figure or a missing reason fails the gate and counts for nothing; when the sum is over the ceiling none of the allowances count. The READER, FONT and per-file budgets are not affected. A deployment that declares nothing is judged by the central budget alone.
