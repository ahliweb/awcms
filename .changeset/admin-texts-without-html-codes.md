---
"awcms": patch
---

fix(admin): three sentences show their punctuation instead of HTML codes (#2316)

- The opening text of the sidebar menu screen and two texts of the push notifications screen showed codes such as `&rsquo;` and `&quot;` to the reader, in both languages.
- In Indonesian, "Link" above a column or before an address now reads "Tautan" (a link) and not "Tautkan" (to link).
- `i18n:catalog:check` refuses a text with an HTML code.
