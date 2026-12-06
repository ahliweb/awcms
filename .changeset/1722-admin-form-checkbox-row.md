---
"awcms": patch
---

fix(admin-css): a checkbox in `.admin-form` sits beside its label again (Issue #1722). `.admin-form label` (specificity 0,1,1) outranked the bare `.admin-checkbox` rule (0,1,0) and kept the label a column, so the input stacked above its text on `/admin/invitations`, `/admin/machine-credentials` and other forms. The checkbox rule is now scoped under `.admin-form` and `.admin-field` and aligns the box to the first line of text. Source-contract test: `tests/admin-form-checkbox-specificity.test.ts`.
