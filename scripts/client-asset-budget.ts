/**
 * client-asset-budget.ts — `bun run build:asset-budget:check`.
 *
 * Closes gap C6 of `docs/awcms/standar-performa-dan-keamanan.md` §9: the repo
 * had no budget on what the browser must download. Runs AFTER `astro build`
 * (the `build` target chains it) and fails when `dist/client` outgrows the
 * budgets below. Pure filesystem arithmetic — no database, no network.
 *
 * ## Why gate this today
 *
 * Measured on 2026-08-05, `dist/client` is 139,048 bytes across 45 files —
 * 35 JS files (77,449 B) and 10 CSS files (61,599 B); the largest single file
 * is `css/public-content.css` at 16,800 B. That is the cheapest moment a
 * budget will ever have: every later moment starts from a bigger baseline and
 * a budget written then would ratify whatever had already accreted. Client
 * weight grows one island at a time and no test notices; the symptom arrives
 * as "the public pages feel slow" long after the import that caused it.
 *
 * ## The budgets, derived from that measurement
 *
 * The original single ceiling (`TOTAL_BUDGET_BYTES` = 180,000 — baseline
 * 139,048 B + ~29% headroom) was split by ADR-0101 into one budget per
 * audience, `READER_BUDGET_BYTES` and `APP_BUDGET_BYTES`; see the section on
 * the split below for the measurement that forced it. Both still catch slow
 * accretion, now without one surface's growth hiding inside the other's.
 *
 * - `PER_FILE_BUDGET_BYTES` = 21,000 — largest file 16,800 B + 25%. Catches
 *   the other failure mode: one island importing a charting/date/editor
 *   dependency and shipping it as a single 200 KB chunk, which a generous
 *   total budget alone would absorb for a while and then blame on the NEXT
 *   change.
 *
 * Raising a budget is allowed — deliberately. The constant lives here so the
 * raise is a reviewed diff, and the reviewer's question is written down: what
 * feature bought this weight, and was it re-measured (`du -sb dist/client`)
 * rather than bumped until green?
 *
 * ## The first time that question was asked, the answer was no (Issue #552)
 *
 * On 2026-08-13 five admin screens landed in one day and the total reached
 * 176,670 B — 3,330 B of headroom, about two more screens. The budget had done
 * exactly what it exists to do, and the tempting fix was to raise it.
 *
 * It was not raised. The measurement said why: per-page script chunks were
 * 98,379 B across 43 files sharing 1,039 B between them, because every screen
 * hand-wrote the same lock/send/reload/report lifecycle. Moving that lifecycle
 * into `src/lib/ui/admin-form-client.ts` and converting all 36 screens took the
 * total to 153,970 B — 26,030 B of headroom, from a change that shipped no
 * less behaviour. A raise would have bought the same headroom by deleting the
 * question.
 *
 * That is the precedent this constant is meant to force, and it is recorded
 * here rather than in a commit message because the next person to hit the
 * ceiling reads this file, not the log.
 *
 * ## Why nothing is excluded
 *
 * Content images never pass through the build — they live in R2 via
 * `media_library`. A pre-emptive exclusion class (e.g. "images don't count")
 * would be a blind spot with no current benefit: if image files ever appear in
 * `dist/client`, that is exactly the growth this gate exists to surface, and
 * the right response is a deliberate exclusion recorded here, not a silent one.
 *
 * **This section used to end "and no fonts are shipped". ADR-0120 shipped
 * five.** It is recorded here rather than quietly amended because that sentence
 * is the kind of claim this file elsewhere calls "an assertion nothing
 * re-checks". Fonts were NOT given the silent exclusion the paragraph warns
 * against: they are a third audience with their own ceiling
 * (`FONT_BUDGET_BYTES`), for reasons set out there. Nothing is excluded from
 * measurement; one thing is measured against its own number.
 *
 * ## Why a missing or empty `dist/client` FAILS
 *
 * A gate that passes when its input is absent is the "green while wrong"
 * failure mode this repo has recorded more than once. No `dist/client` means
 * the build has not run — the fix is `bun run build`, and the message says so.
 * An EMPTY `dist/client` fails for the same reason: the build always emits
 * CSS for the admin screens, so zero files means this script is measuring the
 * wrong directory or the build broke, never that the client got lighter.
 */
import { readdir, stat } from "node:fs/promises";
import path from "node:path";

import { listModules } from "../src/modules";
import type { ModuleClientAssetAllowance } from "../src/modules/_shared/module-contract";
import {
  BRAND_OVERRIDE_FILE,
  parseBrandOverride,
  renderBrandOverrideCss
} from "../src/lib/ui/brand-token-override";

const CLIENT_DIST = "dist/client";

/**
 * Which audience downloads each `public/` file — the ONLY assets a public
 * content page loads (ADR-0101).
 *
 * Everything under `_astro/` is Astro build output for `.astro` pages, and
 * every one of those pages is admin, auth, the landing page, or the theming
 * preview — so `_astro/*` is classified `app` structurally, with no list to
 * maintain. `public/` is copied through verbatim and has no such structure, so
 * its files are declared here.
 *
 * **This registry is a GATE, not documentation.** A file in `public/` that is
 * not declared fails the check, and a declaration whose file is gone fails it
 * too. That is deliberate: `src/lib/security/security-headers.ts` carried the
 * sentence "`public/` holds exactly two files" while `public/` held three,
 * because nothing forced the enumeration to stay true. An assertion nothing
 * re-checks is a claim, and this one had already decayed.
 */
export const PUBLIC_ASSET_AUDIENCE: Readonly<
  Record<string, "reader" | "app" | "font">
> = Object.freeze({
  // Linked by the shell in `blog-content/domain/public-page-rendering.ts`
  // (`PUBLIC_CONTENT_STYLESHEET_HREF`) — every public article, page and index.
  "css/public-content.css": "reader",
  // Linked by `src/pages/blog/[tenantCode]/[slug].ts`
  // (`NEWS_SHARE_CLIENT_SCRIPT_SRC`) — the share annotator on article pages.
  "js/news-share.js": "reader",
  // Linked by `src/lib/ui/reading-preferences-panel.ts`
  // (`renderReadingPreferencesHead`) from every public surface — the blog
  // shell, `/search` and the theme preview (Issue #1369, ADR-0166): the
  // reader's own display preferences. Early-apply script (blocking, in
  // <head>), panel script (deferred) and their stylesheet.
  "js/a11y-early.js": "reader",
  "js/a11y-panel.js": "reader",
  "css/public-a11y.css": "reader",
  // Registered by `src/lib/ui/push-subscription-client.ts`, reached from the
  // `/admin/push-notifications` console. A reader never fetches it.
  "push-sw.js": "app",
  // GENERATED by `bun run build:preview-overlay` from
  // `src/lib/ui/blog-preview-overlay.ts`; linked by
  // `blog-content/domain/preview-overlay.ts`'s
  // `PREVIEW_OVERLAY_SCRIPT_SRC` on `/admin/blog/{id}/preview` only
  // (Issue #592). It lives in `public/` rather than `_astro/` because that
  // route is an `APIRoute`, and Astro bundles `<script>` only for `.astro`
  // components — not because a reader loads it. A reader never does.
  "js/blog-preview-overlay.js": "app",
  // Issue #1105 -- installable-admin icons, GENERATED by
  // `bun run pwa:icons:generate` and referenced only by
  // `src/lib/pwa/web-app-manifest.ts` (manifest + apple-touch-icon in the admin
  // shell's `<head>`). A reader never fetches them.
  "icons/icon-192.png": "app",
  "icons/icon-512.png": "app",
  "icons/icon-maskable-512.png": "app",
  "icons/apple-touch-icon.png": "app",

  /*
   * ADR-0120 — the self-hosted typeface, `font` audience.
   *
   * All five are `@font-face` sources in `src/styles/tokens.css`, which is
   * imported by `AdminLayout` and the auth/landing pages ONLY. A public
   * content page renders through `public-page-rendering.ts` and links
   * `css/public-content.css`, which has no `@font-face` at all — so a reader
   * downloads none of these, and the reader budget is untouched.
   *
   * They are `font` rather than `app` because the app budget measures a
   * different thing; see `FONT_BUDGET_BYTES` for why folding them in would
   * have destroyed it.
   *
   * The `-ext` pair is `unicode-range`-gated: a page with no Latin-Extended
   * character never requests them. They are still counted here, because this
   * gate measures BYTES SHIPPED, and a conditional download is still a file
   * we chose to ship and must keep bounded.
   */
  "fonts/public-sans-latin.woff2": "font",
  "fonts/public-sans-latin-ext.woff2": "font",
  "fonts/public-sans-italic-latin.woff2": "font",
  "fonts/jetbrains-mono-latin.woff2": "font",
  "fonts/jetbrains-mono-latin-ext.woff2": "font"
});

/**
 * What a READER downloads: 21,415 B measured 2026-08-20, budget 24,000.
 *
 * Deliberately tight. This is the number the original budget's premise — "the
 * public pages feel slow" — was always about, and 2,585 B of headroom is about
 * one more small script. It should be hard to grow this without saying why.
 *
 * **Raised to 39,000 for the reading-preferences panel (Issue #1369,
 * ADR-0166), and the gate's own question — which reader-visible feature bought
 * the weight, and was it re-measured — has a direct answer.** Measured on a
 * clean build:
 *
 * ```
 * main                         21,415 B
 * + js/a11y-early.js            3,246 B   (blocking, <head>: storage contract + apply)
 * + js/a11y-panel.js            2,394 B   (deferred: wires the dialog)
 * + css/public-a11y.css        10,840 B   (preferences + panel; 3,054 B gzipped)
 * + public-content.css            ~+0 B   (px font tokens became rem)
 * after                        38,388 B   (delta 16,973 B; ~5.2 kB gzipped)
 * ```
 *
 * The three files are the whole feature: no dependency, no framework, no font
 * (a "dyslexia font" was rejected, ADR-0166). The panel's HTML is rendered into
 * the page by the server and is not counted here. 39,000 is measured + ~1.6%,
 * deliberately tight for the reason above. Later minification of these three
 * files is the known way to win some of it back and is recorded as a follow-up
 * rather than done here, because a generated, version-pinned bundle is a
 * separate decision (ADR-0166 §Alternatives).
 *
 * This is above `PER_FILE_BUDGET_BYTES` (27,000), which ADR-0101 had kept above
 * the reader budget so the surface budget always fired first. The per-file rule
 * is therefore now reachable on the reader surface as well: one file over 27,000
 * B fails on its own, before the surface total is reached. That is the stricter
 * direction, so the ordering test was replaced by one asserting the two rules
 * are independent and both positive.
 */
export const READER_BUDGET_BYTES = 39_000;

/**
 * What the APP surface downloads (admin, auth, landing, theming preview):
 * 165,274 B measured 2026-08-20, budget 172,000 (~4%).
 *
 * This inherits the accretion history below — it is the old total minus the
 * reader assets, and it keeps the old total's job of catching slow growth one
 * admin screen at a time.
 *
 * Its immediate predecessor was `TOTAL_BUDGET_BYTES` = 192,000, **raised on 19
 * August 2026 for the Portable Text block editor (ADR-0100, Issue #589), and
 * the measurement was the argument.**
 *
 * Measured on clean builds. That used to be a manual `rm -rf dist &&` that this
 * docblock told the reader not to skip — and the instruction was ignored twice,
 * once here (a 2,493 B admin screen first reported as 82 B) and again on 22
 * August 2026, when a phantom 425 B "saving" sent a whole PR down the wrong
 * road. A gate that documents its own hazard is a gate that will mislead
 * somebody a third time, so `bun run build` now runs `build:clean` first and
 * the number cannot come from a tree the current build did not produce:
 *
 * ```
 * main                                     181,418 B
 * + the block editor                       186,689 B   (delta 5,271 B)
 * ```
 *
 * **5,271 B for a rich-text editor** — 3,942 B of client script and 1,329 B of
 * CSS. That number is the whole decision record for Issue #589. The alternative
 * on the table was TipTap + ProseMirror, roughly 150-250 kB across ~20
 * transitive packages, which would have broken the 27,000 B per-file cap about
 * tenfold and roughly doubled this total, in a repo that ships exactly TWO
 * runtime dependencies.
 *
 * It is that small because the vocabulary is CLOSED (ADR-0100): three
 * decorators, one annotation, eight block styles, two list kinds. A general
 * editing framework is large because it must handle a vocabulary nobody has
 * enumerated; this one does not, so it does not need one.
 *
 * ## History worth keeping, because two earlier numbers here were wrong
 *
 * 180,000 -> briefly 190,000 -> back to 180,000 -> 184,000 -> 192,000.
 *
 * The 190,000 raise rested on `main` measuring 181,336 B against a 180,000 B
 * ceiling — true when measured, and then astro 7.2.0 -> 7.2.3 shed 2,411 B of
 * its own output and put `main` back under. It was reverted rather than kept: a
 * budget raised past a breach that has since healed has stopped measuring
 * anything. 184,000 followed a real 2,493 B admin screen (first reported as
 * 82 B, measured against a stale `dist`).
 *
 * ## A hypothesis worth not re-testing (Issue #590)
 *
 * The hypothesis that `_astro/error-log.*.css` (24,909 B, the largest file) is
 * bloated by duplicating `admin-screens.css` is **DISPROVED**. That chunk is
 * `src/styles/admin.css` (37,596 B of source), the AdminLayout stylesheet; it
 * carries `.admin-shell`/`.skip-link` while `_astro/admin-screens.*.css`
 * separately carries `.page-header`/`.admin-section-title`. They share nothing.
 * It is merely NAMED after `error-log` because Vite names a shared CSS chunk
 * after one of its JS importers.
 *
 * ## The split this file now enforces (Issue #590, ADR-0101)
 *
 * A single conflated ceiling was measuring the wrong thing. Attribution from
 * Astro's own SSR route manifest (`dist/server/entry.mjs`, not from file
 * names) on 2026-08-20:
 *
 * ```
 * reader  (public content pages)   21,415 B   css/public-content.css + js/news-share.js
 * app     (admin, auth, landing)  165,274 B   every _astro/* chunk + push-sw.js
 * ```
 *
 * **The decisive fact: a public content page loads ZERO `_astro` assets.**
 * Those pages are not Astro components — `src/pages/blog/`, `[...path].ts`,
 * the feeds and the sitemaps are `.ts` routes that emit their own shell via
 * `public-page-rendering.ts`, linking two absolute paths out of `public/`. The
 * only non-admin routes carrying `styles` in the manifest are `/`, the five
 * auth pages, and `/theming/preview/[token]`.
 *
 * So reader weight was 11% of a number dominated by admin, which made it
 * effectively unmeasured: a 5,000 B reader-facing regression is a **23%**
 * increase in what a reader downloads — exactly the premise this budget was
 * built on — and it passed silently under a 192,000 B ceiling.
 *
 * An earlier revision of this comment said "roughly 40% of the total is
 * admin-only". That was wrong in the other direction: admin-reachable is ~73%
 * once page scripts are counted. Both numbers were guesses at a split nobody
 * had measured; the two budgets below are measured.
 */
