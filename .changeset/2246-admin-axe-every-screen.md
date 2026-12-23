---
"awcms": patch
---

fix(admin): six admin screens failed the automated accessibility check and pass it now (Issue #2246). "Purge permanently" on `/admin/seo` was red text on a blue button, 1.07:1 where 4.5:1 is required; destructive buttons in these forms are outlined in red again, on every screen. "Rebuild index" and "Retire live theme" are a darker red on the page ground, "Reset to default" on `/admin/sidebar-menu` is a styled button, the link in a note is readable in the dark theme, and the values on `/admin/reporting` lost a 40 px indent. The browser test now scans every admin screen that opens without an id, not eight listed ones. `bun run design:token-contrast:check` measures text on the page ground (`--color-bg`) as well: a brand override whose primary colour is below 4.5:1 there now fails the check.
