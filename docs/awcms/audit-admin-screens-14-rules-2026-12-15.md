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
(System and product screens share one shell, so one scan covers both), the audit
finds failures in 9 of the 12 rules a machine can decide, and passes 3. Two
rules (9, 11) cannot be decided from source and stay manual. The script exits 1.
It is therefore **not** part of `bun run check`; it joins only when a rule's
findings reach zero and the rule can fail the build from then on.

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
| 1    | static    | FAIL   | 2 (2)            | A second `.btn-primary` inside the nearest form, dialog or card                                                               |
| 2    | static    | FAIL   | 102 (46)         | `<button>` without a `btn`/`button` class                                                                                     |
| 3    | static    | FAIL   | 107 (62)         | `<form>` with no card, `AdminFormCard` or dialog ancestor (GET search forms exempt)                                           |
| 4    | static    | FAIL   | 1 (1)            | `<select multiple>` (comments ignored)                                                                                        |
| 5    | heuristic | FAIL   | 2 (2)            | `.admin-field-hint` never referenced by `aria-describedby`/`describedby`; `page-description` inside a form or card            |
| 6    | heuristic | FAIL   | 123 (74)         | A screen with a `<table>` and no `DataListToolbar`/search control, or no `KeysetPager`/cursor                                 |
| 7    | heuristic | FAIL   | 184 (91)         | A screen with a `<table>` that names no loading, empty, no-result or error state                                              |
| 8    | static    | FAIL   | 2 (2)            | `.btn-danger` inside a table row, in a template or a script string                                                            |
| 9    | manual    | MANUAL | -                | See below                                                                                                                     |
| 10   | heuristic | PASS   | 0                | A form on a screen with no `disabled`, `fieldset`, `readonly` or `can...` at all                                              |
| 11   | manual    | MANUAL | -                | See below                                                                                                                     |
| 12   | heuristic | FAIL   | 5 (5)            | A table with cells but no `data-label` anywhere                                                                               |
| 13   | static    | PASS   | 0                | Two navigation entries with different paths and the same resolved label (all registered modules)                              |
| 14   | heuristic | PASS   | 0                | Literal hex/`rgb()`/`hsl()`/`oklch()` colour in a `<style>` block or `style=` attribute (a `var(--x, #fff)` fallback is fine) |

Findings by rule 6 and 7 are counted per missing capability per screen; the
number of affected files is the figure to track.

## Offenders for the small rules

- **Rule 1:** `src/pages/admin/channel-accounts/[id].astro:929`,
  `src/pages/admin/omnichannel-inbox/[id].astro:439`.
- **Rule 4:** `src/pages/admin/blog-homepage.astro:537` (the category grid
  select). Part 14 tracks this as #1724.
- **Rule 5:** `src/pages/admin/omnichannel-inbox/settings.astro:357`,
  `src/pages/admin/website-engagement/sources.astro:337`.
- **Rule 8:** `src/pages/admin/account.astro:781` (session revoke),
  `src/pages/admin/crm-leads/[id]/conversion.astro:409`.
- **Rule 12:** `src/pages/admin/access-policies.astro:135`,
  `account.astro:746`, `index.astro:340`, `push-notifications.astro`,
  `sidebar-menu.astro`.
- **Rules 2, 3, 6, 7:** too many for a list here. Run
  `bun run admin:ux-rules:audit -- --limit 0` for every `file:line`. They map
  to the open design issues in Part 14 (#1723 buttons, #1726 form cards, #1727
  search and paging).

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

Open one small PR per rule family, starting with the zero-ambiguity ones (rules
1, 4, 5, 8: 7 files in total). When a rule's findings reach zero, add the audit
(or a ledger-based variant, as `i18n:screens:check` does) to the `bun run check`
chain so the rule cannot regress.
