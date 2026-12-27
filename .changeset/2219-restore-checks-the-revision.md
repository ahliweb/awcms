---
"awcms": patch
---

fix(blog): restoring a revision written before the Portable Text body now answers 422 `REVISION_BODY_NOT_RESTORABLE` when its blocks cannot be converted, and leaves the post as it was. Before, it could store a body no save accepts, empty the article, or fail with a 500.
