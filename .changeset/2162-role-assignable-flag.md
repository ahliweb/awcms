---
"awcms": minor
---

feat(identity_access): an additive `assignable` flag on the role list and the admin role pickers mark roles the acting user may not hand out (ADR-0191 step 5, Refs #2162). `GET /api/v1/roles` items gain `assignable` (false for a system role, and for a role that confers a permission outside the caller's tenant-wide holdings; the `owner` exception applies), computed with the same arithmetic as the grant paths and in every `IDENTITY_ACCESS_GRANTER_BOUND_MODE` mode, from one read of the caller's holdings and one query for all listed roles (no locks). The pickers on `/admin/users`, `/admin/invitations`, `/admin/registrations` and `/admin/partners` show such roles disabled with a visible reason (en and id) instead of hiding them; outside `enforce` the reason says the rule is not enforced yet, since the server still accepts the grant. `CheckboxChoiceList` options accept `disabled`. No change to the write paths.