/**
 * **Raised to 178,000 on 20 August 2026 for the Issue #595 authoring surface,
 * and the gate's own question was answered first.**
 *
 * The failure message asks whether the growth is per-screen duplication, the
 * way Issue #552's was — 43 screens hand-copying one lifecycle, which a shared
 * module recovered 22,700 B from. It is not. Three features bought it, each
 * shipping behaviour that did not exist:
 *
 * ```
 * after ADR-0101                     165,274 B
 * + media upload UI      (#610)      169,128 B   (+3,854)
 * + article SEO fields   (#611)      169,417 B   (+  289)
 * + featured-image picker(#612)      173,050 B   (+3,633)
 * ```
 *
 * The picker is a shared module (`lib/ui/media-picker-client.ts`) imported by
 * one screen today and by ad inventory (#594) next, so its bytes are paid once
 * rather than per screen — the shape #552 established, applied before the
 * second consumer exists rather than after.
 *
 * 178,000 is measured + ~2.9%. Deliberately not the ~4% the previous value
 * carried: the reader budget is where the tight constraint belongs, but the
 * admin surface has now grown three times in one working day, and a wider
 * margin here would buy silence rather than room.
 */
/**
 * **Raised to 185,000 on 21 August 2026 for `/admin/site-profile` (Issue #596,
 * ADR-0102), and the gate's question was answered with a change rather than an
 * argument.**
 *
 * It fired at 181,626 B and asked whether the growth was per-screen
 * duplication. **Part of it was.** `/admin/site-profile` is the second screen
 * to need the media picker, and its wiring had been hand-copied from
 * `/admin/blog` — the exact Issue #552 shape, caught this time BEFORE it
 * landed rather than 43 screens later. Extracting `wireMediaPickers` into
 * `lib/ui/media-picker-client.ts` gave back 1,444 B:
 *
 * ```
 * with the copy                      181,626 B
 * after extracting wireMediaPickers  180,182 B   (-1,444)
 * ```
 *
 * What remains is a genuinely new screen — a form with nine fields, a
 * repeating social-links builder, and two media choosers — shipping behaviour
 * that did not exist. 185,000 is measured + ~2.7%.
 *
 * **Raised to 186,000 on 21 August 2026 for the usage-rights editor on
 * `/admin/media` (Issue #615), after asking the gate's question and getting a
 * different answer this time.**
 *
 * It fired at 185,095 B — 95 over. The growth is 649 B, all of it in
 * `media.astro`'s own island:
 *
 * ```
 * media.astro island, before   5,360 B
 * media.astro island, after    6,009 B   (+649)
 * ```
 *
 * Checked for the Issue #552 shape and it is not there: the editor reuses
 * `messageBox`, `mutateAndReload`, `sendJson` and `inputValue` from
 * `lib/ui/admin-form-client.ts`, and its own code is one submit handler. The
 * form itself is SERVER-rendered from `?rights=<id>` precisely so the page
 * ships no client code for populating fields from row data — the cheaper of the
 * two designs was already taken.
 *
 * So this is a genuine addition: a newsroom could not record who took a
 * photograph at all, and now can. 186,000 is measured + ~0.5%, deliberately
 * tight — a wider margin here would buy silence rather than room, which is the
 * reason the previous raise gave for staying close to the measurement.
 *
 * **Raised to 192,000 on 21 August 2026 for the editor preview's in-place
 * editing overlay (Issue #592), and the gate's question has an unusually direct
 * answer this time.**
 *
 * Measured on clean builds (`rm -rf dist && bun run build`):
 *
 * ```
 * main                                     185,690 B
 * + js/blog-preview-overlay.js             191,299 B   (delta 5,609 B)
 * ```
 *
 * The delta is the new file EXACTLY — no `_astro` chunk moved by a byte, which
 * is the check that the overlay did not quietly pull anything into the admin
 * screens' bundles.
 *
 * The failure message asks whether the growth is per-screen duplication, the
 * Issue #552 shape. It is the opposite: this bundle exists BECAUSE the
 * alternative was duplication. `preview.ts` is an `APIRoute`, Astro bundles
 * `<script>` only for `.astro` components, and hand-writing the overlay into
 * `public/js/` the way `news-share.js` is written would have meant a second,
 * untyped copy of the block <-> Portable Text conversion
 * `lib/ui/portable-text-editor.ts` owns. `bun run build:preview-overlay` buys
 * one definition, typechecked, for 5,609 B.
 *
 * For scale, the whole Portable Text block editor cost 5,271 B (see the ADR-0100
 * entry above), and tree-shaking is doing its job here: `admin-form-client.ts`
 * contributes `sendJson` and nothing else, and neither renderer is in the file —
 * after a save the page RELOADS, so the server stays the only renderer.
 *
 * 192,000 is measured + ~0.4%, the same deliberately tight margin the last two
 * raises argued for.
 *
 * ## 193,500 (2026-08-25) — `/admin/access-policies`
 *
 * The DSL policy screen's own handler: parse role codes, POST the simulation,
 * render the decision. **767 B**, which was very nearly the whole 724 B
 * overage on its own.
 *
 * The failure message asks whether the growth is per-screen duplication, and
 * the answer was checked rather than assumed. The built chunk opens
 * `import{c as e,d as t,…}from"./admin-form-client.dRVcYtE0.js"` — it REFERENCES
 * the shared 2,321 B helper chunk instead of inlining a copy, which is what the
 * 767 B figure is evidence of: an inlined lifecycle would have made this chunk
 * several kB, the Issue #552 shape. For scale it is the smallest admin script
 * in the build (`approvals` is 2,926 B, `business-scope` 3,563 B, `blog`
 * 12,686 B).
 *
 * So this is a new screen paying its own way, not accretion. 193,500 is
 * measured + ~0.4%, holding the same tight margin rather than buying room for
 * the next one.
 */
