-- contact_link_evidence -- two methods for a link a staff member makes
-- (Issue #2331; ADR-0148 section 6 and I7 as amended on 26 December 2026).
--
--   lead_created_from_conversation   the lead was created by hand from this
--                                    conversation, as the signed-in person
--                                    states (a colleague may have created it)
--   staff_selected_existing_lead     the signed-in person chose this existing
--                                    lead for the conversation
--
-- The two methods of sql/464 record an act of the CUSTOMER. These record an act
-- of the person in `recorded_by`: they say who joined the contact and the lead,
-- and prove nothing about who the contact is. So they never justify a link to a
-- canonical profile: the CHECK of sql/941 keeps its two methods, on purpose.
--
-- `lead_created_from_conversation` also needs the lead's FIRST source touch to
-- be `manual` on the same channel account. The service checks that; this file
-- does not, because a CHECK cannot read another table. That a PERSON records the
-- link is enforced by the route (no machine credential) and by the worker's
-- missing INSERT grant: `recorded_by` names a tenant user, and a service account
-- is one too.
--
-- Every existing row satisfies the wider list, so no data changes.

ALTER TABLE awcms_contact_link_evidence
  DROP CONSTRAINT awcms_contact_link_evidence_method_check,
  ADD CONSTRAINT awcms_contact_link_evidence_method_check
    CHECK (method IN (
      'first_party_form',
      'reply_to_addressed_message',
      'lead_created_from_conversation',
      'staff_selected_existing_lead'
    ));

COMMENT ON TABLE awcms_contact_link_evidence IS
  'Issue #1500, #2331 / ADR-0148 section 6 -- evidence that a platform contact was linked to a CRM person (a lead): a method from a CLOSED list (two acts of the customer, two acts of a signed-in staff member), opaque contact and provenance references, who and when, and a soft revocation. No free text, no message content. Never deleted by the runtime; the contact reference is erased when the person is anonymised.';
