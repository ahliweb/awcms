---
"awcms": patch
---

fix(website-engagement): a person can no longer withdraw a form submission while a legal hold covers the submissions of the tenant (#2355). `POST /api/v1/website-engagement/submissions/{id}/withdraw` answers `409 LEGAL_HOLD_ACTIVE`, erases nothing and writes one audit row. The refusal is not stored, so the same `Idempotency-Key` works after the hold is released. The screen says why in both languages. A submission that was already withdrawn still answers 200.
