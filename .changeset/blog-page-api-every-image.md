---
"awcms": patch
---

fix(blog-content): `GET /api/v1/blog/pages/public/{slug}` answers the address of every image of the page. When the two stored formats of the body held different images, `resolvedMedia` left out those that only `bodyPortableText` holds.
