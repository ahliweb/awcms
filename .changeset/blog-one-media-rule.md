---
"awcms": minor
---

fix(blog-content): the media rule covers every body format. While managed media is on for a tenant, an image in a gallery and the thumbnail of a video block must be a verified object of the media library, both in `bodyPortableText` and in the blocks of `contentJson`. **A client that sends another image in `bodyPortableText` now gets 422 `NEWS_MEDIA_REFERENCE_INVALID`**, and the answer names the field. This holds for `POST` and `PATCH` of `/api/v1/blog/posts` and `/api/v1/blog/pages` and for restoring a revision; publishing, scheduling and the scheduled publish read both formats too. A gallery item that is not a video counts as an image. An article that was stored before managed media was turned on stays readable, and its other fields can be changed. Nothing changes for a tenant without managed media.
