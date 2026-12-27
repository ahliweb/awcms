---
"awcms": minor
---

fix(api): a wrong value in an optional field of the remaining routes is refused and named, instead of ignored. **A client that sends such a value now gets 400** (the push registration keeps its 422). The routes and fields are:

- `POST /api/v1/sync/pull`: `limit` must be a positive integer. The same number as a text of digits (`"50"`) is still taken, for older nodes; every other text is refused. More than 500 is still lowered to 500.
- `POST /api/v1/theming/preview`: `ttlMinutes` must be a positive integer. More than 120 is still lowered to 120.
- `POST /api/v1/data-lifecycle/dry-run`: `retentionDaysOverride` must be an integer. It is still kept within the limits of the table.
- `POST /api/v1/email/templates/{id}/preview`: `locale` and `variables`.
- `PUT /api/v1/omes/repository-progress/config`: `useToken`.
- `POST /api/v1/push/subscriptions`: `keys`, `keys.p256dh` and `keys.auth`. With an FCM token such keys were dropped before.
- `POST /api/v1/reports/exports`: `filter`.
- `DELETE /api/v1/form-drafts/{id}`, `DELETE /api/v1/workflows/definitions/{id}` and `POST /api/v1/workflows/delegations/{id}/revoke`: `reason`.
- `POST` and `PUT` of `/api/v1/workflows/definitions`: the `description` of a fact in `factsSchema`. `POST /api/v1/workflows/definitions/{id}/validate` names it in its report and still answers 200. A definition that is stored with such a description keeps working.

A field that is missing keeps its default. Null is refused, except for the `reason` of a form draft. One field stays on the list in `scripts/lib/silent-default-ledger.ts`: the `ttlSeconds` of a download link, because its contract says that it is never refused (Issue #2430).
