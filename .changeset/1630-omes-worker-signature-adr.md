---
"awcms": patch
---

docs(omes_control): ADR-0177 (Accepted, option C) compares the OMES worker request-signature format (`OMES-WORKER-SIG-V1`) with `buildCanonicalEnvelope` field by field, weighs three options (consumer adopts producer form, producer adopts consumer envelope, scheme pinned per enrollment with a sunset) and the owner chose the third (v1 sunset date open) (Refs #1630). Adds `tests/omes-control-worker-envelope-canonical-form.test.ts`, which pins today's canonical form (golden string and Ed25519 signature, field order, header name, freshness window, nonce shape, PEM-only key) so any drift fails. No runtime signature behavior changes.
