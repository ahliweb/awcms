---
"awcms": minor
---

A platform operator can record that a tenant's service has ended (#1698, ADR-0201 section 3).

- New `POST /api/v1/tenants/{id}/end-service` (platform permission `tenant_admin.tenant_lifecycle.retire`, API only): the tenant becomes `inactive` and `service_ended_at` is set. `restore` removes the date; suspending an ended tenant is refused with `409 TENANT_SERVICE_ENDED`.
- `awcms_tenants` has a data lifecycle descriptor: due 4018 days after the end. Replacing the names is not built.
- Fixed: suspend and restore failed for the runtime database role, because the tenant's status trail and audit event were written outside that tenant's row level security context.
- **Upgrade:** `sql/1171` and `sql/1172`. Run `bun run identity-access:permissions:backfill` if the platform tenant is not the setup tenant. Read `docs/awcms/tenant-end-of-service-runbook.md` before ending a tenant.