/**
 * **Raised to 218,000 on 2 September 2026 for the admin redesign (ADR-0120),
 * and the gate's question was answered with a measurement rather than a
 * shrug.**
 *
 * The failure message asks whether the growth is per-screen duplication — the
 * Issue #552 shape. It is measurably the opposite. Both builds clean, both on
 * this machine, `dist/client/_astro` split by kind:
 *
 * ```
 *                    JS          CSS         app total
 * main            119,403      61,283         192,724
 * redesign        120,772      80,749         213,559
 * delta            +1,369     +19,466         +20,835
 * ```
 *
 * **JS moved 1,369 B, and that is the entire command palette** — a `<dialog>`,
 * a filter over links already in the page, and the Cmd/Ctrl+K handler. It is
 * that small because the palette does not fetch: `AdminLayout` renders the nav
 * entries the caller may already see, and the script only shows and hides them
 * (see `src/lib/ui/admin-command-palette.ts` for why that also settles the
 * permission question structurally).
 *
 * The 19,466 B of CSS is the design system, and every byte of it is in the two
 * stylesheets EVERY admin screen already loads:
 *
 * ```
 * _astro/AdminLayout.css   24,909 -> 39,990   (+15,081)  admin.css
 * _astro/admin-screens.css  9,111 ->  9,889   (+  778)
 * _astro/motion.css         6,570 ->  8,952   (+2,382)   chunk rebalancing
 * auth.css -> AuthBrandPanel 5,633 ->  6,872  (+1,239)   split login panel
 * ```
 *
 * Per-screen weight went DOWN, not up: 45 screens each stopped rendering their
 * own `<header class="page-header">` with an `<h1>` and a description, because
 * the shell renders that band now.
 *
 * ## The next lever, recorded so it is not rediscovered
 *
 * The admin has SIX card-ish classes — `.admin-card`, `.admin-panel`,
 * `.admin-frame`, `.dashboard-card`, `.stat-card`, `.kpi` — and at least three
 * of them are the same object under different names (`.admin-card` and
 * `.admin-panel` are both "a padded surface with a border and a shadow").
 * Consolidating them is worth low thousands of bytes and, more importantly, one
 * fewer decision per screen. It was NOT done here because it touches all 48
 * screens' markup and this change already touches 45; doing both at once would
 * make the diff unreviewable.
 *
 * 218,000 is measured + ~2.1%, holding the tight margin the raises above
 * established — a wider one would buy silence rather than room.
 *
 * **Raised to 226,000 on 21 September 2026 for the admin chrome restyle
 * (awcms-one#170).** The addition is the dark sidebar rail's own tokens/rules
 * plus eight new shared primitives (`.admin-stat-card`, `.admin-status-pill`,
 * `.admin-segmented`, `.admin-bulk-bar`, `.admin-two-pane`, `.admin-toggle`,
 * `.admin-timeline`, `.admin-media-grid`) in `admin.css` — vocabulary no
 * screen renders yet, added once so the next screen that needs one of these
 * does not hand-roll a sixth variant, per the same reasoning the 218,000 raise
 * above already accepted for this file. Measured clean build: 221,626 B.
 * 226,000 is measured + ~2%, the same tight margin as the raise above.
 *
 * **Raised to 229,500 on 27 September 2026 for the OMES Control Center design
 * system (ahliweb/omes#246 part 1/3, this repo's `/admin/omes/*` screens
 * only).** The addition is one new stylesheet,
 * `src/styles/omes-control-center.css` — the `.omes-cc` scoped dark-palette
 * token overrides (canvas/panel/text/accent values measured against WCAG 2.1
 * AA, see `docs/awcms/omes-control-center-design-system.md`), KPI status-dot
 * styling, and the Bootstrap -> Check -> Diff -> Apply -> Verify -> Rollback
 * lifecycle strip — imported ONLY by the 9 `admin/omes/*.astro` screens, no
 * other screen. It ships NO new font: Public Sans / JetBrains Mono are
 * already self-hosted for the whole admin (ADR-0120) and this addition adds
 * no `@font-face` and no new `.woff2`, so the `font` audience budget below is
 * untouched.
 *
 * ```
 * before (226,000 ceiling)   225,983 B
 * + omes-control-center.css  229,154 B   (+3,171)
 * ```
 *
 * It was not absorbed by trimming: every rule is a token override or the
 * lifecycle strip, and the previous ceiling's headroom was already down to
 * 17 B before this change — the same "next lever" section above already
 * named the remaining duplication (six near-identical card classes) as a
 * cross-cutting refactor out of scope for a single-screen-family change.
 * 229,500 is measured + ~150 B, deliberately tighter than the ~2% margin
 * above: this addition is presentational and scoped to one screen family, so
 * it should not buy headroom for unrelated future growth elsewhere.
 *
 * **Raised to 230,400 on 27 September 2026 for the OMES Control Center design
 * system polish (ahliweb/omes#246 part 1b)**, fixing 5 defects a screenshot
 * review of part 1 found: multi-value tiles rendered as one giant wrapping
 * KPI number, the 8 filter/create forms using an unstyled `.admin-toolbar`
 * instead of the existing `.admin-create-form` vocabulary, the lifecycle
 * strip's `→` separators orphaning at a line wrap below 1440px, and a
 * `clamp()` sign error that left an 18px light-canvas strip on the panel's
 * right/bottom edge above ~1133px wide. The growth is `omes-control-center.css`
 * gaining the multi-value-tile chip list, the lifecycle wrap fix, and a
 * handful of dark-theme form states (focus ring, placeholder, disabled,
 * invalid) — no new color tokens, every value reuses a pairing already in
 * this file's own contrast table.
 *
 * ```
 * before (229,500 ceiling)   229,154 B
 * + part 1b polish (above)   230,263 B   (+1,109)
 * ```
 *
 * Trimmed before raising: selectors were consolidated with `:is()`
 * (`input:focus-visible, select:focus-visible, textarea:focus-visible` ->
 * `:is(input, select, textarea):focus-visible`), the empty-breakdown state
 * reuses the existing `.stat-hint` class instead of a new one, and prose
 * comments were cut — recovered roughly 700 B of the naive-first-pass total
 * before this final number. 230,400 is measured + ~140 B, the same tight
 * margin the raise above used, for the same reason: this is presentational
 * and scoped to the same 9 screens.
 *
 * **Raised again to 231,200 on 27 September 2026 for the tenth
 * `/admin/omes/*` screen, AI privacy posture and egress owner-approval
 * (ahliweb/omes#232), rebased onto part 1b above.** The screen ships no new
 * stylesheet and no new font — it imports the SAME
 * `admin-screens.css`/`omes-control-center.css` every other `omes_control`
 * screen already imports, and its one inline `<script>` calls only the
 * SHARED `lib/ui/admin-form-client.ts` helpers (`lockElement`, `messageBox`,
 * `onAction`, `sendJsonForData`) every other screen's approve/deny-style
 * action already uses — no hand-rolled lifecycle duplication for this raise
 * to recover, unlike Issue #552's precedent. The growth is the page's own
 * compiled markup/script chunk for a genuinely new screen, not decoration.
 *
 * ```
 * before (230,400 ceiling)   230,263 B (per part 1b's own measurement above)
 * + admin/omes/ai-privacy    231,059 B   (measured after rebasing onto part 1b)
 * ```
 *
 * 231,200 is measured + ~140 B, the same tight margin the immediately
 * preceding raise used, for the same reason: a new screen's own weight
 * should not buy headroom for unrelated future growth elsewhere.
 *
 * ## ahliweb/omes#246 part 2 — three more genuinely new screens
 *
 * `/admin/omes/orkestrasi-langsung` (live tree + depth filter + polling
 * activity stream), `/admin/omes/hermes` (task summary), and
 * `/admin/omes/progres-hermes` (empty state) each add their own compiled
 * markup/script chunk, the same "real new screen weight" shape as the
 * ai-privacy raise immediately above.
 *
 * ```
 * before (231,200 ceiling)        231,200 B (per the ai-privacy measurement above)
 * + orkestrasi-langsung/hermes/
 *   progres-hermes                234,303 B
 * ```
 *
 * 234,443 is measured + ~140 B, the same tight margin every preceding raise
 * in this constant's history has used.
 *
 * **Raised again to 234,992 for a post-merge visual-verification fix to
 * `orkestrasi-langsung.astro` (ahliweb/omes#246 part 2 render check).** The
 * 234,303 B measurement above was the SHIPPED, BUGGY build, not a
 * post-fix number as an earlier draft of this comment claimed: the tree's
 * depth indentation used a per-node inline `style="padding-left: ...px"`,
 * which this repo's CSP (`default-src 'self'`, no `style-src`/
 * `'unsafe-inline'`, `lib/security/security-headers.ts`) silently drops in
 * every real browser — logging in and looking at the rendered screen (never
 * done for this screen before merge) showed a flat, non-indented tree. The
 * fix replaces the inline style with a bounded `data-indent-level` attribute
 * (clamped to 6) plus seven fixed attribute-selector rules in
 * `omes-control-center.css` — CSP-safe, but seven small rules cost more than
 * one dynamic inline expression did.
 *
 * ```
 * before (234,443 ceiling)   234,303 B (the buggy build, see above)
 * + indent-level CSS rules   234,992 B   (+689; the fix itself, not new UI)
 * ```
 *
 * 234,992 is the measured value with no added margin — the delta is the
 * fix's own cost, not room for unrelated future growth.
 *
 * **Raised again to 236,936 for Issue ahliweb/omes#246 part 3.** `/admin/omes/
 * arsitektur` (the new Architecture Control Center screen, planes-as-lanes
 * of capability cards rendered from the vendored, pinned OMES
 * architecture-capabilities-view snapshot) adds its own compiled
 * markup/script/style chunk — the same "real new screen weight" shape as
 * every preceding raise in this history. This screen was originally
 * measured (236,247 B) against the stale 234,443 ceiling before the
 * orchestration-indent fix (PR #835) landed on main; after rebasing onto
 * that fix's 234,992 ceiling, the real build measures higher still because
 * the indent-fix CSS and this screen's own chunk both changed the shared
 * `AdminLayout` CSS bundle. Re-measured post-rebase rather than trusting
 * the pre-rebase estimate.
 *
 * ```
 * before (234,992 ceiling)   234,992 B (post orchestration-indent fix, PR #835)
 * + arsitektur screen        236,936 B (measured actual total, post-rebase)
 * ```
 *
 * 236,936 is the measured value with no added margin.
 *
 * **Raised again to 237,433 for issue ahliweb/omes#246 part 2 follow-up**
 * (stale-session node/event historical rendering). The added
 * `isHistorical`/"last reported: X" muted treatment on
 * `orkestrasi-langsung.astro` and `hermes.astro` (a new `t()` msgid, a
 * `data-historical` attribute, and the muted-row CSS rule in
 * `omes-control-center.css`, all shared through the `AdminLayout` CSS
 * bundle these two screens already pull in) grew the measured total by 497
 * bytes over the prior ceiling:
 *
 * ```
 * before (236,936 ceiling)   236,936 B
 * + stale-session muting        237,433 B (measured actual total)
 * ```
 *
 * 237,433 is the measured value with no added margin.
 *
 * **Raised again to 237,468 for ahliweb/awcms#831** (admin sidebar clipping
 * fix). The fix adds one bare, universal `.cell-muted { overflow-wrap:
 * anywhere; }` rule to `admin.css` (previously `.cell-muted`'s only wrap
 * protection was scoped to `.data-table td`, which does nothing for the
 * Hermes orchestration tree/activity list — a `display:flex` list, not a
 * table) plus its doc comment. Measured actual total:
 *
 * ```
 * before (237,433 ceiling)   237,433 B
 * + .cell-muted overflow-wrap fix   237,468 B (measured actual total)
 * ```
 *
 * 237,468 is the measured value with no added margin.
 *
 * **Raised again to 237,491, same issue.** `responsive-360.e2e.ts` (a full
 * fleet sweep, not something this fix's own tests happened to cover) caught
 * a SECOND instance of the identical defect on `/admin/omes/hermes`: its
 * `.omes-hermes-task-summary dd` (a scoped `<style>` in `hermes.astro`)
 * renders the same Hermes-supplied `goal` text as a plain `<dd>` with no
 * `.cell-muted` class, inside a `display: grid;
 * grid-template-columns: repeat(auto-fit, minmax(200px, 1fr))` row — a grid
 * item's default `min-width: auto` let a long, space-free value exceed the
 * `minmax()` track's 200px floor the same way `.cell-muted` was overflowing
 * `.admin-main`. Fixed with the same `overflow-wrap: anywhere;` on that
 * `<dd>` directly (it has no shared class with the orchestration tree's
 * `.cell-muted` to fix once for both). Measured actual total:
 *
 * ```
 * before (237,468 ceiling)   237,468 B
 * + hermes.astro dd overflow-wrap fix   237,491 B (measured actual total)
 * ```
 *
 * 237,491 is the measured value with no added margin.
 *
 * **Raised again to 237,558 for ahliweb/awcms#843** (the topbar account-link
 * overflow at 1024px, plus the `/admin/data-lifecycle` legal-hold `<select>`
 * overflow at 360px). Three small `admin.css` rule changes: widening the
 * `@media (max-width: 1023.98px)` breakpoint that hides `.admin-palette-open`/
 * `.admin-tenant-switch` to `1024px` (so they also step aside at the exact
 * width where the topbar ran out of room), `.admin-user-menu { flex: none; }`
 * (was `min-width: 0`, which let the account cluster be squeezed narrower
 * than `.admin-account-link`'s real content and then overflow its own shrunk
 * parent), and `.admin-create-form label { min-width: 0; }` (a nested
 * column-flex label was inheriting its child `<select>`'s full intrinsic
 * width as its own automatic minimum, the same class of bug the `/admin/seo`
 * select fix above addressed one level down). Measured actual total:
 *
 * ```
 * before (237,491 ceiling)   237,491 B
 * + admin.css topbar/create-form overflow fixes   237,558 B (measured actual total)
 * ```
 *
 * 237,558 is the measured value with no added margin.
 *
 * **Raised again for issue ahliweb/omes#249** (ADR-0030's repository-progress
 * projection). `progres-hermes.astro`'s own scoped `<style>` block
 * (accessible `<progress>` bar styling, shared through the same
 * `AdminLayout` CSS bundle every other `/admin/omes/*` screen already pulls
 * in) plus the ~30 new `t()` msgids the screen and its configuration form
 * use grew the measured total over the prior ceiling:
 *
 * ```
 * before (237,558 ceiling)   237,558 B
 * + repository-progress screen  239,275 B (measured actual total)
 * ```
 *
 * 239,275 is the measured value with no added margin.
 *
 * **Raised again for the ahliweb/omes#249 UX polish follow-up** (danger-button
 * override + checkbox reset added to `omes-control-center.css`, plus the
 * milestone-lookup helper in `progres-hermes.astro`'s frontmatter — no new
 * `t()` msgids). Measured actual total:
 *
 * ```
 * before (239,275 ceiling)   239,275 B
 * + progres-hermes danger-button/checkbox CSS fixes   239,956 B (measured actual total)
 * ```
 *
 * 239,956 is the measured value with no added margin (the `border: 1px solid
 * var(--color-danger)` shorthand — needed whole, not just `border-color`, to
 * out-rank `.admin-create-form button`'s own `border: none` — cost 4 B more
 * than first measured).
 *
 * **Raised again for Issue #860** (wave 2 of the admin-shell parity work,
 * `docs/awcms/admin-ui-parity-matrix.md` §7): `.admin-stat-card` gains
 * optional `-grid`/`-value--mono`/`-head`/`-delta` modifiers in `admin.css`
 * — the decision the matrix's own §4 flagged as "a real design decision for
 * wave 2" was to port the legacy `.stat-head`/`.stat-delta` icon+trend
 * affordance rather than drop it, so a screen reaching for the shared
 * primitive keeps the same capability the per-repo `.stat-card` duplicate
 * already had. `omes-control-center.css` gained a parallel (not renamed)
 * block so its other 8 not-yet-migrated screens keep their existing
 * `.stat-card` styling untouched. Both the grid wrapper and the icon-head
 * row were folded into EXISTING declarations (`.kpi-grid`/`.dashboard-grid`,
 * `.admin-tile`) rather than repeated, and the signed-delta modifier ships
 * colour only — no `::before` glyph — leaving the non-colour half of "not
 * conveyed by colour alone" to the consumer's own text content, precisely
 * to keep this raise as small as the four migrated screens' actual need.
 * This is temporary, self-limiting growth: `admin-screens.css`'s `.stat-card`
 * family (admittedly still shipped for the 14 screens still on it) is what
 * waves 3/6 delete once every screen has migrated, at which point this
 * budget has room to come back down. Measured actual total:
 *
 * ```
 * before (239,956 ceiling)   239,956 B
 * + .admin-stat-card grid/mono/head/delta modifiers   240,975 B (measured actual total)
 * ```
 *
 * 240,975 is the measured value with no added margin.
 *
 * **Raised again for Issue #854 part 1** (ADR-0125's three admin v2
 * primitives — `ConfirmDialog`, `SettingsSaveBar`, `ReasonPanel`). This is
 * new admin vocabulary shared across every screen that adopts it (43
 * `window.confirm()` sites and 9 `window.prompt()` sites converted), not
 * per-screen duplication — the same distinction the docblock above draws for
 * `.admin-stat-card`. Measured actual total:
 *
 * ```
 * before (240,975 ceiling)   240,975 B
 * + ConfirmDialog/SettingsSaveBar/ReasonPanel markup + CSS   247,880 B (measured actual total)
 * ```
 *
 * 247,880 is the measured value with no added margin.
 *
 * **Raised again for Issue #861** (no raw enums, #854 item 4). The only
 * growth is `omes/orkestrasi-langsung.astro`'s polling client, which
 * re-renders node/event state badges from a JSON fetch and must show the
 * same translated label as the SSR rows. It reads the labels from a
 * server-serialised `data-state-labels` attribute rather than shipping a
 * catalogue copy, so the cost is one small parser. Measured actual total:
 *
 * ```
 * before (247,880 ceiling)   247,880 B
 * + orkestrasi-langsung translated state labels   248,045 B (measured actual total)
 * ```
 *
 * 248,045 is the measured value with no added margin.
 *
 * **Raised again for Issue #865** (Wave 6, admin-ui-parity-matrix.md §7): the
 * 12 OMES screens migrated their `.status-badge`/`.stat-card` markup onto
 * `.admin-status-pill`/`.admin-stat-card`. This did NOT add a new CSS rule —
 * `omes-control-center.css` already carried the dual `.stat-card`/
 * `.admin-stat-card` selector list from Issue #860 (wave 2), and never
 * redeclared `.status-badge`/`.admin-status-pill` itself (both classes
 * consume the same `--color-*-soft` custom properties the file already
 * overrides), so the only real growth is `orkestrasi-langsung.astro`'s
 * client-rendered activity-stream template literal: its badge markup's class
 * names got longer (`status-badge` -> `admin-status-pill`, `status-dot` ->
 * `admin-status-pill-dot`), offset slightly by `data-variant` -> `data-tone`
 * being three characters shorter. Measured actual total:
 *
 * ```
 * before (248,045 ceiling)   248,045 B
 * + admin-status-pill/admin-stat-card class rename (12 OMES screens)   248,058 B (measured actual total)
 * ```
 *
 * 248,058 is the measured value with no added margin.
 *
 * **Raised again for Issue #864** (media/settings admin-primitives wave —
 * `docs/awcms/admin-ui-parity-matrix.md` §7 Wave 5). `media.astro` and
 * `account.astro` only swap existing markup onto classes `admin.css` already
 * defines (`.admin-stat-card`, `.admin-status-pill`), so neither adds a byte
 * here. The growth is `access-policies.astro`'s simulator: its verdict was
 * plain `textContent`, and is now an `.admin-status-pill` built client-side
 * (tone carries allow/deny, matching the table's `Allow`/`Deny` column) with
 * its "Allow"/"Deny"/"no policy matched" labels read from translated
 * `data-verdict-*` attributes rather than shipping a catalogue copy — the
 * same pattern `orkestrasi-langsung.astro`'s raise above already paid for.
 * Measured actual total:
 *
 * ```
 * before (248,058 ceiling)   248,058 B
 * + access-policies.astro verdict pill   248,346 B (measured actual total)
 * ```
 *
 * 248,346 is the measured value with no added margin.
 *
 * **Raised again for Issue #863** (wave 4 of the admin-ui-parity-matrix —
 * approvals/business-scope/data-lifecycle/omes-health/reporting adopt
 * `.admin-timeline`). The only growth is the primitive's own list-style reset
 * (`.admin-timeline { list-style: none; margin: 0; padding: 0; }`) added to
 * `admin.css` — one small rule shared by every admin page, not per-screen
 * duplication. Measured actual total:
 *
 * ```
 * before (248,346 ceiling)   248,346 B
 * + .admin-timeline list-style reset   248,397 B (measured actual total)
 * ```
 *
 * 248,397 is the measured value with no added margin.
 *
 * **Raised again for Issue #862** (wave 3 of #858: comments.astro's
 * `.admin-segmented`/`.admin-bulk-bar` adoption, plus the `.admin-status-pill`
 * sweep across 31 list-management screens). The growth is the new
 * `src/lib/ui/admin-bulk-bar-client.ts` module (comments.astro's bulk-select
 * wiring), the one small `.cell-select` rule added to `admin.css`, and a
 * `flex-wrap` fix to `.admin-segmented` itself (360px overflow fix, caught by
 * `tests/e2e/responsive-360.e2e.ts` against the primitive's first real
 * 5-option consumer) — the `.admin-status-pill` sweep itself adds no CSS (the
 * primitive was already shipped, unused, by PR #813). Measured actual total:
 *
 * ```
 * before (248,397 ceiling)   248,397 B
 * + admin-bulk-bar-client.ts + .cell-select + .admin-segmented flex-wrap   250,380 B (measured actual total)
 * + .admin-segmented-option[aria-current="page"] selector (nav, not tablist)   250,423 B (measured actual total)
 * ```
 *
 * 250,423 is the measured value with no added margin.
 *
 * **Raised again for Issue #872** (follow-up to wave 5 / #864): the shared
 * media picker (`src/lib/ui/media-picker-client.ts`, consumed by
 * `blog.astro`/`blog-ads.astro`/`site-profile.astro`) adopts
 * `.admin-media-grid`/`.admin-media-grid-tile` (`admin.css`, unchanged) for
 * its thumbnail grid. `admin-screens.css` first SHRINKS — the bespoke grid
 * layout (`display: grid`/`grid-template-columns` on `.media-picker-panel`)
 * and the box/colour styling `.media-option` used to duplicate are removed,
 * since the primitive now supplies both — but the picker still needs a
 * `.media-option-caption` overlay (the tile's `<img>` fills it edge-to-edge,
 * leaving no room for a below-image label) and `wireMediaPickers` gained the
 * `aria-pressed`/`data-selected` tracking the issue requires so the current
 * choice is exposed to AT rather than by tile colour alone. Net growth after
 * that reduction. Measured actual total:
 *
 * ```
 * before (250,423 ceiling)   250,423 B
 * + .media-option-caption - duplicate grid/box CSS + aria-pressed tracking   250,480 B (measured actual total)
 * + --color-media-scrim / --color-on-media-scrim tokens (caption scrim, tokens not literals)   250,566 B (measured actual total)
 * ```
 *
 * 250,566 is the measured value with no added margin.
 *
 * **Lowered for Issue #866** (wave 7 of #858, the final sweep): the last
 * `.stat-card`/`.stat-grid`/`.stat-label`/`.stat-value`/`.stat-hint`/
 * `.stat-head`/`.stat-delta` and `.status-badge`/`.status-dot` consumers
 * (data-lifecycle.astro, site-search.astro, idn-regions.astro, tenants.astro,
 * sync.astro, push-notifications.astro, domain-events.astro,
 * omes/health.astro, reporting.astro) migrated onto `.admin-stat-card`/
 * `.admin-status-pill`, which let the legacy rule blocks be DELETED from
 * `admin.css`/`admin-screens.css` (and the `.stat-card` half of the dual
 * selector list in `omes-control-center.css`) — this is the first wave that
 * shrinks the budget rather than growing it, because retiring a whole legacy
 * component family removes CSS with no replacement cost (the migrated
 * markup reuses primitives `admin.css` already shipped). Measured actual
 * total, landing on top of #872 above:
 *
 * ```
 * before (250,566 ceiling)   250,566 B
 * - legacy .stat-card/.stat-grid/.status-badge rule blocks retired   248,033 B (measured actual total)
 * ```
 *
 * 248,033 is the measured value with no added margin.
 *
 * **Raised for ahliweb/omes#265** (3D Mission Control, epic ahliweb/omes#263,
 * OMES ADR-0031): one new screen, `/admin/omes/mission-control`, whose
 * spatial view needs a WebGL2 renderer. This is new feature code, not the
 * Issue #552 shape — it reuses `admin-form-client.ts` (`messageBox`) and the
 * existing colour tokens rather than copying either, and nothing is
 * duplicated per screen. The renderer is deliberately hand-written instead
 * of adopting three.js: a three.js build is hundreds of KB minified, which
 * would break `PER_FILE_BUDGET_BYTES` outright and need a raise roughly
 * twenty times this one (OMES ADR-0031 records the comparison). Both new JS
 * chunks are route-split — only this screen downloads them — and
 * `scene-gl.*.js` is additionally a lazy `import()`, so the accessible object
 * list works even when that chunk or WebGL2 is unavailable. Measured actual
 * total, on top of #866 above:
 *
 * ```
 * before (248,033 ceiling)   248,033 B
 * + mission-control page script (controller, layout, vocab)   15,488 B
 * + scene-gl.*.js (lazy WebGL2 renderer + math)                9,651 B
 * + omes-control-center.css Mission Control rules              2,457 B
 *                                                            275,629 B (measured actual total)
 * ```
 *
 * 275,629 is the measured value with no added margin.
 *
 * **Raised for ahliweb/omes#266** (Mission Control historical replay, same
 * screen, same epic): the evidence-based History mode — time range,
 * play/step/scrubber transport, evidence-gap list and the accessible event
 * list kept in sync with the scene. New feature code again, not duplication:
 * it reuses #265's renderer, layout and visual-state rule and the shared
 * `admin-form-client.ts`. `replay.*.js` is a lazy `import()` loaded only when
 * a viewer enters History mode, so live-mode viewers download none of it.
 * Measured actual total, on top of #265 above:
 *
 * ```
 * before (275,629 ceiling)   275,629 B
 * + mission-control page script (mode switch, lazy replay hook)   +1,542 B
 * + replay.*.js (lazy History-mode client, new)                   +7,764 B
 * + omes-control-center.css replay controls/banner/event list     +1,480 B
 *                                                               286,415 B (measured actual total)
 * ```
 *
 * 286,415 is the measured value with no added margin.
 *
 * **Raised for ahliweb/omes#267** (Mission Control contextual actions, same
 * screen, same epic): per-object actions that call ONLY the existing
 * operations / jobs cancel+approve / backup restore endpoints, with a
 * preflight summary, the shared ConfirmDialog and outcome states that never
 * report success on acceptance. `actions.*.js` is a lazy `import()` loaded on
 * the first live-mode selection. The one cross-screen cost is the opt-in
 * `data-command-palette-item` hook in `admin-command-palette.ts`, which every
 * admin page's `AdminLayout` script carries (+867 B): it is generic (any
 * screen may mark items) and inert on pages that mark none. Measured actual
 * total, on top of #266 above:
 *
 * ```
 * before (286,415 ceiling)   286,415 B
 * + actions.*.js (lazy action client, new)                        +6,819 B
 * + AdminLayout script (opt-in palette page-item hook)              +867 B
 * + mission-control page script (selection -> actions hook)         +891 B
 * + omes-control-center.css action/preflight/outcome rules          +353 B
 * - replay.*.js (shared helpers moved out)                          -101 B
 *                                                               295,244 B (measured actual total)
 * ```
 *
 * 295,244 is the measured value with no added margin.
 *
 * **Raised for Issue #877** (the axe-core a11y smoke and the five real
 * violations it found): `.reason-panel { display: flex }` scoped to
 * `.reason-panel[open]` (one added selector token) plus the doc comment
 * explaining why, a `<label for>` replacing a bare `<span>` around the
 * reason textarea's label text, an `aria-label="AWCMS"` + a second
 * `aria-hidden="true"` on `AdminLayout.astro`'s brand link/wordmark span,
 * `.admin-logout` moving from `--color-text-muted` to
 * `--color-sidebar-text`, and the dashboard's `.dd-alert` moving from
 * `--color-danger-strong` to `--color-danger` (a one-token swap that
 * shrinks the CSS slightly rather than adding to it). None of it is
 * decoration this repo could trim back out — each line fixes a violation axe reported as `critical`/`serious`.
 * Measured actual total, on top of ahliweb/omes#267 above (re-measured after
 * merging `main`, since the base moved under this branch):
 *
 * ```
 * before (295,244 ceiling)   295,244 B
 * + a11y fixes (see above)   295,259 B (measured actual total, +15 B)
 * ```
 *
 * 295,259 is the measured value with no added margin.
 *
 * **Raised for Issue #894** (the `/admin/inventory` and `/admin/tax` screens
 * that flipped both modules to `active`). Two new admin screens each ship the
 * one client script a screen with mutations needs, and they are not per-screen
 * duplication of the shared lifecycle: both import `admin-form-client.ts`
 * (already in the shared chunk), `confirm-dialog-client.ts` and
 * `reason-panel-client.ts`, and add only the screen's own request bodies and
 * error mapping. The new shared file is `admin-idempotency-key.ts` (143 B, one
 * `Idempotency-Key` per same-body retry), which exists so those two screens
 * and the next one do not each carry a copy. Measured actual total:
 *
 * ```
 * before (295,259 ceiling)   295,259 B
 * + inventory script          3,493 B
 * + tax script                1,788 B
 * + idempotency helper          143 B
 * + admin-screens.css rules    ~590 B (detail list, code block, checkbox label)
 * after                      301,273 B (measured actual total)
 * ```
 *
 * 301,273 is the measured value with no added margin.
 *
 * **Raised for Issue #901** (the structured tax-definition editor, the
 * location rename / office-link control and the balance-rebuild action). The
 * editor is the bulk of it and is genuinely new client behaviour, not a copy of
 * a shared lifecycle: it builds a categories / rules / components row editor
 * with `createElement` (no `innerHTML`, so no CSP exposure and no markup
 * strings to carry), keeps focus and accessible names across add / remove, and
 * round-trips the JSON textarea. The pure model (`tax-definition-model.ts`) is
 * split out so it is unit-tested rather than trimmed. Measured actual total:
 *
 * ```
 * before (301,273 ceiling)   301,273 B
 * + tax script (editor)       6,664 B
 * + inventory script          1,029 B
 * + admin-screens.css rules     413 B
 * + editor guard + reset       247 B
 * after                      309,626 B (measured actual total)
 * ```
 *
 * 309,626 is the measured value with no added margin.
 *
 * **Raised for Issue #905** (the `/admin/procurement` screen that flipped
 * `procurement` to `active`). One screen script, and it is not per-screen
 * duplication of the shared lifecycle: it imports `admin-form-client.ts`,
 * `confirm-dialog-client.ts`, `reason-panel-client.ts` and
 * `admin-idempotency-key.ts` (all already shared) and adds only what is the
 * screen's own: the supplier and identifier requests, the audited reveal (one
 * live region that clears itself), the document line editor (cloned from a
 * `<template>`, no `innerHTML`), the mode-dependent field toggling, and the
 * error-code-to-message map for a module with sixteen distinct refusals. The
 * body shaping is the pure `procurement-document-model.ts`, unit-tested. The
 * line editor reuses the tax editor's fieldset CSS rather than adding a copy.
 * Measured actual total:
 *
 * ```
 * before (309,626 ceiling)   309,626 B
 * + procurement script        8,532 B
 * + admin-screens.css rules      72 B
 * after                      318,230 B (measured actual total)
 * ```
 *
 * 318,230 is the measured value with no added margin.
 *
 * **Raised for Issue #907** (keyboard-focusable scroll regions): one shared
 * `.data-table-scroll:focus-visible` rule in `admin.css`, not per-screen CSS
 * (the `role`/`tabindex`/`aria-*` attributes live in server-rendered HTML and
 * weigh nothing here). Measured actual total, no added margin: 318,319 B
 * (+89 B on 318,230 = 318,319).
 *
 * **Raised for Issue #963** (the `/admin/whatsapp` screen that flipped
 * `whatsapp_delivery` to `active`). One screen script of 1,913 B, and it is not
 * per-screen duplication of the shared lifecycle: it imports `admin-form-client.ts`
 * (already shared) and adds only the screen's own five requests (cancel a queued
 * message, record an opt-in, record an opt-out, suppress a number, remove a
 * suppression) and their error-code-to-message strings. No new stylesheet rules:
 * it reuses the admin table, stat-card and status-pill classes. Measured actual
 * total, no added margin: 320,232 B (+1,913 B on 318,319 = 320,232).
 *
 * **Raised again for Issue #963's security audit** (F3): the same screen script
 * gains the reinstate-over-opt-out fields (two body keys and one refusal message).
 * Measured actual total, no added margin: 320,435 B (+203 B on 320,232).
 *
 * **Raised for the `astro` 7.3.5 -> 7.3.8 bump** (Dependabot #991), with no source
 * change at all. The build is byte-for-byte the same source; the bundler that
 * `astro` pins re-minified the output differently, so individual files moved
 * both ways (most screen scripts shrank by 5-35 B, `AuthBrandPanel.css` grew 24 B,
 * `mission-control` grew 322 B, `blog-*` scripts grew ~18 B each) and the net
 * across all app assets is +208 B. This is toolchain noise, not feature growth
 * and not per-screen duplication, so there is nothing to recover by
 * deduplicating. The previous ceiling was set with no margin, which is why a
 * 208 B swing from a patch bump trips it. Measured actual total, no added
 * margin: 320,643 B (+208 B on 320,435).
 *
 * **Raised for Issue #965** (the `/admin/telegram` screen that flipped
 * `telegram_delivery` to `active`). One screen script of 1,897 B, and it is not
 * per-screen duplication of the shared lifecycle: it imports `admin-form-client.ts`
 * and `confirm-dialog-client.ts` (both already shared) and adds only the
 * screen's own requests (request a link, confirm or reject "is this you?",
 * unlink one's own chat, revoke a chat, switch the tenant on or off) and their
 * error-code-to-message strings. No new stylesheet rules: it reuses the admin
 * table, stat-card and status-pill classes. Measured actual total, no added
 * margin: 322,540 B (+1,897 B on 320,643).
 *
 * **Raised again for Issue #965's security audit**: the same screen script now
 * sends the `bindingId` the person was shown with "yes, this is me" and "no"
 * (the server answers 409 if a newer chat replaced it) and words that refusal.
 * Measured actual total, no added margin: 322,819 B (+279 B on 322,540).
 *
 * **Raised for Issue #942** (the six `/admin/booking/*` screens that flipped
 * `booking` to `active`). Seven files, 9,478 B in all: six screen scripts
 * (985 + 1,714 + 850 + 601 + 2,596 + 2,024 B) and ONE shared chunk of 708 B,
 * `src/lib/ui/booking-admin-client.ts`, which carries the lifecycle every booking
 * screen shares (a fresh `Idempotency-Key` per attempt, the translated messages
 * the page renders as `data-msgs`, the error-code-to-message lookup) so that no
 * screen script repeats it -- the Issue #552 lesson applied up front. The scripts
 * import `admin-form-client.ts` and `confirm-dialog-client.ts` (already shared)
 * and add only their own requests and form-to-body mapping. No new stylesheet
 * rules: the screens reuse the admin table, status-pill, segmented-filter and
 * timeline classes. Measured actual total, no added margin: 332,297 B (+9,478 B
 * on 322,819).
 *
 * **Raised again for Issue #942's review**: +1,781 B (334,078 B in all). Three
 * correctness fixes, not new screens: the seconds-to-minutes round trip no longer
 * rewrites what the operator did not touch (the shared sender now reads each
 * control's `data-initial` / `data-original` and a PATCH sends only the changed
 * fields: `collectBody` in `booking-admin-client.ts`, the pure mapping in
 * `src/lib/booking-admin-format.ts`), and the sender draws its key from the
 * repo's `createIdempotencyKeySource` (`admin-idempotency-key.ts`) instead of a
 * fresh UUID per click. The growth is the screens' own form-to-body mapping
 * (resources 3,311 B, offerings 2,080 B, policy 938 B) and the shared sender
 * (1,153 B); nothing is duplicated per screen. No stylesheet grew. Measured
 * actual total, no added margin.
 *
 * **Raised for Issue #1004**: starting two-factor setup from a signed-in session
 * now asks for the current password first, so the account screen script gains
 * one small form handler and the error-code-to-message strings for it (wrong
 * password, password missing, sign in again, rate limited). Not duplication:
 * these words exist nowhere else. +722 B, measured on its own base
 * (322,819 -> 323,541); stacked on #942: 334,800 B.
 *
 * **Raised for Issue #1008** (telegram_delivery post-merge hardening): +455 B
 * (on its own base), all in the one `/admin/telegram` screen script. The
 * confirm control now reads the 6-digit verification PIN from its own input,
 * validates its shape and sends it with the `bindingId`, words the two new
 * refusals (wrong PIN, too many wrong PINs), and the administrator revoke and
 * the tenant switch send a fresh `Idempotency-Key` per click. One small markup
 * block for the PIN field, no new stylesheet rule (it reuses `form-row`).
 * Measured actual total, no added margin.
 *
 * **Raised again for Issue #1008's security audit**: +171 B.
 * The same screen script now draws its `Idempotency-Key` from the repo's
 * `createIdempotencyKeySource` (one key per distinct method + url + body, so a
 * retry replays) instead of a fresh UUID per click; the import is the already
 * shared `admin-idempotency-key.ts`. Measured actual total, no added margin.
 *
 * Stacked on #1004 (334,800 B): +626 B for #1008 in all, 335,426 B.
 *
 * **Raised for Issue #1018**: the subject-requests screen now says what an
 * export did NOT contain for lack of permission (`withheld`, a payroll table the
 * caller may not read) and what was cut short by the row cap (`truncatedTables`),
 * and counts both in its summary; the strings arrive translated from the server
 * as data attributes, so the script gains only the fill-in. The new lines reuse
 * the existing list builder (it replaced the screen's own copy). +308 B, measured
 * (334,800 -> 335,108 on its own base); no stylesheet grew.
 *
 * Stacked on #1008 (335,426 B): +308 B for #1018, 335,734 B.
 *
 * **Raised for Issue #952** (the five `/admin/hr/*` screens): +1,164 B, measured
 * (335,734 -> 336,898 on its own base). Four of the five screens are server
 * rendered with no script at all; the whole growth is the one script of
 * `/admin/hr/my-work` (the correction request form: the replace-target toggle and
 * the POST) plus its shared client, `src/lib/ui/hr-self-service-client.ts`, which
 * only adds the `Idempotency-Key` source and the translated-message lookup on top
 * of `admin-form-client.ts`. No stylesheet grew: the screens reuse the admin
 * table, segmented-filter, stat-card and status-pill classes.
 *
 * **Raised for Issue #1105** (installable iOS Home Screen admin): +6,644 B,
 * measured (336,898 -> 343,542 on its own base). 5,974 B is the four self-hosted
 * PNG icons in `public/icons/` (4-bit indexed, 690 + 734 + 2,275 + 2,275 B --
 * an iOS Home Screen icon and a manifest icon have to be raster, and they are
 * fetched by the OS on install, not on every page load); the remaining 670 B is
 * the capability/standalone detection added to the push console's one script.
 * No stylesheet grew.
 *
 * **Raised for Issue #1196** (the admin data-page primitives, ADR-0149): +2,802 B,
 * measured (343,542 -> 346,344 on its own base). All of it is the one shared
 * stylesheet block (`.data-toolbar`, `.data-chip`, `.data-sort`, `.data-pager`
 * in `admin.css`, which every admin screen already loads) plus the Users
 * screen's own markup; the primitives are server-rendered `.astro` components
 * and ship NO script, so no JS grew. This is the opposite of the #552 shape:
 * the four controls were being hand-built per screen (the audit trail, the
 * procurement and inventory filters), and the point of the primitives is that
 * the next screen to adopt them adds markup, not another copy of these rules.
 *
 * **Raised for the `astro` 7.4.2 -> 7.4.4 update** (Issue #1173): +9 B,
 * measured (346,344 -> 346,353 on the same source, built once on `main` and once
 * with only the lockfile and `package.json` changed). Nothing in `src/` moved:
 * the difference is the compiler's output for the same components, so there is no
 * per-screen duplication to recover and no island to trim.
 *
 * **Raised for Issue #1221** (browser-side image compression on `/admin/media`):
 * +9,795 B, measured (346,353 -> 356,148 on `main` + this change; `main` sat
 * exactly at its budget, so the whole delta is this feature). Almost all of it is
 * the one script of the one screen that can use it: `media.astro`'s chunk grew to
 * 15,257 B, carrying the pure planner, the orchestrator, the `createImageBitmap` +
 * canvas adapter and `uploadMediaFile` (about 1,900 B of that is the English
 * fallbacks for the compressor's eleven messages), plus a few hundred bytes of
 * stylesheet for the status lines. It is NOT per-screen duplication to recover
 * the way #552 was: the code exists once, in `src/lib/ui/media-image-compression*.ts`,
 * nothing else imports it, and the alternative the issue rejected (server-side
 * image processing) would have moved the cost to a native dependency and a decoder
 * of untrusted bytes. It loads only on `/admin/media`; a reader downloads none of
 * it (`READER_BUDGET_BYTES` is untouched) and neither does any other admin screen.
 *
 * **Raised for the Issue #1224 review fixes**: +92 B (356,148 -> 356,240), of
 * which 79 B measured locally on top of #1221 and 13 B of margin because CI's
 * build of the same tree measured 9 B above the local one. The shared single-flight
 * guard in `admin-form-client.ts` gained a one-shot navigation hold, a 10 s
 * recovery timer for a navigation that never replaces the page, and a release
 * that no longer overwrites a `disabled` the page changed mid-flight. All of it
 * lives in the ONE shared module (no per-screen copy), so there is nothing to
 * recover elsewhere.
 *
 * **Raised again for the #1221 review follow-up**: +2,160 B (356,240 -> 358,400),
 * of which 2,141 B measured locally (356,240 -> 358,381 on `main` b2c0731f) and
 * 19 B of margin for the local/CI build difference seen on #1224. The review
 * found that an over-cap animated WebP or APNG was silently flattened to one
 * frame and that the 100 MP guard ran only after the full bitmap had been
 * decoded; the fixes are `media-image-header.ts` (magic-byte sniffing, animation
 * flags, pixel dimensions read from the header before any decode) and one more
 * translated refusal message. Same single screen (`/admin/media`), same single
 * copy of the code.
 *
 * **Raised for Issue #1154** (the channel-account connection manager):
 * +4,152 B (358,381 -> 362,533 measured on `main` + this change; `main` sat at
 * its budget, so the whole delta is this feature), set to 362,560 with 27 B of
 * margin for the local/CI build difference seen on #1224. About 3,700 B of it is
 * the ONE script of the ONE screen that mutates (`/admin/channel-accounts/[id]`:
 * write-only credential replacement with an inline step-up retry, two typed
 * confirmations, the default-sender action, one error box per action and the
 * mapping of the endpoints' error codes to translated messages), which loads on
 * that screen only. The rest is about 450 B of stylesheet (`.admin-subsection`).
 * The key generators are the shared ones in `admin-idempotency-key.ts`
 * (`newKey` exported and `createIdempotencyKeySource` imported, not copied), the
 * form lifecycle is `admin-form-client.ts`, and the list screen ships no script
 * at all, so there is no per-screen duplication to recover. What remains is
 * this screen's own behaviour: no other screen replaces a secret or confirms a
 * terminal action by typing.
 *
 * **Raised for Issue #1328** (flash message after a reloading mutation): +500 B
 * (365,600 -> 366,100), measured 366,022 locally with this change (+422 B over
 * `main`, which sat under its budget), with 78 B of margin for the local/CI
 * build difference. It is two small functions, `flashAndReload` and
 * `showFlash`, in the SHARED `admin-form-client.ts` (so they are imported, not
 * copied, by every screen that adopts them), plus the three call sites and the
 * sentence attributes on `/admin/invitations` and the one link on
 * `/admin/users`. Nothing is duplicated per screen. The audit follow-up scoped
 * the stored flash to its page and a 10 s window (a JSON record plus a parse
 * guard, +383 B), so the budget is 366,600 B (measured 366,405 B).
 *
 * **Raised for Issue #1238** (the over-cap refusal said "2 MiB over the 2 MiB
 * limit"): +320 B (362,560 -> 362,880), of which 316 B measured locally (362,533
 * on `main`, 362,849 with this change; `main` sat 27 B under its budget) and 4 B
 * of margin for the local/CI build difference. It is one small pure function,
 * `formatByteSizeAgainstCap` in `media-image-compression-plan.ts`, and the two
 * lines in `describeCompressionFailure` that call it; both ship only in
 * `/admin/media`'s script, which already carried the formatter they refine.
 *
 * **Raised for Issue #1171** (ADR-0154 realtime progress): +2,720 B (362,880 ->
 * 365,600), measured 365,563 locally with this change (`main` sat about 30 B
 * under its budget), with about 37 B of margin for the local/CI build
 * difference. It is ONE module, `src/lib/ui/delivery-progress-client.ts`, which
 * ADR-0154 R11 requires to ship in the same change as the stream: the
 * `EventSource` wiring with its four terminal events, the polling fallback, the
 * manual refresh, the text connection state and the rate-limited `aria-live`
 * announcement. It loads only on `/admin/channel-accounts/[id]`, which already
 * carried a script, and duplicates nothing: no other screen consumes a cursor
 * stream (the push console's counters are a dozen lines with no fallback).
 *
 * **Raised for Issue #1164** (the omnichannel inbox screens): +4,960 B (365,600
 * -> 370,560), measured 370,523 locally with this change (`main` sat about 40 B
 * under its budget), with 37 B of margin for the local/CI build difference. Two
 * page scripts, each on its own screen only: the conversation detail
 * (`/admin/omnichannel-inbox/[id]`: status, tags, record-a-response and the
 * assignment, each mapped to a translated-in-English error sentence) and the
 * settings (`/admin/omnichannel-inbox/settings`: policy form, tag form, two
 * confirmed deletions and the batched rebuild loop), plus a small pure helper
 * (`omnichannel-inbox-screen.ts`, the policy form's body builder) the settings
 * script imports. The list screen ships no script. The lifecycle is the shared
 * `admin-form-client.ts`, the key source is the shared
 * `admin-idempotency-key.ts` and the confirmation is the shared
 * `confirm-dialog-client.ts`, so there is no per-screen duplication to recover.
 *
 * **Raised again for the #1164 audit follow-up**: +160 B (370,560 -> 370,720),
 * measured 370,615 locally (+92 B). The rebuild button now continues from where
 * the previous click stopped (state across clicks plus a pure resume-point
 * helper) instead of replaying the first batches forever on a large tenant.
 *
 * **Raised for Issue #1162** (`/admin/email-senders`), stacked on the #1164
 * budget above: +1,130 B (370,720 -> 371,850), measured 371,708 locally with
 * both changes (370,615 for #1164 alone, so the growth is the page's own 1,093 B
 * script): the one "make default sender" action (`PUT
 * /api/v1/email/sender-policy` with an idempotency key and the endpoint's own
 * error codes mapped to server-rendered sentences). It duplicates no shared
 * code: it imports `admin-form-client` and `admin-idempotency-key`, which the
 * account screens already ship, and it is the one control of the screen on
 * purpose (rotation and disconnect are links to the connection manager, not a
 * second copy of their forms). 142 B of margin for the local/CI build
 * difference.
 *
 * Rebase note: `main` had moved to 371,850 B, so this branch's own raise
 * (+500 B, written against 365,600 B) is stacked on it, giving
 * 372,350 B; the gate re-measures the combined bundle.
 *
 * Rebase note: `main` had moved to 372,350 B, so this branch's own raise
 * (+500 B, written against 366,100 B) is stacked on it, giving
 * 372,850 B; the gate re-measures the combined bundle.
 *
 * **Raised for Issue #1316** (TOTP enrolment QR): +6,500 B (365,600 -> 372,100),
 * measured 372,060 locally with this change, with about 40 B of margin for the
 * local/CI build difference. It is ONE module, `src/lib/qr/qr-code.ts`, a
 * dependency-free byte-mode/ECC-M encoder (versions 1-15) imported by
 * `/admin/account` only. Encoding locally is the point: the otpauth URI carries
 * the shared TOTP secret, so a third-party QR service or an image URL is not an
 * option, and a library would cost more than this and add a dependency. No other
 * screen consumes it.
 *
 * Rebase note: `main` had moved to 372,850 B, so this branch's own raise
 * (+6,500 B, written against 365,600 B) is stacked on it, giving
 * 379,350 B; the gate re-measures the combined bundle.
 *
 * screen consumes it. The audit follow-up (page-cache restore + the DOM half in
 * `enrolment-qr.ts`) raised it again to 372,600 B, measured 372,327 locally.
 *
 * Rebase note: `main` had moved to 379,350 B, so this branch's own raise
 * (+500 B, written against 372,100 B) is stacked on it, giving
 * 379,850 B; the gate re-measures the combined bundle.
 *
 * **Raised for Issue #1153** (the website engagement screens): +1,500 B
 * (365,600 -> 367,100), measured 366,974 locally with this change (`main` sat
 * about 40 B under its budget), with 126 B of margin for the local/CI build
 * difference. Two page scripts, each on its own screen only:
 * `/admin/website-engagement/[id]` (the confirmed, idempotent withdrawal with
 * its translated error sentences) and `/admin/website-engagement/sources` (the
 * confirmed revoke). The list screen ships no script. The lifecycle is the
 * shared `admin-form-client.ts`, the key source is the shared
 * `admin-idempotency-key.ts` and the confirmation is the shared
 * `confirm-dialog-client.ts`, so there is no per-screen duplication to recover.
 *
 * Rebase note: `main` had moved to 379,850 B, so this branch's own raise
 * (+1,500 B, written against 365,600 B) is stacked on it, giving
 * 381,350 B; the gate re-measures the combined bundle.
 *
 * **Raised for Issue #1166** (the lead pipeline screens): +1,600 B of its
 * own. Two page scripts, each on its own screen only:
 * the lead detail (`/admin/crm-leads/[id]`: move and assign, each sentence
 * translated on the server and carried in a `data-messages` attribute) and the
 * settings (`/admin/crm-leads/settings`: the tenant switch). The list screen
 * ships no script. The lifecycle is the shared `admin-form-client.ts` and the
 * key source the shared `admin-idempotency-key.ts`, so there is no per-screen
 * duplication to recover.
 *
 * **Raised again for the #1166 audit follow-up (M-1)**: +300 B of its own. The settings form now
 * sends only the fields the viewer changed (a stale tab must not re-assert a tenant switch
 * another admin turned off), which is a small diff helper plus the page's
 * initial values: ~200 B on that one screen.
 *
 * Rebase note (#1166): `main` had moved to 379,850 B; with both #1166 changes
 * on top, the rebased build measures 380,829 B locally, so the budget is set to
 * 380,970 B (measured + 141 B margin for the local/CI build difference).
 *
 * Rebase note: `main` had moved to 381,350 B, so this branch's own raise
 * (+1,120 B, written against 379,850 B) is stacked on it, giving
 * 382,470 B; the gate re-measures the combined bundle.
 *
 * **Raised for Issue #1165** (the follow-up screens): +2,500 B (365,600 ->
 * 368,100), measured 368,053 locally with this change (`main` sat about 40 B
 * under its budget), with 47 B of margin for the local/CI build difference.
 * Two page scripts, each on its own screen only: the task detail
 * (`/admin/crm-follow-up/[id]`: complete, cancel and the stop signal, each with
 * an `Idempotency-Key`, a confirmation and one mapped error sentence) and the
 * rules screen (the tenant switch), plus a three-function pure helper
 * (`crm-follow-up-screen.ts`) the switch script imports. The worklist ships no
 * script. The lifecycle is the shared `admin-form-client.ts`, the key source
 * the shared `admin-idempotency-key.ts` and the confirmation the shared
 * `confirm-dialog-client.ts`, so there is no per-screen duplication to recover.
 *
 * Rebase note: `main` had moved to 379,850 B, so this branch's own raise (the
 * +2,500 B above, written against 365,600 B) is stacked on it. Re-measured on
 * the rebased bundle: 381,571 B locally (`main` alone sat about 40 B under
 * 379,850, so the follow-up screens cost about 1,720 B), budget set to 381,710
 * B (measured + 139 B for the local/CI build difference).
 *
 * Rebase note: `main` had moved to 382,470 B, so this branch's own raise
 * (+1,860 B, written against 379,850 B) stacked on it would give 384,330 B,
 * but the combined bundle measures 384,730 B (shared chunks do not add up
 * linearly), so the budget is 384,870 B: measured + 140 B, the same tight
 * margin as the raises above.
 *
 * **Raised for Issue #1369** (reading-preferences panel on the theme preview):
 * +590 B (384,870 -> 385,460), measured 385,319 B with this change on a clean
 * build (`main` sat at 384,826 B). The cost is one scoped-style block in
 * `PublicThemeLayout.astro` — two `:root` mappings between the layout's `--_*`
 * tokens and the `--color-*` tokens the panel and its high-contrast palette use
 * — and the panel markup itself. The layout is the only app-surface page that
 * renders the panel; every other public page is a reader-surface route, whose
 * weight is in `READER_BUDGET_BYTES`. Margin 141 B, as above.
 *
 * **Raised for Issue #1365** (the `/login` second-factor step): +2,625 B
 * (385,460 -> 388,085), measured 387,945 B on a clean build. The cost is the
 * code form on the sign-in page (one more `<form>`, nine server-rendered
 * messages as `data-msg-*` attributes), the step's client logic in the login
 * script and the pure helpers in `src/lib/ui/login-mfa-client.ts` (shared
 * lifecycle stays in `admin-form-client.ts`, so nothing is duplicated per
 * screen), and a few rules in `auth.css`. A person with a TOTP factor could not
 * sign in through the page at all before this. Margin 140 B, as above.
 *
 * **Raised for Issue #1425** (the `/login` pre-session enrolment step): +4,270 B
 * (388,085 -> 392,355), measured 392,215 B on a clean build. The cost is the
 * enrolment form and the recovery-code panel on the sign-in page (seven
 * server-rendered sentences), the step's client logic in the login script, the
 * four small helpers in `src/lib/ui/login-mfa-client.ts`, the QR encoder now
 * reached from the login script (it is the SAME `src/lib/qr/qr-code.ts` and
 * `src/lib/ui/enrolment-qr.ts` that `/admin/account` uses — made addressable by
 * an optional `targets` argument rather than copied), and a few rules in
 * `auth.css`. A person whose tenant requires a second factor and who has none
 * was locked out of the page before this (the code was shown as "sign in
 * failed" with a correct password). Margin 140 B, as above.
 *
 * **Raised for Issue #1486** (the omnichannel inbox's eligible-assignee picker):
 * +1,261 B (392,355 -> 393,616), measured 393,476 B on a clean build. The cost is
 * the picker markup's server-rendered sentences (as `data-msg-*` attributes) and
 * its client logic in `/admin/omnichannel-inbox/[id]`'s script: a paged GET of
 * the new `eligible-assignees` endpoint, option rendering with `textContent`,
 * and the pick routed through the SAME `assign()` call as "assign to me" (no
 * second write path, nothing copied from another screen). It replaces a
 * disabled placeholder button. Margin 140 B, as above.
 *
 * This gate sums EVERY emitted file, so it cannot see who loads what. The QR
 * encoder is a separate chunk (`enrolment-qr.*.js`, 6,405 B) fetched by a
 * dynamic `import()` only once `MFA_ENROLLMENT_REQUIRED` arrives: a normal
 * sign-in downloads the login script alone (7,036 B), not the encoder. The
 * total rises a little more than the code it adds because a split chunk costs
 * its own import glue.
 *
 * **Raised for Issue #1353** (public-form challenge seam): +670 B
 * (385,460 -> 386,130), measured 385,987 B on a clean build. The cost is the
 * ONE shared client helper `src/lib/ui/public-form-challenge-client.ts` (660 B
 * minified, a single chunk both the forgot- and reset-password scripts import,
 * so there is no per-page duplication to recover) plus the call sites in those
 * two scripts. Margin 143 B, as above.
 *
 * Rebase note: `main` had moved to 392,355 B, so this branch's own raise
 * (+670 B, written against 385,460 B) is stacked on it, giving
 * 393,025 B; the gate re-measures the combined bundle.
 *
 * Rebase note: `main` had moved to 393,025 B, so this branch's own raise
 * (+1,261 B, written against 392,355 B) is stacked on it, giving
 * 394,286 B; the gate re-measures the combined bundle.
 *
 * Rebase note (24 Nov 2026, #1165 rule editor): `main` had moved to 394,286 B
 * (#1488). This branch's own growth (the rule editor and simulation form
 * scripts) is stacked on it; the combined bundle measured 400,758 B, so the
 * budget is 400,900 B (measured + 142 B margin). No per-screen duplication was
 * found to recover; the gate re-measures the combined bundle.
 *
 * **Raised for Issue #1477** (website-engagement source management): +5,360 B
 * (392,355 -> 397,715), measured 397,575 B on a clean build. The cost is the
 * `/admin/website-engagement/sources` script (create, edit, pause, rotate and
 * the one-time token panel; 5,968 B, up from the revoke-only script), the pure
 * model `src/lib/ui/website-engagement-sources-model.ts` and the sentences the
 * form needs. The lifecycle helpers stay in `admin-form-client.ts`. Margin 140 B,
 * as above.
 *
 * Rebase note: `main` had moved to 400,900 B, so this branch's own raise
 * (+5,360 B, written against 392,355 B) is stacked on it, giving
 * 406,260 B; the gate re-measures the combined bundle.
 *
 * **Raised for Issue #1164** (the inbox live work-counts panel and the SLA
 * policy scope picker): +735 B (392,355 -> 393,090), measured 392,946 B on a
 * clean build (+731 B over the 392,215 B of `main`). The list screen gains a
 * small page script that mounts the EXISTING `delivery-progress-client.ts`
 * (stream, polling fallback, refresh, text connection state, rate-limited
 * announcements: nothing is copied), which gains a `data-count-keys` option so
 * the same module serves another topic's counters, plus two pure helpers
 * (`parsePolicyScope`, `policyScopeValue`) the settings script reuses for the
 * picker. Margin 144 B, as above.
 *
 * Rebase note: `main` had moved to 406,260 B, so this branch's own raise
 * (+735 B, written against 392,355 B) is stacked on it, giving
 * 406,995 B; the gate re-measures the combined bundle.
 *
 * **Raised again for Issue #1353 (challenge seam adoption)**: +325 B
 * (393,025 -> 393,350), measured 393,118 B on a clean build. The login,
 * register and accept-invitation scripts now import the SAME shared helper
 * (`public-form-challenge-client.ts`, already one chunk) and call
 * `readChallengeFields` / `focusChallengeOnRefusal`, replacing their hand-rolled
 * `cf-turnstile-response` reads; the widget markup moved server-side
 * (`PublicFormChallengeWidget.astro`), so it costs no client bytes. No
 * per-page duplication of the helper. Margin 232 B.
 *
 * Rebase note: `main` had moved to 406,995 B, so this branch's own raise
 * (+325 B, written against 393,025 B) is stacked on it, giving
 * 407,320 B; the gate re-measures the combined bundle.
 *
 * **Raised again for Issue #1162** (email queue, webhooks and quarantine
 * screens): +3,525 B (393,025 -> 396,550), measured 396,481 locally. Two page
 * scripts, each on its own screen only: `/admin/email-queue` (cancel one
 * message, 754 B) and `/admin/email-webhooks` (issue or rotate a callback
 * address, revoke it, confirm or dismiss a quarantined event; 2,398 B), plus
 * the "use the deployment sender" control in the existing senders script. They
 * duplicate nothing: lifecycle, key source and confirmation are the shared
 * `admin-form-client.ts`, `admin-idempotency-key.ts` and
 * `confirm-dialog-client.ts`. 69 B of margin for the local/CI build difference.
 *
 * Rebase note: `main` had moved to 406,995 B, so this branch's own raise
 * (+3,525 B, written against 393,025 B) is stacked on it, giving
 * 410,520 B; the gate re-measures the combined bundle.
 *
 * Rebase note: `main` had moved to 407,320 B, so this branch's own raise
 * (+3,525 B, written against 406,995 B) is stacked on it, giving
 * 410,845 B; the gate re-measures the combined bundle.
 *
 * **Raised for Issue #1215** (the platform claim-release screen): +2,375 B
 * (393,025 -> 395,400), measured 395,240 B on a clean build, so the margin is
 * 160 B, as above. `main` was already at the ceiling (the first screen with a
 * script of its own was always going to cross it). The cost is ONE new page
 * script, `channel-account-claims.astro_astro_type_script_index_0_lang.*.js`
 * (2,188 B minified): the form submit, the inline step-up retry that keeps the
 * same `Idempotency-Key`, and the error-code mapping. It imports the shared
 * `admin-form-client`, `admin-idempotency-key` and `channel-accounts-screen`
 * chunks that the account detail screen already ships, so there is no new
 * shared helper and no duplication to recover; every string it shows is
 * rendered by the server into `data-*` attributes (HTML, not bundle).
 *
 * Rebase note: `main` had moved to 406,995 B, so this branch's own raise
 * (+2,375 B, written against 393,025 B) is stacked on it, giving
 * 409,370 B; the gate re-measures the combined bundle.
 *
 * Rebase note: `main` had moved to 410,845 B, so this branch's own raise
 * (+2,375 B, written against 406,995 B) is stacked on it, giving
 * 413,220 B; the gate re-measures the combined bundle.
 *
 * **Raised again for Issue #1521** (the email test send): +1,440 B (396,550 ->
 * 397,990), measured 397,912 locally. One form handler in the existing
 * `/admin/email-senders` script (the masked-recipient label, the confirmation
 * and the error mapping); nothing is duplicated, the confirmation, the key
 * source and the request are the shared client modules. 78 B of margin for the
 * local/CI build difference. Stacked on #1162 (PR #1523): rebase onto `main`
 * once that lands and re-measure.
 *
 * Rebase note: `main` had moved to 410,845 B, so this branch's own raise
 * (+1,440 B, written against 396,550 B) is stacked on it, giving
 * 412,285 B; the gate re-measures the combined bundle.
 *
 * Rebase note: `main` had moved to 413,220 B, so this branch's own raise
 * (+1,440 B, written against 410,845 B) is stacked on it, giving
 * 414,660 B; the gate re-measures the combined bundle.
 *
 * **Raised for the #1166 write screens** (create, edit, restore, merge review,
 * conversion): +6,255 B (388,085 -> 394,340), measured 394,200 B on a clean
 * build (`main` sat at 387,945 B), margin 140 B as above. Five page scripts,
 * each on its own screen only (`/admin/crm-leads/new`, `/deleted`, and under a
 * lead `/edit`, `/merge`, `/conversion`), about 1,250 B apiece: each reads its
 * form, sends ONE or TWO idempotent writes and maps the API's error codes to
 * the sentences the server translated. The lifecycle is the shared
 * `admin-form-client.ts`, the key source the shared `admin-idempotency-key.ts`,
 * the confirmation the shared `confirm-dialog-client.ts`, and the three helpers
 * the screens have in common live once in `crm-leads-write-client.ts`
 * (`readMessages`, `failureText`, `createInstantSource`), so there is no
 * per-screen duplication left to recover. The list and detail ship no new
 * script (a link is markup).
 *
 * Rebase note: `main` had moved to 393,025 B, so this branch's own raise
 * (+6,255 B, written against 388,085 B) is stacked on it, giving
 * 399,280 B; the gate re-measures the combined bundle.
 *
 * Rebase note: `main` had moved to 400,900 B, so this branch's own raise
 * (+6,255 B, written against 393,025 B) is stacked on it, giving
 * 407,155 B; the gate re-measures the combined bundle.
 *
 * Rebase note: `main` had moved to 414,660 B, so this branch's own raise
 * (+6,255 B, written against 400,900 B) is stacked on it, giving
 * 420,915 B; the gate re-measures the combined bundle.
 *
 * **Raised for Issue #1477 part 2** (the submission reveal control): +1,990 B
 * (393,025 -> 395,015), measured 394,897 B on a clean build of `main` plus this
 * change, margin 118 B. All of it is in the `/admin/website-engagement/[id]`
 * page script (the confirmed reveal POST, the text-only panel, its Hide, timeout
 * and `pagehide` clearing, and the pure error/field model
 * `website-engagement-reveal-model.ts`) plus one CSS rule for the message. The
 * lifecycle is the shared `admin-form-client.ts` and the confirmation the shared
 * `confirm-dialog-client.ts`, so there is no per-screen duplication to recover.
 * Issue #1477 part 1 (PR #1489) raises the same constant for the sources screen:
 * whichever merges second re-measures and stacks the two raises.
 *
 * Rebase note: `main` had moved to 414,660 B, so this branch's own raise
 * (+1,990 B, written against 393,025 B) is stacked on it, giving
 * 416,650 B; the gate re-measures the combined bundle.
 *
 * Rebase note: `main` had moved to 420,915 B, so this branch's own raise
 * (+1,990 B, written against 414,660 B) is stacked on it, giving
 * 422,905 B; the gate re-measures the combined bundle.
 *
 * **Raised for Issue #1486** (the crm_follow_up rule editor's pickers): about +1,734 B
 * (406,260 -> 407,994, main sitting within its own 140 B margin), measured 407,854 B on a clean build. The cost is the
 * four server-rendered selects (assignee, escalation recipient, pipeline filter,
 * sample pipeline) and the page script's one `initPicker` loop: a paged GET of
 * `rules/eligible-staff` / `rules/pipeline-options`, options written with
 * `textContent`, and the saved value kept selectable; the option rules
 * themselves are the pure, unit-tested `src/lib/ui/crm-follow-up-picker.ts`.
 * It replaces four typed-id text boxes. Margin 140 B, as above.
 *
 * Rebase note: `main` had moved to 422,905 B, so this branch's own raise
 * (+1,734 B, written against 406,260 B) is stacked on it, giving
 * 424,639 B; the gate re-measures the combined bundle.
 *
 * **Issue #1461 (per-module allowances).** The effective APP budget is
 * `APP_BUDGET_BYTES` PLUS the `clientAssetAllowance.appBytes` the registered
 * modules declare on their descriptors (see `collectModuleAllowances`), so a
 * module that ships a screen script stops editing THIS number and the rebase
 * notes above stop colliding. This figure fell by 7,356 B (406,995 ->
 * 399,639) when two raises moved onto their owners: `website_engagement`
 * (+5,360 B, #1477) and `omnichannel_inbox` (+1,996 B = 735 B for #1164 +
 * 1,261 B for #1486). The sum is unchanged, 406,995 B, which
 * `tests/client-asset-budget.test.ts` pins. The remaining history above is
 * left in place; migrating more raises is a per-module follow-up that must keep
 * that sum.
 *
 * Rebase note: `main` had moved to 424,639 B, so this branch's own raise
 * (+-7,356 B, written against 406,995 B) is stacked on it, giving
 * 417,283 B; the gate re-measures the combined bundle.
 *
 * **Raised for Issue #1154** (the three non-OAuth channel-account write
 * screens): +7,400 B (414,660 -> 422,060), measured 421,976 B locally. One new
 * browser module, `channel-accounts-write-client` (7,647 B minified), carrying
 * three forms: register a token or device account, who may operate an account
 * (access mode, role change, add/remove with its error mapping) and the
 * capability evidence form with its review step. It is imported by the list and
 * the detail script of the same module; the request, the key source, the
 * single-flight and the typed confirmation are the shared client modules, so
 * nothing is duplicated. Raised centrally because the per-module allowance of
 * #1461 (PR #1603) is not on `main` yet: once it lands, this growth belongs in
 * the `channel_accounts` descriptor allowance and this raise should be taken
 * back. 84 B of margin for the local/CI build difference.
 *
 * Rebase note: `main` had moved to 417,283 B, so this branch's own raise
 * (+7,400 B, written against 414,660 B) is stacked on it, giving
 * 424,683 B; the gate re-measures the combined bundle.
 *
 * **Raised for Issue #1722** (`.admin-form` checkbox rules scoped under the
 * form and field): CI measured the APP surface 12 B over the effective budget;
 * +152 B (12 B + the usual 140 B margin).
 *
 * **Raised for Issue #1724** (multi-selects become checkbox lists): +1,679 B
 * (417,283 -> 418,962). CI measured the APP surface at 427,572 B against an
 * effective budget of 426,033 B (central + module allowances), 1,539 B over;
 * the cost is the shared `CheckboxChoiceList` component (fieldset, one labelled
 * checkbox per option, a filter box past eight options) and its client
 * behaviour `src/lib/ui/checkbox-choice-list-client.ts`, used by the
 * invitations and machine-credentials screens. It is a core admin component,
 * not a module screen, so the raise lands here rather than on a descriptor's
 * `clientAssetAllowance`. Margin 140 B, as above.
 *
 * Rebase note: `main` had moved to 424,683 B, so this branch's own raise
 * (+1,679 B, written against 417,283 B) is stacked on it, giving
 * 426,362 B; the gate re-measures the combined bundle.
 *
 * Rebase note: `main` had moved to 424,835 B, so this branch's own raise
 * (+1,679 B, written against 424,683 B) is stacked on it, giving
 * 426,514 B; the gate re-measures the combined bundle.
 *
 * Rebase note (2026-12-07): after `main` moved again, CI measured the APP
 * surface 203 B over the effective budget with this branch's checkbox choice
 * list; the raise grows by +343 B (203 B + the usual 140 B margin).
 *
 * Rebase note: `main` had moved to 426,514 B, so this branch's own raise
 * (+343 B, written against 426,362 B) is stacked on it, giving
 * 426,857 B; the gate re-measures the combined bundle.
 *
 * **Raised for Issue #1723** (every System admin button carries a button class;
 * `.admin-form` direct-child buttons align to the end and a bare submit still
 * reads as primary): CI measured the APP surface 503 B over the effective
 * budget; +643 B (503 B + the usual 140 B margin).
 *
 * **Raised for Issue #1784** (the auth brand panel reads brand tokens instead
 * of literal colours): four `var(--color-...)` references replace four
 * 7-byte hex literals, about +75 B of minified CSS (estimated, not measured:
 * the local build is over the 60 s CI limit); +215 B (75 B + the usual 140 B
 * margin). If CI measures a different delta, adjust this figure to it.
 *
 * **Raised for Issue #1725** (field hints become `.admin-field-hint` tied to
 * their field; one rule makes a hint in the wrapping `.admin-create-form` take
 * its own line): about 110 B of minified CSS; +250 B (110 B estimate + the
 * usual 140 B margin). Estimated locally (a build takes over 60 s, so CI
 * re-measures).
 *
 * Rebase note: `main` had moved to 427,715 B, so this branch's own raise
 * (+250 B, written against 427,500 B) is stacked on it, giving
 * 427,965 B; the gate re-measures the combined bundle.
 *
 * **Raised for Issue #1726** (the form card: `.admin-form-card-layout`,
 * `-title`, `-body`, `-footer`, `-note`, `-actions`, `-aside`): about 1,550 B
 * of minified CSS, hand-measured from the added rules; +1,690 B (1,550 B
 * estimate + the usual 140 B margin), stacked on the #1725 raise. CI
 * re-measures.
 *
 * Rebase note: `main` had moved to 427,965 B, so this branch's own raise
 * (+1,690 B, written against 427,750 B) is stacked on it, giving
 * 429,655 B; the gate re-measures the combined bundle.
 *
 * **Raised for Issue #1779** (sidebar sections as nested folds,
 * `.admin-sidebar-subgroup*` in `admin.css`): +573 B of minified CSS
 * (six new rules, no script: the section fold is a native `<details>`);
 * stacked on the #1726 raise, 429,655 -> 430,228. Estimated, not re-measured
 * on the rebased tree (the local build is over the 60 s CI limit); CI
 * re-measures the combined bundle.
 *
 * **Raised for Issue #1780** (sidebar tools: filter, show all, collapse all,
 * remembered closed folds): +3,661 B, stacked on the #1779 raise
 * (430,228 -> 433,889). The cost is the one browser module
 * `src/lib/ui/admin-sidebar-tools.ts` (loaded by the layout's existing script,
 * so no new request) plus the `.admin-sidebar-tools*` rules in the shared
 * stylesheet; the branch measured 3,521 B over its effective budget, plus the
 * usual 140 B margin. The delta was measured against the pre-rebase base, so
 * on the stacked tree this is an estimate and CI re-measures the combined
 * bundle.
 *
 * **Raised again on 7 December 2026 for the #1780 E2E fix**: +200 B
 * (433,889 -> 434,089). The theme toggle script now guards its two
 * `localStorage` accesses (two small try/catch functions, about 130 B
 * minified); the branch had only the 140 B margin left. Estimated, not
 * measured (the local build is over the 60 s CI limit); CI re-measures.
 *
 * **Raised for Issue #1782** (descriptor-declared topbar indicator slot):
 * +2,227 B, stacked on the #1780 raise as it stands after its 7 December 2026 E2E fix
 * (434,089 -> 436,316). The cost is the
 * one generic poller `src/lib/ui/admin-topbar-indicators.ts` (loaded by the
 * layout's existing script, a no-op when no indicator is drawn) plus the
 * `.admin-topbar-indicator*` rules in the shared stylesheet; the branch
 * measured 2,087 B over its effective budget, plus the usual 140 B margin. The
 * delta was measured against the pre-rebase base, so on the stacked tree this
 * is an estimate and CI re-measures the combined bundle.
 *
 * **Raised for Issue #1728** (row actions: one primary button plus a "more"
 * menu, with `src/lib/ui/row-actions-client.ts` shared by three screens):
 * about 1,180 B of minified CSS and 2,600 B of minified script, hand-measured;
 * +4,100 B (about 3,950 B including the three page scripts' import lines + the
 * usual 140 B margin), stacked on the #1726 raise. CI re-measures.
 *
 * Rebase note: `main` had moved to 436,316 B, so this branch's own raise
 * (+4,100 B, written against 429,440 B) is stacked on it, giving
 * 440,416 B; the gate re-measures the combined bundle.
 *
 * **Raised for Issue #2222** (the top bar at phone widths, and four screens
 * that were too wide at 320px for reasons of their own): +231 B
 * (440,416 -> 440,647). All of it is CSS: the phone rules for the top bar row
 * in `src/styles/admin.css` and `ThemeToggle.astro`, the dashboard card header
 * that wraps, the button label that may wrap below 360px, and `overflow-wrap`
 * on the hint paragraphs. On the branch alone CI measured the APP surface
 * 290 B over the effective budget (468,236 B against 467,946 B). Issue #2223
 * landed first and took 199 B off the surface, which leaves 91 B over; 91 B
 * plus the usual 140 B margin. The gate re-measures the combined bundle.
 *
 * **Raised for Issue #2278** (saving an ad or a homepage section no longer moves
 * its schedule): +343 B (440,647 -> 440,990). Only the browser knows the
 * reader's timezone, so a stored time has to be shown by a script:
 * `showStoredDateTimes()` is new, and `localDateTimeToInstant()` gives an
 * untouched control its stored time back, both in
 * `src/lib/ui/admin-form-client.ts`. Measured on the branch with #2274 merged,
 * the APP surface is 468,380 B, 203 B over the effective budget of 468,177 B;
 * 203 B plus the usual 140 B margin. The gate re-measures the combined bundle.
 */
