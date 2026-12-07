---
"awcms": patch
---

fix(auth-ui): the auth brand panel (`.auth-brand-panel`) and its tile read brand tokens instead of literal colours (Issue #1784). The gradient is `--color-sidebar-bg` → `--color-sidebar-surface` → `--color-primary-strong` and the tile fill is `--color-primary-strong`, so a deployment that overrides its brand tokens gets its own colours on the sign-in, recovery, register and invitation pages; upstream keeps the dark navy panel. White text stays at least 4.5:1 (`--color-primary-strong` is the lightest point, already measured by `design:token-contrast:check`). `tests/auth-brand-panel-tokens.test.ts` goes red when a literal colour returns to those blocks. `APP_BUDGET_BYTES` raised by 215 B.
