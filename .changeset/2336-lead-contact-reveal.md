---
"awcms": minor
---

A lead's contact value can be read in clear, one at a time (Issue #2336, ADR-0153
addendum, `sql/1021`, `sql/1022`). `POST /api/v1/crm-leads/leads/{id}/contact-points/{contactPointId}/reveal`
needs the new permission `crm_leads.contact_points.reveal` and `crm_leads.leads.read`
for that lead. After 30 attempts of one person in 60 minutes the answer is `429`.
Every value that leaves is audited without the value. No existing role holds the
new permission; a tenant created earlier needs
`bun run identity-access:permissions:backfill` for its owner role. The port
`crm_lead` 1.3.0 adds `resolveContactDestination`, for a product module that
sends a message to a lead.
