---
"awcms": patch
---

`POST` and `PATCH /api/v1/blog/posts` and `/pages` now refuse a gallery `caption` that is not a string with 400 and name the field, in `bodyPortableText` and in `contentJson.blocks`. Before, `true`, a number other than 0, a list or an object there ended in a server error in `bodyPortableText`, and `false` or `0` was stored. A missing or null caption is still accepted (Issue #2217).
