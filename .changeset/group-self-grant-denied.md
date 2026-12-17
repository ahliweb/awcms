---
"awcms": patch
---

hardening(identity_access): a role can no longer reach the acting tenant user through a group (ADR-0191 section 2). `POST /api/v1/access/assignments` with a group subject is answered `409 SELF_ASSIGN_DENIED` when the caller is a current member of that group (local or directory-managed), and `POST /api/v1/user-groups/members` is answered `409 SELF_ASSIGN_DENIED` when the caller adds themselves to a group that holds an unrevoked, unexpired role grant (including one on a soft-deleted role or one not yet in effect). The `owner` is not exempt. Both are refused inside the transaction before the first write; another holder of the permission makes the assignment. Adding yourself to an empty group, adding other people, and assigning roles to groups you do not belong to are unchanged.
