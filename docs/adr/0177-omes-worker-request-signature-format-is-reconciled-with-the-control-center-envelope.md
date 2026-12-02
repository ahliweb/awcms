🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0177-omes-worker-request-signature-format-is-reconciled-with-the-control-center-envelope.id.md)

# ADR-0177 — The OMES worker request-signature format is reconciled with the Control Center envelope

- **Status:** Accepted
- **Date:** 2026-12-01 (proposed and accepted the same day)
- **Decision maker:** ahliweb (owner). Decided by the owner on 2026-12-01 through the choice dialog: **option C**. Sunset date for `v1`: open, set at the implementation slice (not decided by the owner yet).
- **Security review:** an independent security audit of today's verifier found it not exploitable (PASS). Non-exploitable hardening is tracked in [#1657](https://github.com/ahliweb/awcms/issues/1657).
- **Related:** Issue [#1630](https://github.com/ahliweb/awcms/issues/1630) (this ADR, split from [#1185](https://github.com/ahliweb/awcms/issues/1185), noted in [#1308](https://github.com/ahliweb/awcms/issues/1308)); [ADR-0122](0122-omes-control-center-domain-module-admission.md) (module admission and the worker identity this ADR amends); [ADR-0063](0063-ownership-grants-run-through-the-authorization-chokepoint.md) is not touched (the chokepoint `verifyWorkerEnvelope` stays); `src/modules/omes-control/domain/worker-identity.ts` (`buildCanonicalEnvelope`), `src/modules/omes-control/application/worker-envelope-guard.ts`; producer side: `ahliweb/omes` `lib/omes/py/jobs/worker_signing.py` and `contracts/README.md` ("Request signature headers"), change note `changes/362-worker-request-signing.md`.

## Context

The six session-unauthenticated worker routes (`poll`, `result`, `heartbeat`, `ai-privacy-posture`, `hermes-orchestration-tree`, `hermes-orchestration-event`) authenticate the caller by an Ed25519 signature. The consumer (this repository) and the producer (the OMES pull worker at its `main`, protocol `request_signing: "ed25519-v1"`) were built independently and **do not interoperate**. A worker built from that producer would be refused. `DECLARED_WORKER_RANGE.maxExclusive` is therefore not raised, and the worker `v0.6.0` evidence must not be read as enrollability (module README, "Open decisions").

The two forms, compared field by field (producer column read from the producer's source and contract README, not from this repository; confirm against the pinned producer commit at acceptance):

| Aspect                         | Consumer today (`buildCanonicalEnvelope`)                                                                                                                                                                                                              | Producer (`OMES-WORKER-SIG-V1`)                                                                                                                              |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Signed lines, in order         | method, path, tenant id, server id, worker id, timestamp, nonce, body hash (8)                                                                                                                                                                         | version tag `OMES-WORKER-SIG-V1`, method, path, body hash, nonce, timestamp (6)                                                                              |
| Separator / trailer            | `\n`, no trailing newline                                                                                                                                                                                                                              | `\n`, no trailing newline                                                                                                                                    |
| Domain separation              | none (no version line)                                                                                                                                                                                                                                 | version line first                                                                                                                                           |
| Method                         | upper-cased by the builder                                                                                                                                                                                                                             | upper-cased; the signer refuses line breaks in method, path, nonce, timestamp                                                                                |
| Path                           | a per-route constant (`PATH` in each route file), e.g. `/api/v1/omes/worker/poll`; the request URL and its query are never read or signed                                                                                                              | URL path only, no scheme, host or query; contract example is `/api/v1/worker/poll` (different prefix)                                                        |
| Body hash                      | lowercase hex SHA-256 of the UTF-8 encoding of the body **string** the route read                                                                                                                                                                      | lowercase hex SHA-256 of the exact request bytes as sent                                                                                                     |
| Tenant / server / worker       | signed explicitly                                                                                                                                                                                                                                      | not signed explicitly; present only inside the body (see Analysis)                                                                                           |
| Timestamp                      | any string `Date.parse` accepts, within 300 s; source per route in the list below                                                                                                                                                                      | strictly `YYYY-MM-DDTHH:MM:SSZ`; documented verifier bound 300 s                                                                                             |
| Nonce                          | `^[A-Za-z0-9_.:-]{16,128}$`, source per route in the list below; retained 900 s, locked on (tenant, worker): unique index `(tenant_id, worker_id, nonce)`, `sql/159` (equivalent to (tenant, server, worker) because `worker_id` is unique per tenant) | same pattern, header (equal to the body nonce on `poll`); keep at least the skew window                                                                      |
| Algorithm                      | Ed25519                                                                                                                                                                                                                                                | Ed25519                                                                                                                                                      |
| Signature encoding             | base64 of the raw signature                                                                                                                                                                                                                            | base64 of the raw 64-byte signature                                                                                                                          |
| Signature header               | `X-Omes-Worker-Signature`                                                                                                                                                                                                                              | `X-OMES-Signature`                                                                                                                                           |
| Other headers                  | `X-Omes-Nonce`, `X-Omes-Timestamp`, `X-Omes-Contract-Version`                                                                                                                                                                                          | `X-OMES-Worker-Id`, `X-OMES-Timestamp`, `X-OMES-Nonce`                                                                                                       |
| Public key at rest / on enroll | PEM SPKI (`-----BEGIN PUBLIC KEY-----`), others refused                                                                                                                                                                                                | base64 of the raw 32 bytes, with `public_key_algorithm: "ed25519"` and a `challenge_signature` over `OMES-WORKER-ENROLL-V1` (challenge, tenant, server, key) |

Any one of these differences makes every request fail verification: the signed bytes differ, the header the signature is read from differs, and the key encoding differs.

Where the timestamp and nonce are read from, per route (timestamp / nonce): `poll` body / body; `result` header / header; `heartbeat` body / header; `ai-privacy-posture`, `hermes-orchestration-tree` and `hermes-orchestration-event` body / header, falling back to the body for the nonce. Whichever source is used, the value enters lines 6 and 7 of the canonical string and is therefore covered by the signature.

Today's form is pinned by `tests/omes-control-worker-envelope-canonical-form.test.ts` (golden string, golden Ed25519 signature, field order, header name, window and nonce shape). That test pins the form in force, not the form chosen; it must be rewritten in the same PR that implements whichever option is accepted.

## Analysis

**What the consumer's explicit binding really buys.** The `README` of the module states that adopting the producer scheme "does not bind tenant/server/worker". That is true of the signed lines but not of the signed bytes: the producer signs the SHA-256 of the whole body, and every pinned worker request schema (`worker-poll`, `worker-result`, `worker-heartbeat`, and the projection requests) **requires** `tenant_id`, `server_id` and `worker_id` in the body with `additionalProperties: false`. The route takes the three identifiers from that body (`parsed.tenant_id` and so on) and looks the enrolled key up by them. A signature therefore already commits to the identifiers the verifier uses, provided the verifier (a) uses only the body-derived identifiers, (b) hashes the exact received bytes, and (c) rejects any request whose `X-OMES-Worker-Id` differs from the body `worker_id`. What remains genuinely weaker is only defence in depth: the binding becomes an invariant of the schema rather than of the signed string, so a future request schema that drops or makes optional one of the three identifiers would silently remove it. The consumer's explicit lines remove that dependency.

**Other consumer defects the comparison exposes, independent of the choice** (to be fixed under whichever option is accepted, not by this ADR):

1. The consumer hashes the body **string** it decoded, not the received bytes. This is not exploitable: the hash, the schema validation and the parsing all read the same decoded string, so there is no second reading to diverge from. Still recommended, for consistency with the HMAC rule of #1143 (L-5): read capped bytes (`readCappedBytes`), decode with `TextDecoder({ fatal: true, ignoreBOM: true })`, and hash the bytes.
2. The timestamp and nonce are read from the body on some routes and from headers on others (list above), so the envelope is assembled from different places depending on the route. Not exploitable, since either source is signed, but one rule per field would be simpler to audit.
3. The path prefix differs between the producer contract (`/api/v1/worker/...`) and the routes (`/api/v1/omes/worker/...`); whatever is signed must be the path the verifier actually sees behind any reverse proxy, which needs one documented rule.
4. The consumer has no version line, so the signed string has no domain separation from any other Ed25519 use of the same key (the producer's enrollment proof is separated by `OMES-WORKER-ENROLL-V1`).

## Options

### A. The consumer adopts the producer scheme (`OMES-WORKER-SIG-V1`)

The verifier rebuilds the producer's six lines, reads `X-OMES-Signature`, `X-OMES-Worker-Id`, `X-OMES-Timestamp`, `X-OMES-Nonce`, accepts the raw base64 key (`enroll` also verifies `challenge_signature` over `OMES-WORKER-ENROLL-V1`), and stores keys in a form both can use.

- Security: gains a version line (domain separation) and exact-byte hashing. Loses the explicit tenant/server/worker lines, replaced by the body-hash argument above plus three mandatory compensations (worker-id header equals body `worker_id`; identifiers only from the body; a schema-drift test that fails if any worker request schema stops requiring the three identifiers). Strict timestamp format is a tightening.
- Compatibility: the existing producer works after the vendored enrollment contract is re-synced. Every already enrolled worker key (PEM) keeps working only if the verifier accepts both key encodings. `contracts:omes:sync` re-vendor needed; `worker-enrollment.request` changes shape.
- Cost: moderate, entirely on this side; no producer release.

### B. The producer adopts the consumer's envelope

The worker signs the eight lines, sends `X-Omes-Worker-Signature` / `X-Omes-Nonce` / `X-Omes-Timestamp`, and enrolls with a PEM key.

- Security: keeps the explicit binding and today's tests; carries over the consumer defects in "Analysis" unless fixed too, and still lacks a version line.
- Compatibility: breaks the producer's released protocol `ed25519-v1`; its contract, fixtures, compatibility manifest and `challenge_signature` design all change; workers already built must be rebuilt.
- Cost: low here, high on the producer, and an owner-level decision about a producer that has already shipped its format.

### C. A versioned scheme pinned per enrollment, with a sunset

Define the identity of the scheme at enrollment, not per request: the enrollment record stores `signature_scheme`, set when the worker enrolls and never changed by a request. Two values: `omes-worker-sig-v1` (the producer form, option A with its compensations) and a new `omes-worker-sig-v2`, the producer's framing plus explicit `tenant_id`, `server_id`, `worker_id` lines (one version line, then method, path, tenant, server, worker, body hash, nonce, timestamp). The verifier selects the scheme from the stored enrollment, so an attacker cannot choose a weaker one by editing a header. `v1` is accepted only until a stated sunset, after which enrollment of new `v1` workers is refused and existing ones are re-enrolled.

- Security: no downgrade by a request; the target scheme has both a version line and explicit binding; `v1` carries A's compensations for as long as it lives. Cost is two verification paths during the window and a new field on the enrollment record (a migration, RLS and data-lifecycle descriptor update).
- Compatibility: the shipped producer works at once (as `v1`); the producer moves to `v2` on its own schedule; no flag day.
- Cost: highest on this side, shared with the producer.

## Decision

The owner chose **option C** (the rationale below was the recommendation put to the owner).

**Option C**, with these constraints: the scheme is pinned in the enrollment record and never negotiated per request; `v1` is accepted with all three compensations of A and a sunset date chosen by the owner; `v2` is the producer's framing plus the explicit identifier lines; the verifier hashes received bytes; one documented rule fixes which path is signed. If the owner prefers the smallest change and accepts the body-hash binding after the security review, **Option A** alone is a defensible fallback. Option B is not recommended: it breaks a released producer protocol to preserve a property that A and C can preserve with a schema-drift test or an explicit line.

## Migration and compatibility window (applies to option C)

1. Nothing changes at runtime until the implementation slice lands; this ADR authorizes it and implements nothing. `DECLARED_WORKER_RANGE.maxExclusive` is not raised.
2. Implementation slice (not yet scheduled): implement the verifier change, the schema-drift test, the re-vendored enrollment contract and the rewritten pin test in one reviewed slice; the slice needs the extra security review that `auth`/`access`/`sync` modules require.
3. Window (options A and C): the old consumer form keeps verifying for already enrolled workers for at most the sunset period named by the owner; it is never accepted for a newly enrolled worker once the new scheme ships. No production worker built from the producer's `main` is known to be enrolled; the owner confirms before a sunset is fixed.
4. After the window: remove the old form, the dual key-encoding acceptance and the superseded pin literals; update the module README open decision and raise `DECLARED_WORKER_RANGE` in the same change.

## Consequences

- Accepting this ADR does not change behavior by itself; it authorizes the implementation slice. The sunset date for `v1` is open and is set at that slice.
- The pin test makes any accidental change to the wire form fail CI before it reaches a worker.
- Still open: the `v1` sunset date; confirmation that no producer-built worker is enrolled in production; confirmation of the producer details against the pinned producer commit. The pin test is rewritten in the implementation slice, not before.
- Follow-ups for options A and C: (1) the enrollment proof of possession today signs only the raw challenge (`worker-enrollment-exchange.ts`, `verifyEd25519Signature(publicKeyPem, rawChallenge, ...)`); it should sign (version, challenge, tenant, server, key) as the producer's `OMES-WORKER-ENROLL-V1` does. (2) The `X-Omes-Contract-Version` header is not signed; for `v2` the version must be bound inside the canonical string or in the enrollment record.
