---
"awcms": minor
---

fix(blog-content): the media rule covers every body format. While managed media is on for a tenant, an image in a gallery and the thumbnail of a video block must be a verified object of the media library, both in `bodyPortableText` and in the blocks of `contentJson`. **A client that sends another image in `bodyPortableText` now gets 422 `NEWS_MEDIA_REFERENCE_INVALID`**, and the answer names the field. This holds for `POST` and `PATCH` of `/api/v1/blog/posts` and `/api/v1/blog/pages` and for restoring a revision; publishing, scheduling and the scheduled publish read both formats too. A gallery item that is not a video counts as an image. An article that was stored before managed media was turned on stays readable, and its other fields can still be changed. Its body can be changed only without such an image. A stored body with an entry that is not an object now shows the managed images in its other entries. For a tenant without managed media none of this changes.

**A `thumbnailMediaObjectId` of a video that is not a string now gets 400** with the name of the field, for every tenant and in both formats. Null is refused too, as the contract says. In `contentJson` such a value was dropped before, and in `bodyPortableText` it was stored.
