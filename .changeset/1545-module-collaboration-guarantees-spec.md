---
"awcms": patch
---

docs(architecture): specification of transaction and event boundary guarantees for module collaboration (Refs #1545). Verified baseline of the domain-event runtime with file and line, a precise promise and non-promise table (no exactly-once claim), 19 synthetic scenarios (crash before/after commit, duplicate and reordered events, provider unknown outcome, replay, tenant isolation) with fault-injection method and mutation evidence, the ADR-0013 section 7 extraction checklist (six conditions, six prerequisites, boundary requirements, rung ladder), and six findings for owner decision. Documentation only: no code, test, migration, setting, broker or service.
