---
"awcms": patch
---

fix(admin): clear the small admin UX rule families (1, 4, 5, 8, 12) and gate them in `bun run check` (Issue #2121, epic #1786). One primary per card on channel-account and omnichannel-inbox screens; the blog homepage category grid is a `CheckboxChoiceList` (the component gains an optional per-option `checked`); session revoke moved into `RowActions`; the conversion reversal is no longer a solid red button in a row; five tables stack at 360 px with `data-label`. The audit now resolves conditional `aria-describedby` expressions and `bun run admin:ux-rules:check` (`--gate`, `GATED_RULES`) fails the check chain on any new finding of those five rules; rules 2, 3, 6 and 7 stay report-only.
