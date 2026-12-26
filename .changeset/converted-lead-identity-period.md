---
"awcms": minor
---

feat(crm-leads): the name and contact points of a converted lead can go after a period (#2338)

- A tenant can set how many months the name and the contact points of a converted lead stay after the customer relationship ended (`retentionConvertedIdentityMonths` on `PATCH /api/v1/crm-leads/settings`). It is off by default, and there is no control for it on the settings screen.
- A product module reports the end through the port `crm_lead` 1.5.0 (`recordRelationshipEnd`). Without a report nothing is erased. No module in this repository reports one yet.
- Nothing is erased for 30 days after a report or after the period is set or made shorter. An erased name cannot be brought back.
- The lead, its conversion, the funnel numbers, links and references stay.
- After the period, a new name or contact on such a lead is refused with `409 RELATIONSHIP_ENDED`.
- Migration `sql/1008`. Run it before the new release starts.
