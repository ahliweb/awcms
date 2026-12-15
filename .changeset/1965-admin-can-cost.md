---
"awcms": patch
---

perf(identity-access): cheaper `can()` probes on admin screens (Issue #1965). Module availability and entitlement are now memoised in the per-render authorization read cache (keyed by tenant, module, required entitlement and the render clock), so N probes on one module issue one query instead of N. The `can()` capability probe handed to admin screens now passes `recordDecision: false`, so a repeated ALLOW no longer appends an `awcms_abac_decision_logs` row; a DENY, MFA refusal or SoD block is still always logged, the screen's entry decision and every endpoint behind a button still log, and an allow resting on an ownership grant is still logged. No authorization outcome changes. The quiet-allow allow-list gains exactly `src/lib/auth/admin-screen.ts`. Documented in `docs/awcms/16_backend_data_access_integration.md` (en/id). `canAll` was not added.
