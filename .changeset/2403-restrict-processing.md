---
"awcms": minor
---

A request to restrict the processing of one person's data can be recorded, decided, and ended (#2403, ADR-0203). The API is `/api/v1/data-lifecycle/processing-restrictions`; there is no screen yet. For a restricted person no location verdict is made at a clock-in, and old verdicts are not deleted by age, from the moment of the request. Nothing else stops by itself: every answer lists under `coverage` what has to be stopped by hand.

**Operators:** give the four new permissions `data_lifecycle.processing_restriction.read`, `.create`, `.approve` and `.release` to a role; no role gets them by itself. An automatic erasure does not wait for a restriction yet (#2463): look for an open restriction before you approve a proposed erasure of an account. The erasure of a deleted profile without an account has no approval step, so only a legal hold stops it. Say in the privacy notice that location results of a restricted person are kept longer. The DPIA for payroll is now version 2.1, so `HR_PAYROLL_DPIA_ADOPTED_VERSION` has to be `2.1` where payroll is prepared.
