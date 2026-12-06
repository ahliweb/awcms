---
"awcms": patch
---

i18n(email): the Indonesian for "Email suppression" now reads as holding back mail, not filtering it (Issue #1729). `Email suppression` and `Email suppression list` both use the term "penahanan", and the two list-related messages on that screen ("Could not load the suppression list", "You do not have permission to view the suppression list") use the same term. Catalogue-only change in `locales/id.po`, plus the regenerated `src/lib/i18n/catalogs/id.generated.ts`. No English text, behaviour or API changed.
