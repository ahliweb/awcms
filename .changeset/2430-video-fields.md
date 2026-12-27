---
"awcms": minor
---

fix(blog-content): the optional fields of a video in `bodyPortableText` are checked, as they already are in `contentJson.blocks`. `title`, `caption` and `sourceLabel` must be strings and `durationSeconds` must be a number. **A client that sends another type, null included, to `POST` or `PATCH /api/v1/blog/posts` or `/pages` now gets 400 with the name of the field.** Before, the value was stored, or the save ended in a server error. Articles that are already stored are not changed (Issue #2430).
