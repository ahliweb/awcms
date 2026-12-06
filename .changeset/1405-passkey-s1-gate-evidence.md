---
"awcms": patch
---

test(identity-access): passkey S1 gate evidence G1-G7 and hardening tests for the WebAuthn verifier (Issue #1405). Adds `tests/webauthn-gate-hardening.test.ts`, extends `tests/webauthn-vectors.test.ts` (including a G5 per-input timing check that tolerates runner pauses) and documents the evidence in `docs/awcms/passkey-s1-gate-evidence.md`. Tests and documentation only; no application behaviour changes.