export const APP_BUDGET_BYTES = 440_990;

/**
 * Largest file at baseline 16,800 B (2026-08-05) + 25% was 21,000 B.
 *
 * **Raised to 27,000 B on 15 August 2026, and the reason is not "it grew".**
 * The per-file rule's stated premise — quoted in its own failure message — is
 * that "a single file this size usually means an island bundled a dependency".
 * That premise is what makes the rule sharp, and it does not hold for the file
 * that broke it: `admin.css` is the admin's SHARED stylesheet, parsed once and
 * cached across every screen, and it grew because it was missing half its
 * vocabulary. 125 classes used by the admin templates — every button, the
 * entire dashboard, the card/form system, `.visually-hidden` — had no rule at
 * all, so `/admin/account` and thirteen settings forms rendered as raw browser
 * controls.
 *
 * Splitting it to satisfy the old number was considered and rejected: two
 * stylesheets on every admin page cost a request and save nothing, so it would
 * improve the metric while making the thing the metric exists to protect
 * slightly worse.
 *
 * The surface budgets were deliberately NOT raised for it. The ceiling that
 * actually bounds what a reader downloads still binds at its own value, so
 * that change bought shape, not headroom.
 */
export const PER_FILE_BUDGET_BYTES = 27_000;

/**
 * ADR-0120 — a per-file allowance for STYLESHEETS, separate from the one above.
 *
 * The rule above states its own premise in its own failure message: "a single
 * file this size usually means an island bundled a dependency". That premise is
 * what makes it sharp, and it is a premise about JAVASCRIPT. It has now been
 * broken twice by the same non-dependency — `admin.css`, the admin's shared
 * stylesheet — and both times the docblock had to explain that the rule did not
 * really mean this file.
 *
 * A rule that needs an essay each time it fires is measuring the wrong thing.
 * So the number is split by what the file IS:
 *
 *   - JS keeps 27,000. That is the dependency-catching number, and it stays
 *     exactly as tight as it was. Nothing about this change relaxes it.
 *   - CSS gets its own, sized to the one stylesheet every admin page shares.
 *
 * Measured after the redesign: `_astro/AdminLayout.*.css` is 39,903 B. It is
 * one file on purpose — the alternative considered and rejected in the block
 * above (two stylesheets on every admin page) costs a request and saves
 * nothing. 44,000 is measured + ~10%, wider than the surface budgets' margins
 * because a design system's stylesheet grows in vocabulary rather than in
 * features, and a 4,000 B margin here is about thirty new component rules.
 *
 * What this does NOT excuse: a stylesheet growing because 47 screens each
 * carry their own copy of the same rules. That is the Issue #552 shape in CSS,
 * and it shows up in `APP_BUDGET_BYTES`, not here.
 *
 * **Raised to 52,000 on 21 September 2026 (awcms-one#170)** for the same
 * reason `APP_BUDGET_BYTES` was raised alongside it: the dark sidebar tokens
 * and eight new shared primitives this file gained are vocabulary, not
 * duplication (see that constant's docblock for the full accounting).
 * Measured after the restyle: `_astro/AdminLayout.*.css` is 47,240 B. 52,000
 * is measured + ~10%, the same margin this constant's previous raise used.
 *
 * **Raised to 57,300 on 29 September 2026 (Issue #854 part 1)** for the same
 * reason `APP_BUDGET_BYTES` was raised alongside it: `ConfirmDialog`,
 * `SettingsSaveBar`, and `ReasonPanel` (ADR-0125) are three new shared
 * `<dialog>`/save-bar components every admin screen can adopt, added to
 * `admin.css` rather than duplicated per screen. Measured after the addition:
 * `_astro/AdminLayout.*.css` is 52,089 B. 57,300 is measured + ~10%, the same
 * margin this constant's previous raises used.
 *
 * **Lowered to 56,800 for Issue #866** (wave 7 of #858, the final sweep):
 * retiring the legacy `.stat-card`/`.stat-grid`/`.status-badge`/`.status-dot`
 * rule blocks from `admin.css`/`admin-screens.css` (see `APP_BUDGET_BYTES`'s
 * own docblock for the consumer list) shrinks the bundled `AdminLayout.*.css`
 * chunk. Measured after the retirement: `_astro/AdminLayout.*.css` is
 * 51,594 B. 56,800 is measured + ~10%, the same margin this constant's
 * previous raises used.
 *
 * **Raised to 64,000 on 7 December 2026 (Issue #1726)** for shared vocabulary,
 * not duplication: the admin form card (`.form-card` and its header/body/footer
 * parts, #1726) joins the field-hint, checkbox choice list, and button-class
 * rules added to `admin.css` by #1793, #1751, and #1742, each replacing
 * per-screen markup. Measured after the addition: `_astro/AdminLayout.*.css`
 * is 58,177 B. 64,000 is measured + ~10%, the same margin this constant's
 * previous raises used.
 *
 * **Issue #1779 (sidebar section fold) needs no raise** here: its six
 * `.admin-sidebar-subgroup*` rules add about 0.6 KB to the shared stylesheet,
 * and the 64,000 B ceiling above still leaves about 5.8 KB over the 58,177 B
 * measured for #1726. Estimate; CI measures the rebased tree.
 *
 * **Issue #1780 (sidebar tools rules) needs no raise either**: the branch
 * measured 783 B over its own previous ceiling, and #1779 plus #1780 together
 * add about 1.5 KB, so the stacked stylesheet is about 59.7 KB, under the
 * 64,000 B ceiling. Estimate; CI measures the rebased tree.
 *
 * **Issue #1782 (topbar indicator rules) needs no raise either**: the branch
 * measured 618 B over its own previous ceiling, so the three sidebar and
 * topbar additions together add about 2.1 KB to the 58,177 B measured for
 * #1726, about 60.3 KB, under the 64,000 B ceiling. Estimate; CI measures the
 * rebased tree.
 */
