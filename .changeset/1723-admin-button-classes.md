---
"awcms": patch
---

fix(admin-ui): every button on a System admin screen carries a button class (Issue #1723). 58 `<button>` elements on 26 screens under `src/pages/admin/` had no button class (or only a `js-*` hook) and sat outside `.admin-create-form`, so they rendered as grey browser controls and, as direct children of `.admin-form`, stretched to the full form width. Submits are now `btn-primary` (filter forms `btn-secondary`), row actions `btn-inline` (destructive ones `btn-inline--danger`), with the `js-*` hook kept. `.admin-form` direct-child buttons align to the end of the form, and a bare submit there still reads as a primary button. New contract test `tests/admin-button-classes-contract.test.ts` turns red on a button without a class.
