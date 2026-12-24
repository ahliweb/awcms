---
"awcms": patch
---

fix(api): an import or an access policy with a mistyped field is refused, not stored (#2307)

- `POST /api/v1/seo/redirects/import` imported for real when `dryRun` was sent as text or misspelled.
- `POST /api/v1/access/policies` stored a policy as inactive when `isActive` was sent as text. That endpoint and `PUT /api/v1/access/policies/{id}` stored one for every module when `moduleKey` was misspelled.
- A field of the wrong type, and a field that the endpoint does not know, now get a 400 that names the field. Leaving a field out, or sending `null`, means the same as before.
- A client that reads a policy with GET and sends all of it back with PUT gets that 400 too. It has to leave out `id`, `isDslManaged`, `createdAt` and `updatedAt`.
