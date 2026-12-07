---
"awcms": patch
---

fix(admin-ui): field hints on the System screens are `.admin-field-hint` tied to their field (Issue #1725). A hint written as `<p class="page-description">` inside a form was page prose that a screen reader did not read with the control; it is now `.admin-field-hint` directly under the field with an id the field names in `aria-describedby` (the choice list forwards it to its fieldset through a new `describedby` prop), and a paragraph that introduces a whole form is `.admin-card-hint`. `page-description` stays for the paragraph under the page title. A source contract fails when `page-description` appears inside a form or an `.admin-field-hint` is not referenced by `aria-describedby`.
