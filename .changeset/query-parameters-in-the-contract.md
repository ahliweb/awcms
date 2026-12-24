---
"awcms": patch
---

fix(api): the contract lists the query parameters that the routes read (#2303).

Five operations differed from their routes. No route changed.

- `GET /api/v1/domain-events/events`: `from` and `to` are listed, and that a `q` needs a `from`. They stood at `GET /api/v1/domain-events/deliveries`, which ignores them.
- `GET /api/v1/blog/search`: the filter for posts or pages is called `type`, not `resourceType`.
- `GET /api/v1/blog/pages`: `pageType` is listed.
- `GET /api/v1/blog/posts/{id}/revisions`: `limit` is listed.

A test now compares the contract with the route files.
