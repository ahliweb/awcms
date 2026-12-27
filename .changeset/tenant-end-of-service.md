---
"awcms": minor
---

A platform operator can record that a tenant's service has ended (#1698, ADR-0201 section 3).

- New `POST /api/v1/tenants/{id}/end-service` (platform permission `tenant_admin.tenant_lifecycle.retire`, API only): the tenant becomes `inactive` and `service_ended_at` is set. `restore` removes the date and, for an ended tenant, also needs `retire` (`403 SERVICE_END_AUTHORITY_REQUIRED`); suspending an ended tenant is refused with `409 TENANT_SERVICE_ENDED`.
- `awcms_tenants` has a data lifecycle descriptor: due 4018 days after the end. Replacing the names is not built.
- Fixed: suspend and restore failed for the runtime database role, because the tenant's status trail and audit event were written outside that tenant's row level security context.
- Suspend, end and restore also leave an audit event in the platform tenant.
- **Upgrade:** run `sql/1171` and `sql/1172` before the new code starts, or suspend and restore fail. `retire` is granted to the setup tenant's `owner` only: if the platform tenant is another one, grant it to a role of that tenant through role administration, together with `restore`. A second person has to assign it, because nobody can assign a role to themselves. Read `docs/awcms/tenant-end-of-service-runbook.md` before ending a tenant.
