---
"awcms": patch
---

fix(admin): the Ctrl/Cmd+K command-palette keydown handler no longer throws a `TypeError` when `event.key` is undefined (Chrome autofill dispatches such keydown events on pages with sign-in or password fields). The event is ignored; Ctrl/Cmd+K (either case) still opens the palette (Issue #1732).
