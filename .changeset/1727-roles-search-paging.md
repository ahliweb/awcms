---
"awcms": minor
---

feat(admin-ui): `/admin/roles` gains search and keyset paging (Issue #1727). The list was capped at 100 roles ordered by code, hiding every role past the hundredth. It now pages in SQL (`listRolesPage`, ordered `(role_code, id)`): Next shows later codes, Previous earlier ones, with no invented total, and a search box matches the role code or name case-insensitively. Per-role grants are loaded for the roles on the page only. `GET /api/v1/roles` gains `q` (at most 100 characters, `%`, `_` and `\` match themselves), `cursor` and `limit` (1 to 100) and returns `nextCursor` and `prevCursor`; a malformed value is a 400, checked after the authorization decision. Existing callers are unchanged. `_shared/keyset-search.ts` gains name cursors (a text key plus an id, carried as JSON so a `|` or `.` in a role code cannot be mistaken for a separator).
