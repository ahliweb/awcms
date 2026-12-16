---
"awcms": minor
---

crm_leads: the consent authority can now store an opaque consent reference on a lead and `lead.consent_changed` is published (Issue #1676, ADR-0153 N3). The module keeps one reference per lead (`sql/951`, five columns on `awcms_crm_leads`) and never a consent status; the only writer is the new `lead_consent_reference` capability port (no HTTP route, job or consumer writes it). Replay-safe by the authority's change id, order-safe by its `occurredAt`, audited at warning with ids only, erased with the person (application path, a database trigger and the retention sweep), and refused fail-closed when the module is off or the lead is missing or anonymised.
