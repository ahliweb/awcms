---
"awcms": minor
---

feat(crm-leads): a staff member can record that a conversation belongs to a lead (Issue #2331). `POST /api/v1/crm-leads/contact-link-evidence` accepts two more methods: `lead_created_from_conversation` (the lead was created by hand on this channel account; otherwise `409 CONTACT_LINK_METHOD_NOT_APPLICABLE`) and `staff_selected_existing_lead`. A later reply or opt-out of that contact then stops the lead's follow-up. Evidence recorded by these methods does not justify a link to a canonical profile (`409 PROFILE_LINK_EVIDENCE_NOT_ACCEPTED`). Revoking a wrong link stops its future effects; a cadence a reply already stopped stays stopped. Migration `sql/1007` widens the method CHECK and changes no data.
