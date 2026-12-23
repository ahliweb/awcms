---
"awcms": patch
---

fix(admin): in the admin forms only the main button looks like the main button (Issue #2258). "Choose image", "Dry run", "Add a line" and the other secondary buttons were filled blue like the submit button beside them, and with the pointer on them their text disappeared, 1.13:1 or less where 4.5:1 is required. Every button with a look of its own keeps it now, also one that a script adds. The browser test checks this on every admin screen that opens without an id. "Release hold", "Purge permanently" and "Remove" on a document line are a slightly darker red in the light theme.