export const PER_FILE_CSS_BUDGET_BYTES = 64_000;

/**
 * ADR-0120 — the typeface, budgeted separately from everything else.
 *
 * `scripts/client-asset-budget.ts` used to say, in the section explaining why
 * nothing is excluded, that "no fonts are shipped". That is no longer true, and
 * the honest response is a budget rather than a silent exclusion — which is
 * exactly what that section asked for: "the right response is a deliberate
 * exclusion recorded here, not a silent one."
 *
 * ## Why not just count them in `APP_BUDGET_BYTES`
 *
 * Because that budget measures a specific thing, and it says so: "it keeps the
 * old total's job of catching slow growth one admin screen at a time". 104,004 B
 * of fonts inside a 193,500 B ceiling would leave ~89,000 B for a surface
 * currently at ~211,000 — i.e. the budget would have to roughly double, and a
 * doubled ceiling detects nothing. One 104 KB step change would have destroyed
 * the instrument that catches 600 B steps.
 *
 * The two also behave differently in ways that matter to the premise. App JS/CSS
 * grows monotonically, one screen at a time, invisibly. A typeface is chosen
 * once, is `unicode-range`-gated so most of it is conditional, and is cached
 * across every page of every visit. They are not the same kind of weight and one
 * number cannot mean both.
 *
 * ## Measured
 *
 * ```
 * public-sans-latin.woff2          26,832 B   always
 * public-sans-latin-ext.woff2      18,472 B   conditional (unicode-range)
 * public-sans-italic-latin.woff2   15,644 B   conditional (italic text only)
 * jetbrains-mono-latin.woff2       31,432 B   always
 * jetbrains-mono-latin-ext.woff2   11,624 B   conditional (unicode-range)
 *                                 ---------
 *                                 104,004 B   58,264 B of it unconditional
 * ```
 *
 * 112,000 is measured + ~7.7%: room for ONE more subset, not for a second
 * family. Adding a third typeface should have to argue for itself here.
 *
 * Latin only — no Cyrillic, Greek or Vietnamese subsets — because the catalogue
 * ships `en` and `id`. A locale needing another script has to add its subsets,
 * and this ceiling is where that decision becomes visible.
 */
