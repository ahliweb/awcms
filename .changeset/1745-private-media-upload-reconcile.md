---
"awcms": minor
---

feat(media_library): upload sessions carry `visibility`, and finalize, reconcile and purge follow the bucket of the row (ADR-0186 slice S3, Issue #1745). `POST /api/v1/media/news-images/upload-sessions` takes an optional `visibility: "public" | "private"` (absent is `public`; any other value is a 400, never coerced). A private session writes the row against the private bucket's name with no `public_url` and signs the PUT with the private key pair; a deployment without a ready private bucket answers 503 `MEDIA_PRIVATE_UNAVAILABLE` (after authorization, never a fall back to the public bucket). The response gains `visibility`. Finalize verifies a private row through the private client only. `news-media:reconcile` runs one pass per bucket with its own client, skips and counts private rows when it holds no private storage (`privateRowsSkipped`), and never treats an object under a key another bucket's row names as an orphan; the registry purge's tombstone protects private bytes for 30 days as it does public ones. No new migration.

Operations: `NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID` and `NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY` move from web-only to job-scoped for `news-media:reconcile` alone (regenerate and redeploy `ops/awcms-jobs.env-global` and `ops/awcms-jobs.env-scoped` together). The private token now needs Object Read, Write and Delete plus listing.
