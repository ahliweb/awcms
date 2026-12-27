---
"awcms": patch
---

fix(admin): pages can be created and edited from `/admin/blog-pages` again. The form sent the body as `contentText`, which the server has refused since ADR-0100. It now sends Portable Text, and a stored page opens in the block editor of the post screen, so headings, links, lists and galleries survive an edit. On both screens the edit form sends the body only when it was changed, the formatting buttons work with the keyboard, the depth of a nested list is kept, a new link or block no longer reuses a key that is already in the body, and a refusal inside the body is reported under the name "Body". Enter in the block editor starts a new block; before, the two lines were joined without a space on save.
