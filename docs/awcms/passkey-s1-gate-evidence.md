🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](passkey-s1-gate-evidence.id.md)

# Passkey S1 gate evidence (G1 to G7) — 2 December 2026

Evidence, in the repository, that the pure WebAuthn verifier of
[ADR-0168](../adr/0168-passkeys-webauthn-are-a-principal-owned-phishing-resistant-factor-that-yields-aal2-with-self-implemented-attestation-none-verification.md)
slice S1 (PR #1456) has met the gates of amendment A10. Issue #1405 (`Refs`, not
`Closes`) stays **open** because **G3 is not met**. Owner decision of 2 December
2026, recorded on #1405 and #1406: assemble the evidence that can be verified in
the repo; G3 is an owner activity outside this repository.

S3 (anything that exposes the verifier over HTTP) stays **blocked** until G3 is
reported closed and the S3 prerequisites below are carried into its issue (#1608).

## Gate table

| Gate | Requirement (A10)                                                                                                                                  | Status (2 Dec 2026)               | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1   | No home-made curve or bigint math; algorithms proven                                                                                               | PASSED                            | No arithmetic in `webauthn-cose.ts`: keys go through `createPublicKey` (`:115`, `:125`, `:138`), signatures through `verify` (`verifyCoseSignature`, `:150`); probe round trip per algorithm (`supportedCoseAlgorithms`, `:201-224`), `-8` advertised only if the probe passes. `tests/webauthn-vectors.test.ts` G1 block. Bun 1.4.5 = `ci.yml` = `Dockerfile.production` (the production comparison is a test since this PR).                        |
| G2   | Spec vectors and Wycheproof pass 100%                                                                                                              | PASSED                            | `tests/webauthn-vectors.test.ts` with `tests/fixtures/webauthn/` (W3C WebAuthn L3 §16, Wycheproof ECDSA P-256 / Ed25519 / RSA-2048). The three original test files give 139 pass, 0 fail, 25,144 `expect()` (audit of 2 Dec); with this PR's additions the four files give 166 pass, 0 fail, 25,219 `expect()` (run on Bun 1.4.5, 2 Dec). Per-suite vector counts (Wycheproof 484/210/259, 15 W3C vectors) are as reported in #1456 and by the audit. |
| G3   | Differential test against `@simplewebauthn/server`, outside the repo, CDP virtual authenticators plus real devices, zero unexplained disagreements | **NOT MET — owner activity**      | Partial differential run only: 73 cases, 21 differences, each explained. The CDP virtual-authenticator matrix and real devices have not been run. See "Closing G3" below.                                                                                                                                                                                                                                                                             |
| G4   | Every check has a test that fails when it is removed                                                                                               | PASSED WITH FOLLOW-UPS (see note) | Red matrix in `tests/webauthn-verifier.test.ts` (items `[A6.n]`). The audit mutated the checks and found four survivors; this PR adds `tests/webauthn-gate-hardening.test.ts` which kills all four (table below). No "all checks mutation-proven" claim is made: the mutations verified are the ones listed here and in the #1456 body.                                                                                                               |
| G5   | Fuzz and property tests, no crash, no accept, <= 1 ms per input                                                                                    | PASSED WITH FOLLOW-UPS (see note) | Fuzz in `tests/webauthn-cbor.test.ts` and `tests/webauthn-verifier.test.ts` (mean per input, `timeEach`). The audit found the mean hides outliers (MEDIUM-1); this PR adds a per-input maximum and p99 over a worst-case corpus (table below).                                                                                                                                                                                                        |
| G6   | At most about 600 lines, zero dependencies                                                                                                         | PASSED                            | `webauthn-cbor.ts` 156 physical lines / 101 non-blank non-comment, `webauthn-cose.ts` 239 / 163, `webauthn-verifier.ts` 442 / 344: 837 physical, 608 non-blank non-comment. Imports are `node:crypto` and the three files themselves only.                                                                                                                                                                                                            |
| G7   | Security review before S3                                                                                                                          | PASSED WITH FOLLOW-UPS            | Independent read-only audit, 2 Dec 2026: **PASS-WITH-FOLLOWUPS**, no CRITICAL or HIGH. MEDIUM-1, MEDIUM-2, LOW-1, LOW-2 addressed by this PR; the rest are S3 prerequisites below.                                                                                                                                                                                                                                                                    |

Status vocabulary: PASSED; PASSED WITH FOLLOW-UPS (the gate is met, follow-ups
are listed and owned); NOT MET — owner activity.

## What this PR adds (tests only, no production code)

`tests/webauthn-gate-hardening.test.ts` (26 tests) plus one test in
`tests/webauthn-vectors.test.ts`.

### G5 per-input timing (MEDIUM-1)

Worst-case corpus, `supportedCoseAlgorithms()` warmed first. N = 200 calls
(crypto) or 500 (parsing) inputs, 20 unmeasured warm-up calls; the time of an input is the minimum of 3 repetitions of it (a really slow input is slow in all three, a GC or scheduler pause hits one), and max and p99 are taken over those per-input values. Worst of three consecutive runs
(min-of-3 per input) on a loaded development machine, Bun 1.4.5:

| Input                                                                                       | Max      | p99      | Asserted bound             |
| ------------------------------------------------------------------------------------------- | -------- | -------- | -------------------------- |
| ES256 valid assertion                                                                       | 0.107 ms | 0.085 ms | max <= 25 ms               |
| Ed25519 valid assertion                                                                     | 0.138 ms | 0.123 ms | max <= 25 ms               |
| RSA-2048 valid assertion                                                                    | 0.051 ms | 0.036 ms | max <= 25 ms               |
| RSA-4096 valid assertion (accepted: n up to 4096 bits)                                      | 0.159 ms | 0.151 ms | max <= 25 ms               |
| RSA-4096 wrong signature                                                                    | 0.141 ms | 0.095 ms | max <= 25 ms               |
| 16 KiB clientDataJSON, JSON nested 7,457 deep, 1,024-byte challenge, full path to signature | 0.592 ms | 0.464 ms | max <= 25 ms               |
| 16 KiB unbalanced JSON (rejected)                                                           | 0.924 ms | 0.852 ms | p99 <= 10 ms, max <= 25 ms |
| CBOR array of 16,381 items (accepted)                                                       | 0.224 ms | 0.211 ms | p99 <= 2 ms, max <= 5 ms   |
| CBOR map holding an array of 16,378 items (accepted)                                        | 0.216 ms | 0.206 ms | p99 <= 2 ms, max <= 5 ms   |
| CBOR map announcing 2^53 - 1 entries (rejected)                                             | 0.002 ms | 0.002 ms | p99 <= 1 ms, max <= 5 ms   |
| 16 KiB attestationObject                                                                    | 0.056 ms | 0.039 ms | p99 <= 2 ms, max <= 5 ms   |

Why these bounds. Crypto: the slowest legitimate input measures ~0.5 ms; 25 ms is
about fifty times that, enough for a shared CI runner, and still far below what a
real regression (key generation or super-linear work in the request path costs
tens to thousands of ms) would cost. Parsing: the ADR's 1 ms is held as the p99
for the CBOR parser; the single-call max gets 5 ms because one garbage-collection
pause on a loaded runner can exceed 1 ms without any regression, while a
super-linear parser moves every sample and trips the p99. `JSON.parse` of 16 KiB
of nesting is the runtime's own code and costs ~3 ms in a first single-call measurement (about 1 ms with min-of-3), so it has its own bounds
(10 ms p99, 25 ms max); this is a finding against the ADR's flat "1 ms per input"
wording, which holds for the CBOR parser and the signature path but not for
`JSON.parse` on a maximum-size hostile `clientDataJSON`. It is still bounded by
the 16 KiB input cap. Mutation check: a 40 ms spin added to `verifyCoseSignature`
turns three of these tests red (and was reverted).

### G4 surviving mutations (MEDIUM-2)

| Mutation that survived the audit                       | Test now red                                                                                                        | Verified                |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| delete `e.length !== 3` (`webauthn-cose.ts:135`)       | RSA exponent: four-byte `01 00 01 xx` (xx = 00, 01, 7f, ff), two-byte `01 00`, empty                                | red, restored, green    |
| `data.challenge` cap 1024 (`webauthn-verifier.ts:191`) | 1,024 bytes accepted, 1,025 refused `malformed`; cap raised to 2048 and lowered to 1023 both red                    | red x2, restored, green |
| `MAX_USER_HANDLE_BYTES` 64 (`:118`)                    | 64 accepted, 65 refused `malformed`; cap raised to 128 and lowered to 63 both red                                   | red x2, restored, green |
| `MAX_SIGNATURE_BYTES` 1024 (`:117`)                    | 1,024 reaches signature check (`signature`), 1,025 refused `malformed`; raised to 2048 and lowered to 1023 both red | red x2, restored, green |

All four caps are reachable from the public entry points, so they are tested
through `verifyAssertion` (and `decodeBase64UrlStrict` directly), not as
defence-in-depth only. Additional mutation: the Bun pin of the production image
(`Dockerfile.production` `FROM oven/bun:1.4.5` changed to 1.4.4) turns the new
G1 test red. Total mutations verified for this PR: 7 (G4), 1 (G5), 1 (G1 pin), 9
in all, each red then restored then green. No claim is made about the other
checks' mutations beyond what #1456 documents.

### LOW-1 field-range coordinates

P-256 `x` or `y` equal to p, p + 1, 2^256 - 1, both coordinates equal to p or to
2^256 - 1, the point (0, 0), x = 0 with the valid y, and the valid x with y = 0
are each refused by `parseCoseKey` and by `verifyRegistration` (`algorithm`); the
unmodified key is still accepted, so none is refused for an unrelated reason. The
runtime already refused every case: **no defect found in production code.** The
runtime is the check here (G1 forbids our own curve math), which is why this is a
pin, not a mutation: it fails if a future runtime upgrade starts accepting them.

### LOW-2 Bun pin

`tests/webauthn-vectors.test.ts` now also compares `Bun.version` with every
`FROM oven/bun:<tag>` in `Dockerfile.production`.

**Decided (item 8 of #1608): the floor job runs them.** The floor job
`bun-version: "1.3.0"` in `.github/workflows/ci.yml` now has a step
"Passkey and WebAuthn tests on minimum Bun" that runs all five webauthn test
files, so the verifier IS exercised on the declared Bun floor. The floor was
not raised: this is the one module whose correctness depends on what the
runtime's crypto actually supports, so a floor that cannot verify a passkey is
a floor the repo does not really support, and that is worth proving on every
PR rather than asserting.

Exactly two tests cannot hold there, because they assert that Bun IS the
pinned version: "Bun version matches the CI pin" and "Bun version matches the
production image (Dockerfile.production)". The floor job sets
`AWCMS_BUN_FLOOR=1` and those two skip (`test.skipIf`); everything else runs
unchanged, algorithm availability included. Measured on Bun 1.3.0 itself:
201 pass, 2 skip, 0 fail across the five files; on the pinned Bun, 203 pass
and 0 skip. They are pure unit tests, so the floor job still needs no database
and no network.

**The floor job earned its place on the first run.** `webauthn-gate-hardening`
passed the RSA-4096 key generation's 120 s bound as `beforeAll(fn, 120_000)`,
and Bun accepts a timeout on a lifecycle hook only from 1.4 onwards. On the
floor that second argument is an error that aborts the whole FILE: 6 tests
never registered and the leg reported `1 error`. A timeout on a `test()` is
accepted by both runtimes, so the key is now built on first use and the bound
sits on the two tests that pay for it. Nothing about the verifier was wrong —
the test file simply could not run on the floor the repo promises, which is
exactly the gap this job closes, and no amount of reading would have found it.

The five file names live in the `test:webauthn` script rather than in ci.yml:
`tests/db-gated-suite-ci-parity.test.ts` requires every root test file named
in a workflow to be DB-gated, and these five are deliberately the opposite.
The script globs `tests/webauthn-*.test.ts`, so a new webauthn test file joins
the floor job automatically.

## S3 prerequisites carried from the audit

Production code is intentionally unchanged in S1. Each item is a requirement on
S3 (or its configuration), listed on #1608:

1. **Warm the algorithm probe at start-up** (`webauthn-cose.ts:201-224`).
   `supportedCoseAlgorithms()` calls `generateKeyPairSync` synchronously on the
   first call (~40-70 ms measured, RSA-2048 keygen dominates), blocking the event
   loop. Call it during boot, before serving; never lazily in a request.
2. **LOW-3, `userHandle: ""`** (`webauthn-verifier.ts:384-390`): an empty string
   is not `undefined`/`null`, so it is decoded and refused as `malformed`. S3 must
   map "no user handle" to an absent field (or `null`) before calling, and must
   not treat the refusal as an authenticator fault.
3. **LOW-4, reserved bits and `run()`** (`:130-138`): reserved flag bits (RFU) are
   ignored, and `run()` reports any unforeseen exception (including a programmer
   bug) as `malformed`. S3 must log the reason class with a monitored counter so a
   spike of `malformed` is investigated, not read as hostile input.
4. **INFO, inputs that must come from the server**: `allowCredentialIds` and the
   stored credential (`credentialId`, `publicKeyCose`, `alg`, `signCount`,
   `backupEligible`, `rpId`) must be read from the database by the server, never
   echoed from the request (`verifyAssertion`, `:354-358`).
5. **INFO, `config:validate`**: `rpId` must be a registrable suffix of every
   configured origin; add that check to `config:validate` in S3.
6. **INFO, `attestation: none`**: with `fmt` ignored and `attStmt` unverified
   (A6), the flags are not covered by any signature at registration. The policy
   (no attestation trust, no authenticator allow-list) must be stated in the S3
   product copy and audit event.
7. **INFO, Ed25519 mixed-order keys**: keys that are a sum of a prime-order point
   and a small-order point are accepted by the runtime (only pure small-order and
   non-canonical encodings are refused, `webauthn-cose.ts:72-95`). Signatures under
   them still verify only for the holder of the private scalar, but the cofactor
   behaviour must be documented in the S3 threat model.

## Status of the S3 prerequisites after #1608

Items 1 to 7 above are settled by PR #1949 for Issue #1608 (`Refs`: the issue body keeps other open items); item 8 is an owner decision recorded below. The list above is kept as the original audit text.

| Item                               | Status         | Where                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Warm the probe at start-up      | DONE           | `warmPasskeyCapabilities()` (`src/modules/identity-access/application/passkey-warmup.ts`), called at module scope in the web composition root `src/middleware.ts`; a no-op unless `AUTH_PASSKEY_ENABLED=true`. Astro loads the middleware module once per process, lazily, so the probe runs before the first request's handlers and never inside a passkey ceremony; it is not run at process boot before listening (the app bundle is a separate module instance from `standalone-entry`, so warming from there would not reach it). Job processes do not verify passkeys and do not warm. `tests/webauthn-s3-prerequisites.test.ts` counts key generation in a fresh process: 3 during warm-up, 0 during the first verification (control without warm-up: 3 during the verification), and loads the real `src/middleware.ts` in a subprocess (with `astro:middleware` stubbed): 3 key pairs when the flag is on, 0 when off. A runtime whose probe lacks ES256 (-7) logs one `passkey.warmup.es256_unavailable` error at start-up.                                                                                                                                                                                                                                         |
| 2. LOW-3 `userHandle: ""`          | DONE           | `verifyAssertion`: absent, `null` and `""` all mean "no user handle". A non-empty value is still strict base64url and must equal the principal's handle.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 3. LOW-4 reserved bits and `run()` | DONE           | Reserved bits are ignored (WebAuthn L3 6.1: the authenticator sets them to zero; 7.1 and 7.2 give the RP no step that refuses them), pinned by tests. `run()` now separates input faults from unforeseen exceptions: the `JSON.parse` and UTF-8 faults are refused as `malformed` where they happen, and anything else is the new reason class `internal`, logged once as `webauthn.verifier.internal_error` (sanitised) and counted. A misconfigured `expected` argument (digest not 32 bytes, empty or non-string origins, an expected `userHandle` outside 1 to 64 bytes, an RP ID that is not an exact lower-case host) is `internal` too: it is the caller's defect. So is anything wrong with the STORED credential in the assertion path (a key that does not parse, an algorithm that disagrees with the key or that the runtime cannot verify): that is our data, not the client's, and `parseCoseKey` now lets an unexpected runtime exception propagate instead of turning every error into a key refusal (only `ERR_CRYPTO_INVALID_JWK` and `ERR_OSSL_*`, the runtime refusing the key material, stay `CoseError`). Registration (client input) keeps its classes. Every outcome increments `webauthn_verification_total{operation,outcome}` (26 series at most). |
| 4. Inputs from the server          | DOCUMENTED     | Threat model, "Verifier contract obligations for S3" (`20_threat_model_security_architecture.md`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 5. `config:validate`               | DONE           | `passkeyRpConfigProblems` (`src/modules/identity-access/domain/passkey-rp-config.ts`) wired into `validateEnv` through `passkeyRpConfigProblemsFromEnv`, active when `AUTH_PASSKEY_ENABLED=true`. `resolvePasskeyRpConfig(env)` in the same file derives the configuration (S3 calls the same function at runtime): the RP ID is ALWAYS the exact `APP_URL` host (ADR-0168 Q2; there is no `AUTH_PASSKEY_RP_ID` override and a set one is reported, never ignored) and the origins are the `APP_URL` origin plus `AUTH_PASSKEY_EXTRA_ORIGINS`, each of which must be that host or a dot-boundary subdomain, exact canonical form, https except localhost outside production. New variables `AUTH_PASSKEY_ENABLED` and `AUTH_PASSKEY_EXTRA_ORIGINS`; S3 adopts these names or renames them in the same change. Limit: the public-suffix test is a short built-in list kept as defence in depth, NOT the full Public Suffix List (not vendored); the exact-host rule of ADR-0168 Q2 is the real defence.                                                                                                                                                                                                                                                                        |
| 6. `attestation: none` policy      | DOCUMENTED     | Same threat-model section; S3 owns the product copy and the audit event field.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 7. Ed25519 mixed-order keys        | DOCUMENTED     | Same threat-model section.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 8. Bun floor job                   | OWNER DECISION | `.github/workflows/ci.yml` is not changed here; options are in the PR description and the report of #1608.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

## Closing G3 (owner activity)

Owner: the repository owner (AhliWeb). The agent cannot close it: it needs real
authenticators and a browser. To close G3, report on #1405:

1. Where the differential harness lives (a repository **other than** this one) and
   the commit SHA, with the versions of `@simplewebauthn/server`, Chrome, and Bun.
2. The CDP virtual-authenticator matrix actually run: transport (internal/usb),
   resident key yes/no, user verification yes/no, and each of ES256 (-7), EdDSA
   (-8) and RS256 (-257) where the browser or device supports it; registration and
   assertion for each cell.
3. The real devices used (platform authenticator on each of Android, iOS, macOS,
   Windows; at least one roaming security key; at least one synced passkey
   provider) with OS and browser versions, and registration plus assertion result
   per device.
4. For every case, the verdict of this verifier and of `@simplewebauthn/server`,
   and a list of every disagreement with its explanation (the 21 explained
   differences of the partial run of 73 cases carry over only if re-run). Zero
   unexplained disagreements is the criterion.
5. A statement that the repository's own gates were green at the same SHA.

Until that report exists, G3 stays NOT MET and #1405 stays open.

## Verification run for this document (2 December 2026)

- `bun test tests/webauthn-gate-hardening.test.ts tests/webauthn-vectors.test.ts tests/webauthn-cbor.test.ts tests/webauthn-verifier.test.ts` through `ci-lokal`: 166 pass, 0 fail, 25,219 `expect()` (Bun 1.4.5).
- Mutation runs as tabled above, each against the new test file or the vectors test.
- Gates that need the full pipeline (`bun run check`, CI integration) are left to CI.
