---
"awcms": minor
---

security(omes_control): worker request-signature scheme pinned per enrollment (ADR-0177 option C, #1630) and the #1657 hardening of the worker verifier.

- `sql/500`: `awcms_omes_enrollments.signature_scheme` (`omes-worker-legacy` | `omes-worker-sig-v1` | `omes-worker-sig-v2`), default `omes-worker-legacy` so every already enrolled worker keeps verifying; immutable (trigger); not readable or writable by `awcms_worker`. The scheme comes from the stored row, never from a header or body, so there is no downgrade.
- `verifyWorkerEnvelope` builds the canonical string of the stored scheme: the legacy eight lines, the producer's `OMES-WORKER-SIG-V1` (with ADR-0177's three compensations: `X-OMES-Worker-Id` equals the body `worker_id`, identifiers only from the body, a schema-drift test), or v2 (v1 framing plus explicit tenant/server/worker lines).
- #1657: the body hash covers the received bytes and the text is decoded with `TextDecoder({ fatal: true, ignoreBOM: true })` (non-UTF-8 is answered like malformed JSON); the signature header must be canonical base64 of 64 bytes; v1/v2 timestamps are exactly `YYYY-MM-DDTHH:MM:SSZ` and the legacy scheme refuses RFC 1123 and numeric offsets; the enrollment proof of `omes-worker-sig-v1/v2` signs `OMES-WORKER-ENROLL-V1` (challenge, tenant, server, key); stale comments corrected.
- Not done (module README, Open decisions): re-vendoring the producer's enrollment contract (so `DECLARED_WORKER_RANGE` stays), operator choice of scheme on challenge issuance, the legacy sunset date.
- Behavior change for already enrolled workers (release note): the `omes-worker-legacy` scheme now refuses timestamps in RFC 1123 or numeric-offset form (`+00:00`) and non-canonical base64 (anything but standard padded base64 of exactly 64 bytes) in `X-Omes-Worker-Signature`, and the same canonical-base64 rule applies to `X-Omes-Enrollment-Signature`. ISO UTC timestamps with fractional seconds (`Date#toISOString()`) are still accepted for legacy workers.
