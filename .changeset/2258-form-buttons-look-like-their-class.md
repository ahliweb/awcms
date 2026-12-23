---
"awcms": patch
---

fix(admin): secondary buttons in the admin forms look secondary again (Issue #2258). "Choose image", "Dry run", "Add a line" and others were filled blue like the submit button beside them, and in the light theme their text disappeared under the pointer, 1.13:1 or less where 4.5:1 is required. They have the look of their class again, also when a script adds them. The browser test checks this on every admin screen that opens without an id. "Release hold", "Purge permanently" and "Remove" on a document line are a slightly darker red in the light theme.
