---
"awcms": patch
---

fix(comments): `GET`/`POST /api/v1/comments` answer `400 VALIDATION_ERROR` for a `resourceId`, `parentId`, `cursorId` that is not a UUID or a `cursor` that is not a valid timestamp, before any tenant transaction opens (previously a PostgreSQL 22P02/22007 became a 500). `resolvePublishedCommentableResource` treats a non-UUID resource id as unresolved. A cursor timestamp for a calendar date that does not exist (2026-02-31) is refused as well, and the OpenAPI contract declares the `400 VALIDATION_ERROR`.