export const FONT_BUDGET_BYTES = 112_000;

/**
 * `font` joins the two surface audiences (ADR-0120).
 *
 * It is an AUDIENCE rather than an exclusion for a reason the reader budget
 * depends on: a font is not weightless, it is weight charged to a DIFFERENT
 * meter. Excluding fonts would mean a future `@font-face` added to
 * `css/public-content.css` — which readers do download — would go uncounted
 * against anything at all.
 */
/**
 * Issue #1461 — the central CEILINGS on what module descriptors may add to the
 * APP budget through `clientAssetAllowance`.
 *
 * A descriptor can only ADD room under these; neither is reachable from a
 * descriptor, so a module cannot widen its own cap. They bound the two ways a
 * declaration could swallow the gate: one module declaring an absurd figure,
 * and many modest declarations summing to a budget that detects nothing.
 * Raising either is a reviewed edit HERE, with a reason.
 *
 * What an allowance can NOT touch: the READER budget (ADR-0101: what a public
 * visitor downloads stays as tight as ever), the FONT budget, and the per-file
 * ceilings. Only the APP audience (admin, auth, landing) has module-level room.
 */
export const MODULE_ASSET_ALLOWANCE_CEILING_BYTES = 12_000;
export const TOTAL_MODULE_ASSET_ALLOWANCE_CEILING_BYTES = 120_000;

