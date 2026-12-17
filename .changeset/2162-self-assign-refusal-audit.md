---
"awcms": patch
---

fix(identity_access): self-assignment refusals now write the audit trail ADR-0191 section 3 requires (Refs #2162). `SELF_ASSIGN_DENIED` on `POST /api/v1/access/assignments` (a role for yourself, or for a group you belong to) and on `POST /api/v1/user-groups/members` (adding yourself to a role-holding group) records one `grant_self_assign_refused` event at `warning` severity with the actor, the person or group, the rule `self_assign`, the path and, when a role is being granted, its id. The row carries no permission keys, emails or names. The response is unchanged (409), nothing is granted, and the refusal is still unswitched in every `IDENTITY_ACCESS_GRANTER_BOUND_MODE`.
