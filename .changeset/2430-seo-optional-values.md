---
"awcms": minor
---

fix(seo-distribution): a wrong value in an optional field is refused with 400 and named, instead of ignored. **A client that sends such a value now gets 400.** The routes and fields are:

- `PUT /api/v1/seo/config`: the six text fields (`siteName`, `defaultMetaDescription`, `twitterSiteHandle`, `organizationName`, `feedTitle`, `feedDescription`) and the three media ids. Such a value emptied the field before.
- `POST /api/v1/seo/redirects` and `PUT /api/v1/seo/redirects/{id}`: `localeScope`, `domainScopeHost`, `reason` and `preserveQuery`. A rule with a wrong scope was stored as a rule for every language or every address before. `POST /api/v1/seo/redirects/validate` and the dry run of the import name such a field in their report and still answer 200; a real import with one is refused as a whole.
- `POST /api/v1/seo/redirects/capture-url-change`: `localeScope`, `domainScopeHost`, `reason` and `policy`. A policy that does not exist was replaced by the policy of the tenant before.

A field that is missing keeps its default. Null is still taken where the contract allows it: everywhere except `preserveQuery` and `policy`. The list of known fields in `scripts/lib/silent-default-ledger.ts` goes from 42 to 17 (Issue #2430).
