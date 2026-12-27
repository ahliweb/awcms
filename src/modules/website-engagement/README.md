🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# `website_engagement`

Tenant-scoped **website lead and contact capture** and inbound website interaction events (Issue #1153, [ADR-0155](../../../docs/adr/0155-website-engagement-is-an-intake-only-system-module-with-token-and-origin-provenance.md); design and security notes in [`docs/awcms/website-engagement.md`](../../../docs/awcms/website-engagement.md)).

A tenant's website posts a contact request, a lead or an interaction to ONE public, unauthenticated-by-design endpoint, `POST /api/v1/website-engagement/submissions`. A request is accepted only with an opaque per-**source** token (stored only as a keyed hash, shown once) **and** an `Origin` host registered for that source, within per-address and per-source rate limits, behind an optional Turnstile challenge (verified through the platform's pre-session challenge seam, `enforcePublicFormCaptcha`, Issue #1477: single-use burn, deadline, one provider, uniform refusal; the source still decides `turnstile` or `none` and the expected hostname is the request's verified Origin host), against a **closed, versioned** field set. It is stored with **explicit consent provenance** and source attribution, its contact details encrypted at rest, and announced by an outbox event that a CRM adapter consumes.

**Intake only.** It is not a CRM, a lead pipeline, a forms engine or a chat widget; it creates, matches and merges no person, infers no visitor identity (no fingerprint, cookie, IP or user agent is stored), accepts no HTML or upload and makes no outbound request while ingesting. The embeddable widget was assessed and **not built** (see the design doc).

- **Tables** (`sql/325`): `awcms_engagement_sources`, `awcms_engagement_source_domains`, `awcms_engagement_submissions`; RLS `FORCE`, `WITH CHECK`; integrity guards in `sql/327` (the evidence guard re-created in `sql/1025` and `sql/1050`); permissions in `sql/326`.
- **Events**: `awcms.website_engagement.submission.received` and `...submission.withdrawn` (AsyncAPI), carrying an opaque reference, never the visitor's details.
- **Admin API**: sources (create, change, rotate, revoke, delete), masked submission reads, an audited **reveal**, and the controller's **withdrawal**, which a legal hold stops (`409 LEGAL_HOLD_ACTIVE`, Issue #2355); every route is default-deny.
- **For other modules** (Issue #2340): the port `website_submission` (`_shared/ports/website-submission-port.ts`). `withdrawBySystem` withdraws one submission without a person; `findIdsByContact` answers the ids that carry one of a contact's values. The caller declares the capability in `capabilities.consumes`, and its route or job script gets the ports from `src/lib/retention/website-submission-withdrawal.ts` (it binds the real legal-hold guard) and `src/lib/retention/website-submission-lookup.ts`. Nothing in this repository calls them yet.
- **Admin screens** (Issue #1153, `active`): `/admin/website-engagement` (submission list: keyset-paged, filtered by source, kind and status, masked contact only), `/admin/website-engagement/{id}` (consent record, attribution, provenance and the confirmed, idempotent **withdrawal**) and `/admin/website-engagement/sources` (registered websites, accepted hosts, effective challenge, token **prefix** only, confirmed **revoke**). They read through the API's own directory functions (`application/screen-loaders.ts`), never decrypt and never select a token or its hash. **Source management** (Issue #1477) is on the same screen behind `sources.manage`: register a website, edit it (name, consent or notice, its copy version, challenge, accepted kinds, hosts), pause/resume, and **rotate** the token. The token is shown **once** in a panel the client fills from the create/rotate response (the server never renders it; the response and the page are `no-store`; no storage, URL, log, attribute or audit row holds it) and is cleared on dismissal, `pagehide` and bfcache restore. The audited **reveal** is an explicit button on the detail screen (Issue #1477): shown only to a holder of `submissions.reveal` for a `received` contact or lead, confirmed, then one `POST .../reveal` (audited at warning with the submission id and never the values); the values reach the page as text in one panel that is emptied on Hide, after a minute and on `pagehide`, and a refusal for lack of permission and for a missing submission read as one sentence. It takes no `Idempotency-Key` on purpose: its only write is the audit row each reveal must add, and a replayed answer would either skip that row or keep the personal data in the idempotency table.
- **Consent or notice** (Issue #2379, `sql/1050`, `sql/1052`): a source with `consentMode: notice` belongs to a website that shows a notice and asks for no consent. Its contacts and leads need the version of the notice and no purpose, `respond_to_inquiry` is never stored for them, and `marketing_follow_up` still needs its own box. Every submission keeps a copy of the mode (`consent.mode` in the API and the event). The default is `consent`. A `notice` source must state a `noticeLawfulBasis` (with a reference for a legitimate interest), and every submission keeps that too. A change of the mode or of the basis needs a new copy version. Update every consumer of the event first: `purposes` can be empty.
- **Retention**: declared in `module.ts` through `data_lifecycle` (default 180 days).
- **Configuration**: TWO key rings, `WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS` (contact details) and `WEBSITE_ENGAGEMENT_HASH_KEYS` (source-token and identifier hashes), both required to store anything (fail closed) and sharing no key (ADR-0137 section 3, Issue #1262): with each other, enforced at runtime and by `config:validate`; with another module's ring or single-key secret, enforced by `config:validate`; the optional, transitional `WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS`; and the rate-limit variables in `.env.example`.

Layout: `domain/` (pure: token, validator, origin policy, events, messages, key rings), `application/` (source and submission directories, the intake, the public handler, key-transition counts), `module.ts`. Routes live under `src/pages/api/v1/website-engagement/`.

## Key rings and the single-ring transition (Issue #1262)

Until Issue #1262 one ring, `WEBSITE_ENGAGEMENT_KEYS`, both encrypted contact details and keyed every hash, which ADR-0137 section 3 forbids: a leaked key exposed the ciphertext and the hash oracle at once. It is now **retired**: if it is still set, every route that hashes or decrypts (the public intake, source create and rotate, and reveal) answers 503 (`KEY_RING_UNAVAILABLE` with a generic "key configuration was refused" message, or the generic public refusal) and logs a fixed cause code (`retired_variable`, `missing_or_invalid` or `conflicting_keys`, never a value); `config:validate` fails by name. It is never silently used for either role. Routes that touch no key material (lists, masked reads, update, revoke, delete, withdraw) keep working.

| Variable                              | Role                                                                                                              |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS`  | First key encrypts new contact details; every key decrypts.                                                       |
| `WEBSITE_ENGAGEMENT_HASH_KEYS`        | First key writes every new token and identifier hash; every key verifies.                                         |
| `WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS` | Transitional, verify-only: accepted when a source token (or an older identifier hash) is looked up; never writes. |

Rules checked by the same predicate at runtime **and** in `config:validate`:

- the encryption and hash rings share no key;
- a legacy key is neither a current hash key (by material) nor a current hash key id;
- a legacy key is never the **first** (writing) encryption key;
- a legacy key and an encryption key agree exactly: the same id means the same material, and the same material keeps the same id;
- neither ring's first (writing) key uses a legacy key id.

Checked by `config:validate` only: no ring or legacy key shares material with another module's ring or with the deployment's single-key secrets (the runtime does not read other modules' variables).

**Never reuse a key id for new material.** A key id names the material that wrote a row. Writing a NEW key as `k1` while old rows say `k1` makes every old row look current while it no longer opens. Give every new key a new id; the rules above refuse the cases the configuration can see, and `security:readiness` catches the rest by decrypting one sample ciphertext per encryption key id and recomputing one sample identifier hash per hash key id (it reports key ids only, never a value).

**Runbook for an existing deployment** whose old ring was `k1:<OLD>`:

1. Generate two new keys (`openssl rand -base64 32` twice).
2. Set `WEBSITE_ENGAGEMENT_ENCRYPTION_KEYS=e2:<NEW_E>,k1:<OLD>` (old key last: it only decrypts old submissions), `WEBSITE_ENGAGEMENT_HASH_KEYS=h1:<NEW_H>` and `WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS=k1:<OLD>`; unset `WEBSITE_ENGAGEMENT_KEYS`.
3. Run `bun run config:validate`, then deploy. Every existing source token keeps working: it verifies through the legacy key and, on its first accepted submission, its stored hash is re-written under `h1` (a compare-and-swap, so a rotation that lands meanwhile is never undone). New submissions are encrypted under `e2` and hashed under `h1`.
4. Watch `bun run security:readiness`: "Website engagement source tokens are under the active hash key" lists live sources per key id and fails if a sample does not verify under the configured material. Any token matched under a key other than the active hash key is re-hashed on its next accepted submission (the transition's legacy key, and equally an older key after an ordinary hash-ring rotation). Rotate any source that does not submit (`POST /api/v1/website-engagement/sources/{id}/rotate`). When no live source is left on `k1`, unset `WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS`, unless a module searches by contact: then see "When an old hash key may go" below.
5. "Website engagement contact ciphertexts are under the active key" lists stored contact ciphertexts per key id and fails if a sample per key id does not decrypt. Remove `k1` from the encryption ring only when it reaches zero there **and** in every backup you may restore (ADR-0137 section 2).

**When an old hash key may go.** Identifier hashes (`email_hash`, `phone_hash`) stay under the key that wrote them and are only comparable while that key is configured. The search by contact (Issue #2340) answers `found_incomplete` while a row is under a key that is gone. A deployment that uses the search therefore keeps every old hash key, in `WEBSITE_ENGAGEMENT_HASH_KEYS` or `WEBSITE_ENGAGEMENT_LEGACY_HASH_KEYS`, until no submission is left under its id. Step 5 does not show that: it counts encryption keys, and the hash key can be rotated without them. Count the hashes, as a role that sees every tenant:

```sql
SELECT split_part(hash, ':', 1) AS key_id, count(*)
FROM awcms_engagement_submissions
CROSS JOIN LATERAL (VALUES (email_hash), (phone_hash)) AS hashes (hash)
WHERE hash IS NOT NULL
GROUP BY 1;
```

Never give a new hash key an old id. The search recognises a missing key by its id, so with a reused id it would answer that there is nothing, without a warning.

**Open decision (fail closed).** There is deliberately **no re-encryption or re-hash job** for submissions: a submission is append-only evidence and the `sql/327` guard refuses any rewrite of its ciphertext or hashes outside a withdrawal. Old rows therefore leave through the retention purge (default 180 days) or a withdrawal, and the old key stays a decrypt-only key until then. Loosening the evidence guard to allow an in-place re-key is a separate decision (it would let the application rewrite stored evidence) and is not taken here.

## Open decisions (owner)

- **Source-token rotation grace window (Issue #1477): decided by the owner on 2026-12-01: no grace window.** Today a rotation stops the old token **at once** (fail closed; pinned by the "rotated-away token" case in `tests/integration/website-engagement-database.integration.test.ts`). The owner chose **none** over **N minutes**: an overlap keeps a superseded bearer secret valid and so widens the window in which a leaked token is usable, which is why **N minutes** was rejected. Nothing implements a grace window.
- **DPIA and consent copy sign-off** are human decisions and are not made here.

## Residual risks

- Offline/LAN profile without Turnstile: a leaked token plus a forged non-browser Origin is bounded only by the per-address limit (IPv6 /64 keyed), the per-source budgets and retention.
- The limiters are in-process unless Redis is configured.
- The preflight reveals whether a hostname is an active tenant domain of the deployment (as `newsletter` does).
- Attribution fields are a closed charset but cannot prove a value is not personal.
- A double-click on a challenged form can fail the second (single-use) challenge.
- Audit items L3, L5 and the informational findings are accepted as recorded in the audit report and are not addressed in this slice.
- No public withdrawal channel, no server-to-server mode, no rotation grace window (owner decision, 2026-12-01), no rate limit specific to the reveal (a stolen operator session could read submissions one by one, every read audited), and no date-range filter (the list API has none; the screen filters by source, kind and status). The sources list is the API's bounded list of 200.

## Decision: rotation grace window (Issue #1477)

The owner decided on 2026-12-01: **no grace window**. Rotating a token stops the old token **the moment the rotation commits** (fail closed), and the screen's confirmation says so. A website that has not yet been given the new token refuses every submission until it is. The owner chose this over a short overlap of **N minutes** (two valid tokens for a bounded time), because an overlap keeps a superseded bearer secret valid and widens the window in which a leaked token still works; an overlap would also need a second hash column and its own expiry. Nothing implements a grace window. The host picker offers only this tenant's live domains and only to a caller holding `sources.manage`; it lists hostnames and never a verification token.
