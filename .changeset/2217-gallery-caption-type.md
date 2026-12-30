---
"awcms": patch
---

`POST` and `PATCH /api/v1/blog/posts` and `/pages` now refuse a gallery `caption` that is not a string with 400 and name the field, in `bodyPortableText` and in `contentJson.blocks`. Before, `bodyPortableText` with such a caption ended in a server error. A missing or null caption is still accepted (Issue #2217).
