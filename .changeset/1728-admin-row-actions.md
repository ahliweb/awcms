---
"awcms": minor
---

feat(admin-ui): a row-actions pattern for the System tables (Issue #1728). New `RowActions` component and `src/lib/ui/row-actions-client.ts`: one primary action as a small secondary button and the rest in a "more" menu (`aria-haspopup="menu"`, a `role="menu"` list in the top layer so a scrolling table does not clip it), destructive items last in the danger tone, and `white-space: nowrap` on the cell. Keyboard: Enter, Space and ArrowDown open it, ArrowUp opens on the last item, arrows wrap, Home and End jump, Esc closes and returns focus, Tab and a click outside close it. The items keep their `js-*` hooks, so the existing `onAction()` handlers, their single flight and their confirmation dialogs are untouched. Applied to invitations (resend, revoke), registrations (approve, reject) and users (status; sessions, sign out everywhere).
