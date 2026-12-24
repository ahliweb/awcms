---
"awcms": patch
---

fix(access): an end date that the API cannot read is refused, not dropped (#2305)

- `POST /api/v1/identity/business-scope/assignments`, `POST /api/v1/identity/business-scope/exceptions` and `POST /api/v1/data-lifecycle/legal-holds` went on without a field of the wrong type. A role whose `effectiveTo` was sent as a number was given without an end.
- A field of the wrong type, an empty text for a date, and a field that the endpoint does not know now get a 400 that names the field. Leaving a field out, or sending `null`, means the same as before.
- The contract of the two `business-scope` endpoints says that other fields are refused, and which fields may be `null`. That of `legal-holds` already did.