/** Shortest accepted `reason`: long enough to name the screen/feature. */
export const MODULE_ASSET_ALLOWANCE_MIN_REASON_LENGTH = 20;

export type AllowanceModule = {
  key: string;
  clientAssetAllowance?: ModuleClientAssetAllowance;
};

export type AllowanceSummary = {
  /** Sum of every VALID declared allowance. */
  totalBytes: number;
  /** One line per refused declaration; the gate fails when non-empty. */
  problems: string[];
};

/**
 * Sums the registered modules' allowances, refusing a malformed or over-ceiling
 * declaration. A refused declaration contributes NOTHING (fail closed: the
 * budget stays as tight as it would be without it) and is reported.
 *
 * Pure and exported so the tests drive it with planted modules.
 */
export function collectModuleAllowances(
  modules: readonly AllowanceModule[],
  ceilings: {
    perModuleBytes: number;
    totalBytes: number;
  } = {
    perModuleBytes: MODULE_ASSET_ALLOWANCE_CEILING_BYTES,
    totalBytes: TOTAL_MODULE_ASSET_ALLOWANCE_CEILING_BYTES
  }
): AllowanceSummary {
  const problems: string[] = [];
  let totalBytes = 0;

  for (const module of modules) {
    const allowance = module.clientAssetAllowance;
    if (allowance === undefined) continue;

    const { appBytes, reason } = allowance;

    if (!Number.isSafeInteger(appBytes) || appBytes <= 0) {
      problems.push(
        `module ${module.key}: clientAssetAllowance.appBytes must be a positive integer, got ${String(appBytes)}.`
      );
      continue;
    }

    if (appBytes > ceilings.perModuleBytes) {
      problems.push(
        `module ${module.key}: clientAssetAllowance.appBytes ${appBytes} exceeds the per-module ceiling of ${ceilings.perModuleBytes} (MODULE_ASSET_ALLOWANCE_CEILING_BYTES in scripts/client-asset-budget.ts). A descriptor cannot raise its own cap.`
      );
      continue;
    }

    if (
      typeof reason !== "string" ||
      reason.trim().length < MODULE_ASSET_ALLOWANCE_MIN_REASON_LENGTH
    ) {
      problems.push(
        `module ${module.key}: clientAssetAllowance.reason must say what the weight bought (at least ${MODULE_ASSET_ALLOWANCE_MIN_REASON_LENGTH} characters).`
      );
      continue;
    }

    totalBytes += appBytes;
  }

  if (totalBytes > ceilings.totalBytes) {
    problems.push(
      `the module allowances sum to ${totalBytes} B, over the central ceiling of ${ceilings.totalBytes} B (TOTAL_MODULE_ASSET_ALLOWANCE_CEILING_BYTES). Many modest declarations must not add up to a budget that detects nothing.`
    );
    // Over the sum ceiling the allowances count for nothing at all.
    totalBytes = 0;
  }

  return { totalBytes, problems };
}

