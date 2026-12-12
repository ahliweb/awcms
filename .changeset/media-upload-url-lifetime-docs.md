---
"awcms": patch
---

docs(media-library): the media-library README (en/id) states that a presigned upload URL stays valid until its TTL runs out and that the TTL should be kept low (`NEWS_MEDIA_R2_PRESIGNED_UPLOAD_TTL_SECONDS`, default 300, ceiling 3600). Documentation only; no change in behaviour.
