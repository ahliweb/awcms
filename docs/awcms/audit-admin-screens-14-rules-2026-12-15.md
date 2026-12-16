🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](audit-admin-screens-14-rules-2026-12-15.id.md)

# Static audit of the admin screens against the fourteen rules, 15 December 2026

> **What this is.** The recorded result of the exit criterion of
> [epic #1786](https://github.com/ahliweb/awcms/issues/1786): "a static audit of
> the System and product screens against the 14 rules". The rules are in
> [Part 14](14_ui_ux_design_system.md#fourteen-mandatory-screen-rules). The audit
> is `bun run admin:ux-rules:audit` (`scripts/admin-ux-rules-audit.ts`, checks in
> `scripts/lib/admin-ux-rules.ts`, fixtures in
> `tests/admin-ux-rules-audit.test.ts`). It was run on `main` at `81748bcb`.
> **This PR fixes no screen.** Each failing rule needs its own small fix PR.

## Verdict

**The exit criterion is not met.** Of the 108 screens under `src/pages/admin/**`
(System and product screens share one shell, so one scan covers both), the
first run (15 December, `main` at `81748bcb`) found failures in 9 of the 12
rules a machine can decide. **Update, 16 December (issue #2121):** rules 1, 4,
5, 8 and 12 are fixed and now fail `bun run check` through
`admin:ux-rules:check` (the audit with `--gate`; the list is `GATED_RULES` in
`scripts/lib/admin-ux-rules.ts` and only grows). Rules 2, 3, 6 and 7 still fail
and stay report-only; the plain `admin:ux-rules:audit` still exits 1 until they
are cleared. Two rules (9, 11) cannot be decided from source and stay manual.
The table below shows the state after #2121.

## How to read the numbers

The audit reads source and does not render. Rules marked **static** have a
precise textual definition; rules marked **heuristic** measure a proxy and may
report a screen that is compliant in another way (a list built by a client
script, a state hidden behind a shared component). A finding is a candidate:
confirm it on screen before fixing it, as Part 14 already says. A **pass** on a
heuristic rule means only "no sign of a violation in source".

## Result per rule

| Rule | Kind      | Result | Findings (files) | What the audit looks at                                                                                                       |
| ---- | --------- | ------ | ---------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 1    | static    | PASS   | 0                | A second `.btn-primary` inside the nearest form, dialog or card                                                               |
| 2    | static    | FAIL   | 103 (47)         | `<button>` without a `btn`/`button` class                                                                                     |
| 3    | static    | FAIL   | 107 (62)         | `<form>` with no card, `AdminFormCard` or dialog ancestor (GET search forms exempt)                                           |
| 4    | static    | PASS   | 0                | `<select multiple>` (comments ignored)                                                                                        |
| 5    | heuristic | PASS   | 0                | `.admin-field-hint` never referenced by `aria-describedby`/`describedby`; `page-description` inside a form or card            |
| 6    | heuristic | FAIL   | 123 (74)         | A screen with a `<table>` and no `DataListToolbar`/search control, or no `KeysetPager`/cursor                                 |
| 7    | heuristic | FAIL   | 184 (91)         | A screen with a `<table>` that names no loading, empty, no-result or error state                                              |
| 8    | static    | PASS   | 0                | `.btn-danger` inside a table row, in a template or a script string                                                            |
| 9    | manual    | MANUAL | -                | See below                                                                                                                     |
| 10   | heuristic | PASS   | 0                | A form on a screen with no `disabled`, `fieldset`, `readonly` or `can...` at all                                              |
| 11   | manual    | MANUAL | -                | See below                                                                                                                     |
| 12   | heuristic | PASS   | 0                | A table with cells but no `data-label` anywhere                                                                               |
| 13   | static    | PASS   | 0                | Two navigation entries with different paths and the same resolved label (all registered modules)                              |
| 14   | heuristic | PASS   | 0                | Literal hex/`rgb()`/`hsl()`/`oklch()` colour in a `<style>` block or `style=` attribute (a `var(--x, #fff)` fallback is fine) |

Findings by rule 6 and 7 are counted per missing capability per screen; the
number of affected files is the figure to track.

## Offenders for the small rules (fixed, issue #2121)

The small families are now at zero and gated by `bun run check`
(`admin:ux-rules:check`, which runs the audit with `--gate`):

- **Rule 1:** a two-step review/confirm flow and an assign picker each had a
  second `.btn-primary` in the same card. The step buttons are now
  `btn-secondary`; the end-of-flow action ("Confirm and record", "Record that
  I answered") stays the one primary (`channel-accounts/[id].astro`,
  `omnichannel-inbox/[id].astro`).
- **Rule 4:** the category grid select on `blog-homepage.astro` is now a
  `CheckboxChoiceList` (the component gained an optional `checked` flag per
  option so an edit form can restore the saved selection; the API shape is
  unchanged).
- **Rule 5:** both hints were already wired, through a conditional
  `aria-describedby={cond ? "id" : undefined}` that the scanner could not
  read. Confirmed on the screens, and the scanner now resolves string
  literals inside such an expression (a fixture covers it); a hint whose id
  appears nowhere in the expression still fails.
- **Rule 8:** session revoke on `account.astro` moved into `RowActions` (a
  danger menu item under "More", keeping its confirmation). The conversion
  reversal on `crm-leads/[id]/conversion.astro` is now an outlined secondary
  submit; the destructive confirmation dialog stays the solid-red step.
- **Rule 12:** the five tables carry `data-label` on every cell and
  `data-table--stack` (sessions, access policies, dashboard usage, the three
  push-notification tables, both sidebar-menu tables).
- **Rules 2, 3, 6, 7:** unchanged and report-only. Run
  `bun run admin:ux-rules:audit -- --limit 0` for every `file:line`. They map
  to the open design issues in Part 14 (#1723 buttons, #1726 form cards, #1727
  search and paging). Rule 2 gained one finding: the new "Sign out" menu item
  carries `admin-row-menu-item` instead of a `btn` class, the same shape the
  other `RowActions` menu items already have.

## Known limits of the cleared rules

- The conversion reversal keeps its inline evidence field in the row, so the
  manual half of rule 8 (a destructive action behind "More", reason entered in
  a panel) is not met there; moving it to a reason panel is a design decision
  left open.
- The gate reads source text. A screen that builds its rows in a client
  script is checked only by the text-based rules.

## Manual rules and what a human checks

| Rule | A human must check                                                                                                                                                                         | Existing gate (partial)                      |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------- |
| 9    | The risky zone is the last block of the screen. Every roles, permissions and credentials mutation demands a fresh step-up, enforced on the server. Source text cannot prove either.        | `tests/admin-security-page-contract.test.ts` |
| 11   | Every personal value (e-mail, phone, NIK, NPWP, account number) renders masked with a sensitivity label, and revealing it is audit-logged. Which string is a personal value is a judgment. | `sensitive-reads:check`                      |

The manual half of the decidable rules also stays with a human: verb plus
object labels (2), the action bar at the foot of the card (3), consequence
check rows not ticked by default (4), page sizes 10/25/50 (6), each state
reading correctly (7), one secondary verb and a mandatory reason on destructive
actions (8), the disabled fieldset naming the missing permission (10), a render
at 360 px (12), consistent wording (13), and sizes, radii and shadows from
tokens (14).

## Not covered

- Screens whose rows or forms are built entirely by a client script (string
  templates) are seen only by the text-based checks (rules 4, 6, 7, 8, 12, 14);
  the structural checks (1, 2, 3, 5) read the template, not script strings.
- The audit does not replace the existing gates (`admin:screen-coverage:check`,
  `i18n:screens:check`, `design:token-contrast:check`, the responsive-360 e2e);
  it measures a different question and cites them.

## Next step

Clear the large families one at a time (#1723, #1726, #1727). When a rule's
findings reach zero, add its number to `GATED_RULES` in the same PR so it
cannot regress.
