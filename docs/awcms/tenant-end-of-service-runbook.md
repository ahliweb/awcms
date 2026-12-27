🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](tenant-end-of-service-runbook.id.md)

# Ending a tenant's service (runbook)

For the platform operator. The action is
`POST /api/v1/tenants/{id}/end-service` (platform permission
`tenant_admin.tenant_lifecycle.retire`, header `Idempotency-Key`, body
`{ "reason": "..." }`). There is no screen for it, as there is none for suspend
and restore. Source: ADR-0201 section 3 and Issue #1698; the periods are the
project's own reading of the law, not legal advice.

## Who holds the permission

The migration grants `retire` to the `owner` role of the setup tenant only. If
your platform tenant is another one, grant it there to a role of your own
through role administration (`POST /api/v1/roles/{id}/permissions`; the
`owner` system role cannot be edited) and assign that role to the operator.
The permission backfill job does not grant platform permissions.

- Put `restore` in the same role, and `disable` if the operator suspends tenants.
  Restoring an ended tenant needs both `restore` and `retire`, and the first two
  were also granted to the setup tenant's `owner` only.
- Nobody can assign a role to themselves, so a second person is needed. An owner
  who also wants to hold the role gets it from that second person.
- With `IDENTITY_ACCESS_GRANTER_BOUND_MODE=enforce`, the first grant to the role
  and the first assignment have to come from an owner whose `owner` role covers
  the whole tenant.

## What the action does

- The tenant becomes `inactive`: every session and machine credential of it is
  refused from the next request, and its public site stops. The one exception is
  a session that is still open reading the tenant's own settings
  (`tenant_admin.tenant_settings.read`), as under a suspension.
- `service_ended_at` is set on the database clock. The retention period of the
  tenant's own row counts from it. Only this action sets it: a suspension does
  not, and nobody can supply or move the date.
- It does **not** delete or anonymize anything. Anonymizing the name is not built.
- Retention jobs keep running for an ended tenant, so data whose period has run
  is still purged unless a legal hold covers it.

## Before ending

Do these while the tenant is still served. A suspended tenant is locked out too,
so do them **before** suspending. After the end nobody inside the tenant can sign
in, and the platform operator has no route that does these for it.

1. **Tell the tenant** the date and ask it to take out what it needs: its
   reports, its exports, and the records it has to keep itself (tax, payroll,
   invoices). The duty to keep them stays with the tenant.
2. **Open data subject requests:** answer or hand over every open access and
   erasure request. An export is the tenant's duty and needs its own user.
3. **Legal holds:** have the tenant place a hold on everything a dispute, audit
   or claim needs. An existing hold stays in force after the end.
4. **Pay and money:** finish or cancel open pay runs, unpaid commission, open
   approvals and pending payouts.
5. **Backups:** confirm a recent backup, as before any other large change.

## If the end was a mistake

`POST /api/v1/tenants/{id}/restore` serves the tenant again and removes the date.
For an ended tenant the caller needs `tenant_admin.tenant_lifecycle.retire` as
well as `restore`; otherwise the answer is `403 SERVICE_END_AUTHORITY_REQUIRED`.
A later end records a new date. A suspension of an ended tenant is refused
(`409 TENANT_SERVICE_ENDED`); restore it first.
