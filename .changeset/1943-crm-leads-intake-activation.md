---
"awcms": patch
---

fix(crm_leads): activating a website lead intake rule is gated, bounded and restartable (Issue #1943). Turning a rule ON, or changing its legal basis, now needs an enrolled MFA factor (`403 MFA_ENROLMENT_REQUIRED`), through the same `checkMfaEnrolmentRequirement` mechanism `leads.anonymize` uses, applied only to those two changes (no second approver); the refusal is audited at warning (`crm_leads.intake_rule.mfa_refused`). `sql/1000` makes the database restart `enabled_at` when the legal basis, kinds or pipeline of an enabled rule change, so pending submissions are not processed under new values; the readiness pin of the trigger body follows. `sourceRef` must name a website source of the caller's tenant (`422 WEBSITE_SOURCE_NOT_FOUND`), checked through the new `WebsiteSourcePort` (capability `website_source` 1.0.0, provided by `website_engagement`) so `crm_leads` does not import `website_engagement`. OpenAPI, module READMEs (en/id) and tests updated.