export type Audience = "reader" | "app" | "font";

export type ClientAsset = { path: string; bytes: number };

export type Measurement = { totalBytes: number; files: ClientAsset[] };

export type Budget = {
  readerBudgetBytes: number;
  appBudgetBytes: number;
  fontBudgetBytes: number;
  perFileBudgetBytes: number;
  perFileCssBudgetBytes: number;
  /**
   * Issue #1461 — module-declared room for the APP audience, from
   * `collectModuleAllowances`. Omitted = 0 = exactly the budget as it was.
   */
  moduleAppAllowanceBytes?: number;
  /** Refused allowance declarations; any entry fails the gate. */
  moduleAllowanceProblems?: readonly string[];
};

export type BudgetReport = {
  ok: boolean;
  totalBytes: number;
  readerBytes: number;
  appBytes: number;
  fontBytes: number;
  overReader: boolean;
  overApp: boolean;
  overFont: boolean;
  /** `appBudgetBytes` plus the module allowances actually applied. */
  effectiveAppBudgetBytes: number;
  moduleAppAllowanceBytes: number;
  moduleAllowanceProblems: string[];
  /** Each carries the budget it broke, so the message can name the right one. */
  oversizedFiles: (ClientAsset & { budgetBytes: number })[];
  /** `public/` files present in the build but absent from the registry. */
  undeclared: ClientAsset[];
  /** Registry entries with no file in the build. */
  missing: string[];
  empty: boolean;
};

/**
 * Which budget an asset counts against.
 *
 * `_astro/*` is structural: it is Vite output for `.astro` pages, and no
 * public content route has one. Everything else came from `public/` and must
 * be declared — `undefined` here is what the gate turns into a failure, so a
 * new file cannot enter the build unclassified.
 */
export function classifyAsset(
  assetPath: string,
  registry: Readonly<Record<string, Audience>> = PUBLIC_ASSET_AUDIENCE
): Audience | undefined {
  const normalised = assetPath.split(path.sep).join("/");
  if (normalised.startsWith("_astro/")) return "app";
  return registry[normalised];
}

/**
 * Walk `root` recursively and size every regular file.
 *
 * Rejects when `root` does not exist — the caller decides how loudly. Files
 * come back sorted largest-first so failure output and "top 5" reporting need
 * no second sort.
 */
export async function measureClientAssets(root: string): Promise<Measurement> {
  const files: ClientAsset[] = [];

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        await walk(absolute);
      } else if (entry.isFile()) {
        const info = await stat(absolute);
        files.push({ path: path.relative(root, absolute), bytes: info.size });
      }
    }
  }

  await walk(root);

  files.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));

  return {
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    files
  };
}

/**
 * Deployment brand override (#1355) is DEPLOYMENT DATA, not upstream code
 * growth. The budgets measure the latter, so the bytes the override adds are
 * not counted: the carrier stylesheets (those holding the shipped token
 * block) are reduced by the exact byte length of the CSS the build transform
 * appended (`renderBrandOverrideCss`, deterministic). That length is an upper
 * bound of what survives minification, so at most the minifier's saving on the
 * override (well under 1 kB) is forgiven in addition. The override's size is
 * itself bounded by the token allow-list + 7-char hex values (asserted in
 * tests/client-asset-budget.test.ts). No override file = no adjustment.
 */
export function discountBrandOverride(
  measurement: Measurement,
  carrierPaths: ReadonlySet<string>,
  overrideBytes: number
): Measurement {
  if (overrideBytes <= 0 || carrierPaths.size === 0) return measurement;

  const files = measurement.files.map((file) =>
    carrierPaths.has(file.path.split(path.sep).join("/"))
      ? { ...file, bytes: Math.max(0, file.bytes - overrideBytes) }
      : file
  );

  return {
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    files
  };
}

async function brandOverrideDiscount(
  measurement: Measurement
): Promise<Measurement> {
  if (!(await Bun.file(BRAND_OVERRIDE_FILE).exists())) return measurement;

  const override = parseBrandOverride(
    JSON.parse(await Bun.file(BRAND_OVERRIDE_FILE).text()),
    await Bun.file("src/styles/tokens.css").text()
  );
  const overrideBytes = Buffer.byteLength(renderBrandOverrideCss(override));
  const carriers = new Set<string>();

  for (const file of measurement.files) {
    const normalised = file.path.split(path.sep).join("/");

    if (
      normalised.startsWith("_astro/") &&
      normalised.endsWith(".css") &&
      (await Bun.file(path.join(CLIENT_DIST, file.path)).text()).includes(
        "--color-primary-strong:"
      )
    ) {
      carriers.add(normalised);
    }
  }

  return discountBrandOverride(measurement, carriers, overrideBytes);
}

export function evaluateBudget(
  measurement: Measurement,
  budget: Budget = {
    readerBudgetBytes: READER_BUDGET_BYTES,
    appBudgetBytes: APP_BUDGET_BYTES,
    fontBudgetBytes: FONT_BUDGET_BYTES,
    perFileBudgetBytes: PER_FILE_BUDGET_BYTES,
    perFileCssBudgetBytes: PER_FILE_CSS_BUDGET_BYTES
  },
  registry: Readonly<Record<string, Audience>> = PUBLIC_ASSET_AUDIENCE
): BudgetReport {
  const empty = measurement.files.length === 0;

  let readerBytes = 0;
  let appBytes = 0;
  let fontBytes = 0;
  const undeclared: ClientAsset[] = [];

  for (const file of measurement.files) {
    const audience = classifyAsset(file.path, registry);
    if (audience === "reader") readerBytes += file.bytes;
    else if (audience === "app") appBytes += file.bytes;
    else if (audience === "font") fontBytes += file.bytes;
    else undeclared.push(file);
  }

  const present = new Set(
    measurement.files.map((file) => file.path.split(path.sep).join("/"))
  );
  const missing = Object.keys(registry).filter(
    (declared) => !present.has(declared)
  );

  const overReader = readerBytes > budget.readerBudgetBytes;
  const moduleAppAllowanceBytes = budget.moduleAppAllowanceBytes ?? 0;
  const moduleAllowanceProblems = [...(budget.moduleAllowanceProblems ?? [])];
  const effectiveAppBudgetBytes =
    budget.appBudgetBytes + moduleAppAllowanceBytes;
  const overApp = appBytes > effectiveAppBudgetBytes;
  const overFont = fontBytes > budget.fontBudgetBytes;

  /*
   * ADR-0120 — the per-file ceiling depends on what the file IS.
   *
   * Fonts are exempt from a per-file rule entirely, and that is the one
   * genuine exemption here. The rule's premise is "a single file this size
   * usually means an island bundled a dependency" — a premise about code. A
   * font subset's size is decided by the number of glyphs in a script, not by
   * anything a reviewer can split; `FONT_BUDGET_BYTES` bounds the set, which is
   * the decision that actually exists.
   */
  const oversizedFiles = measurement.files.flatMap((file) => {
    if (classifyAsset(file.path, registry) === "font") return [];

    const budgetBytes = file.path.endsWith(".css")
      ? budget.perFileCssBudgetBytes
      : budget.perFileBudgetBytes;

    return file.bytes > budgetBytes ? [{ ...file, budgetBytes }] : [];
  });

  return {
    ok:
      !empty &&
      !overReader &&
      !overApp &&
      !overFont &&
      moduleAllowanceProblems.length === 0 &&
      oversizedFiles.length === 0 &&
      undeclared.length === 0 &&
      missing.length === 0,
    totalBytes: measurement.totalBytes,
    readerBytes,
    appBytes,
    fontBytes,
    overReader,
    overApp,
    overFont,
    effectiveAppBudgetBytes,
    moduleAppAllowanceBytes,
    moduleAllowanceProblems,
    oversizedFiles,
    undeclared,
    missing,
    empty
  };
}

export function formatBytes(bytes: number): string {
  return `${bytes.toLocaleString("en-US")} B (${(bytes / 1000).toFixed(1)} kB)`;
}

/**
 * Actionable failure text: which budget broke, by how much, and the five
 * largest files — because the fix is almost always in one of them.
 */
export function formatFailure(
  report: BudgetReport,
  measurement: Measurement,
  budget: Budget
): string[] {
  const lines: string[] = ["build:asset-budget:check FAILED"];

  if (report.empty) {
    lines.push(
      `  - ${CLIENT_DIST} exists but holds no files. The build always emits ` +
        "admin CSS, so this means the build broke or the wrong directory is " +
        "being measured — never that the client got lighter."
    );
    return lines;
  }

  if (report.overReader) {
    lines.push(
      `  - READER assets ${formatBytes(report.readerBytes)} exceed the budget ` +
        `of ${formatBytes(budget.readerBudgetBytes)}. This is what a visitor ` +
        "to a public article downloads, and it is the tightest budget here on " +
        "purpose (ADR-0101). Trim it, or re-measure and raise " +
        "READER_BUDGET_BYTES in scripts/client-asset-budget.ts as a reviewed " +
        "diff that says which reader-visible feature bought the weight."
    );
  }

  if (report.overApp) {
    lines.push(
      `  - APP assets ${formatBytes(report.appBytes)} exceed the budget of ` +
        `${formatBytes(report.effectiveAppBudgetBytes)} (${formatBytes(budget.appBudgetBytes)} central + ` +
        `${formatBytes(report.moduleAppAllowanceBytes)} declared by modules). That is the admin, auth and ` +
        "landing surface. A module that ships a screen script declares its own " +
        "room with `clientAssetAllowance` on its descriptor (Issue #1461) " +
        "instead of editing the central figure. Before raising either, check whether the " +
        "growth is per-screen duplication — Issue #552 recovered 22,700 B by " +
        "moving a hand-copied lifecycle into src/lib/ui/admin-form-client.ts."
    );
  }

  for (const problem of report.moduleAllowanceProblems) {
    lines.push(`  - ${problem}`);
  }

  if (report.overFont) {
    lines.push(
      `  - FONT assets ${formatBytes(report.fontBytes)} exceed the budget of ` +
        `${formatBytes(budget.fontBudgetBytes)}. Before raising ` +
        "FONT_BUDGET_BYTES, check WHICH subsets grew: a new script (Cyrillic, " +
        "Greek, Vietnamese) is a real decision tied to a locale the catalogue " +
        "actually ships, while a second FAMILY needs to argue against the two " +
        "already here. See ADR-0120."
    );
  }

  for (const file of report.undeclared) {
    lines.push(
      `  - ${file.path} (${formatBytes(file.bytes)}) is in the build but not ` +
        "in PUBLIC_ASSET_AUDIENCE. Declare it 'reader' (a public content page " +
        "links it), 'app' (only an admin/auth page reaches it) or 'font' (a " +
        "@font-face source) in scripts/client-asset-budget.ts. An " +
        "unclassified asset is one nobody has decided the audience of, which " +
        "is how reader weight grew unseen."
    );
  }

  for (const declared of report.missing) {
    lines.push(
      `  - PUBLIC_ASSET_AUDIENCE declares ${declared}, which the build did ` +
        "not emit. Either public/ lost the file and the entry should go, or " +
        "the build is wrong. A registry describing files that no longer " +
        "exist is the decay this gate exists to stop."
    );
  }

  for (const file of report.oversizedFiles) {
    // The message names the budget the file ACTUALLY broke. Reporting a
    // stylesheet against the JS number is how the per-file rule ended up
    // needing an essay each time it fired — see PER_FILE_CSS_BUDGET_BYTES.
    const constantName = file.path.endsWith(".css")
      ? "PER_FILE_CSS_BUDGET_BYTES"
      : "PER_FILE_BUDGET_BYTES";
    const diagnosis = file.path.endsWith(".css")
      ? "A stylesheet this size usually means screens are each carrying their own copy of shared rules; move them into the shared vocabulary in admin.css"
      : "A single file this size usually means an island bundled a dependency; split or drop it";

    lines.push(
      `  - ${file.path} is ${formatBytes(file.bytes)}, over the per-file ` +
        `budget of ${formatBytes(file.budgetBytes)}. ${diagnosis}, or raise ` +
        `${constantName} with the reasoning updated.`
    );
  }

  lines.push("  Largest files:");
  for (const file of measurement.files.slice(0, 5)) {
    lines.push(`    ${formatBytes(file.bytes).padStart(22)}  ${file.path}`);
  }

  return lines;
}

function isMissingDirectory(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** The registered modules' allowances, as the two `Budget` fields (Issue #1461). */
function moduleAllowanceBudget(): Pick<
  Budget,
  "moduleAppAllowanceBytes" | "moduleAllowanceProblems"
> {
  const summary = collectModuleAllowances(listModules());

  return {
    moduleAppAllowanceBytes: summary.totalBytes,
    moduleAllowanceProblems: summary.problems
  };
}

async function main(): Promise<void> {
  const budget: Budget = {
    readerBudgetBytes: READER_BUDGET_BYTES,
    appBudgetBytes: APP_BUDGET_BYTES,
    fontBudgetBytes: FONT_BUDGET_BYTES,
    perFileBudgetBytes: PER_FILE_BUDGET_BYTES,
    perFileCssBudgetBytes: PER_FILE_CSS_BUDGET_BYTES,
    ...moduleAllowanceBudget()
  };

  let measurement: Measurement;
  try {
    measurement = await measureClientAssets(CLIENT_DIST);
  } catch (error) {
    if (isMissingDirectory(error)) {
      console.error(
        `build:asset-budget:check FAILED — ${CLIENT_DIST} tidak ada. ` +
          "Jalankan build dulu: `bun run build` (target `build` sudah " +
          "merantainya setelah `astro build`)."
      );
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  const report = evaluateBudget(
    await brandOverrideDiscount(measurement),
    budget
  );

  if (!report.ok) {
    for (const line of formatFailure(report, measurement, budget)) {
      console.error(line);
    }
    process.exitCode = 1;
    return;
  }

  console.log(
    `build:asset-budget:check OK — ${measurement.files.length} files, total ` +
      `${formatBytes(report.totalBytes)}. Reader ` +
      `${formatBytes(report.readerBytes)} within ` +
      `${formatBytes(budget.readerBudgetBytes)}; app ` +
      `${formatBytes(report.appBytes)} within ` +
      `${formatBytes(report.effectiveAppBudgetBytes)} (central ` +
      `${formatBytes(budget.appBudgetBytes)} + module allowances ` +
      `${formatBytes(report.moduleAppAllowanceBytes)}); fonts ` +
      `${formatBytes(report.fontBytes)} within ` +
      `${formatBytes(budget.fontBudgetBytes)}; largest script within ` +
      `${formatBytes(budget.perFileBudgetBytes)} and largest stylesheet ` +
      `within ${formatBytes(budget.perFileCssBudgetBytes)}.`
  );
}

if (import.meta.main) {
  await main();
}
