---
"awcms": patch
---

fix(comments): `POST /api/v1/comments/{id}/replies` and `POST /api/v1/comments/{id}/report` answer `400 VALIDATION_ERROR` for a path `id` that is not a UUID, before any tenant transaction opens (previously a PostgreSQL 22P02 became a 500).
