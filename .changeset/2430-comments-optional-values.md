---
"awcms": minor
---

fix(comments, visitor-analytics): a wrong value in an optional field is refused with 400 and named, instead of ignored. **A client that sends such a value now gets 400.** The routes and fields are:

- `POST /api/v1/comments`: `body`, `resourceType`, `locale`, `parentId`, `authorDisplayName`, `authorEmail`, `timingToken` and `subscribeToReplies`.
- `POST /api/v1/comments/{id}/replies`: `body`, `authorDisplayName`, `authorEmail` and `timingToken`.
- `POST /api/v1/comments/{id}/report`: a `reason` that is not one of the four in the contract, and `detail`. Such a reason was stored as `other` before.
- `POST /api/v1/comments/admin/{id}/moderate`, `/archive`, `/delete`, `/restore` and `/comments/admin/bulk-moderate`: `note` and `reasonCode`.
- `POST /api/v1/analytics/collect`: `referrer`.

A field that is missing keeps its default. Null is still taken where the contract allows it: `parentId`, `authorDisplayName`, `authorEmail`, `timingToken`, `detail`, `note`, `reasonCode` and `referrer`. The list of known fields in `scripts/lib/silent-default-ledger.ts` goes from 63 to 42 (Issue #2430).
