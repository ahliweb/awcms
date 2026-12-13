---
"awcms": patch
---

hardening(identity_access): `POST /api/v1/access/assignments` no longer assigns a role to the acting tenant user. A body whose `tenantUserId` is the caller's own is answered `409 SELF_ASSIGN_DENIED`, before any read or write; another holder of `identity_access.access_control.assign` makes the assignment. Assignments to other users and to groups are unchanged. The 409 description in the OpenAPI contract and `docs/awcms/api-reference.md` lists the three codes.
