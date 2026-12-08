---
"awcms": patch
---

docs(admission): specification and threat/control/API/test trace for identity-aware, multi-dimensional resource admission (Refs #1541). Continues the merged research proposal: a verified-baseline table with file and line, route inventory, bucket dimensions and key rules, a versioned policy contract, decision mapping (429 vs 503), failure classes, scenario trace S01 to S07 (shared NAT, rotating sessions, unverified tenant or worker, spoofed proxy, per-tenant aggregate, Redis failure, concurrency), a test plan with mutation evidence, shadow/canary rollout and rollback, owner roles, and coordination with #1503/#1508, #1540, #1385. Documentation only: no code, schema, dependency, threshold or gate approval.
