---
"awcms": patch
---

hardening(media_library): a verified media object is stored under a key no upload URL was signed for

- Finalizing an upload now writes the exact bytes that were verified to a new key in the same bucket, switches the row to that key when it becomes `verified`, and deletes the uploaded object. Sending something to the upload URL again, while it is still valid, no longer changes what is served. Public and private media alike.
- **For API clients:** `objectKey` from `POST /api/v1/media/news-images/upload-sessions` is the upload key only. Use `objectKey` and `publicUrl` from the finalize response or a later read. A client that builds a public URL from the create response must change.
- A finalize that was refused or rolled back after the check (database busy, or an `Idempotency-Key` another request used) now leaves the session open instead of stuck in `uploaded`. So does one that fails while the new key or the copy is made. The `news_media.object.verified` audit event names the upload key too (`uploadObjectKey`).
- **For operators:** each finalize makes one more write and one delete, with the key pair that is already configured. A delete that fails is logged as `news-portal.upload-session.finalize.cleanup_deferred` and is done later by `news-media:reconcile`. That is also how anything sent to an upload key after finalize is removed, once it is older than `NEWS_MEDIA_R2_ORPHAN_GRACE_DAYS` (30 days by default), so keep that job scheduled.

No migration, no new setting. Media verified earlier is unchanged.
