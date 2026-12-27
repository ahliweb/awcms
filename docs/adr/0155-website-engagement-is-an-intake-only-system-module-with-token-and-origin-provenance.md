🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0155-website-engagement-is-an-intake-only-system-module-with-token-and-origin-provenance.id.md)

# ADR-0155 — Website lead and contact capture is an intake-only system module, `website_engagement`, with source-token and Origin provenance

- **Status:** Accepted
- **Date:** 2026-10-27
- **Decision maker:** ahliweb (owner, "Setuju" (2026-11-02, answering the pending-decision summary); the maintainer approval this ADR requires, accepted 2026-11-02)
- **Resolves (when accepted):** the module-admission gate of Issue #1153. Until accepted, #1153 is not ready to implement.
- **Extends:** [ADR-0148](0148-omnichannel-foundation-is-five-gated-capabilities-with-fail-closed-per-account-capability.md) (§2 invariants I1, I7, I8, I9, I12; §6 contact-linkage rule; §10 Phase C row for #1153), [ADR-0094](0094-a-data-subject-is-answered-per-tenant.md), [ADR-0103](0103-newsletter-is-its-own-module.md) (the public-intake pattern), [ADR-0037](0037-data-lifecycle-module-admission.md), [ADR-0134](0134-descriptor-declared-domain-event-consumers.md)
- **Must conform to (not yet decided):** ADR-0153 (Issue #1163, the lead/prospect pipeline). This ADR neither presumes nor pre-empts its outcome; see §6.
- **Related:** Issues #1153, #1139, #1144, #1163; `docs/awcms/21_module_admission_governance.md`

**Implemented by Issue #1153 (2 November 2026)** as the `website_engagement` module: migrations `sql/325`-`sql/327` (the `321-322` reserved in section 9 were taken by other work), `openapi/modules/website-engagement.openapi.yaml`, two AsyncAPI channels. The section 7 challenge question is answered by this ADR's acceptance with the recommended option (Turnstile, verified against the request's own Origin host, with a visible `none` fallback); the embeddable widget was assessed and not built, and the admin screen is deferred. See [`docs/awcms/website-engagement.md`](../awcms/website-engagement.md). The text below is the decision as accepted.

## Context

Verified on `main` at 27 October 2026:

- Issue #1153 asks for a tenant-scoped, publicly consumable website lead/contact event contract with verified tenant origin, source attribution and explicit consent provenance, for a downstream CRM adapter. ADR-0148 admitted the _design_ (Phase C, "independent of C1, conforms to I9") but names **no module, category or home** for it, and says each implementation issue passes its own readiness.
- No module owns visitor-submitted contact data. The audit found:
  - `form_drafts`: an authenticated multi-step draft store. Not a public intake.
  - `newsletter`: an anonymous intake, but its object is a subscriber list with double opt-in (ADR-0103). Its semantics (neutral identical answers, hashed confirmation tokens, `pending`/`active`/`suppressed`) do not fit a one-shot inquiry.
  - `comments`: moderated public content with a timing token and Turnstile.
  - `booking`: reservations.
  - `tenant_domain`: host to tenant resolution. `site_profile`: per-site settings. There is no first-class "website" entity in the repository.
- Reusable building blocks exist and must be reused, not duplicated: `src/lib/security/{rate-limit,request-body-limit,request-origin,turnstile,field-encryption,idempotency-key-bound}.ts`, the `data_lifecycle` registry, `domain_event_runtime` with the outbox, `visitor_analytics` consent handling.
- ADR-0148 §10 and the readiness pack make "anti-abuse challenge decided" a Definition-of-Ready item for #1153, and the #1139 comment says the choice "needs a decision in the PR". It has not been recorded.
- Downstream `awcms-one` commerce owns the CRM customer. Upstream must not create a second customer authority (ADR-0148 context, I7).

## Decision (proposed)

### 1. A new module: `website_engagement`, category **System**, intake only

A new `type: "system"` module (decision tree of doc 21: reusable cross-module capability, not an ERP domain). It owns exactly three things: **sources**, **submissions** and the **outbox event** that announces a submission. It is **not** a CRM, **not** a lead pipeline, **not** a forms engine and **not** a chat widget.

Rejected homes: extending `newsletter`, `comments` or `form_drafts` (each would bend a module whose ADR defines a different object and different public-response semantics; see Options).

Deliberately **out** of the module: stages, owners, scoring, deduplication, conversion, person merge, follow-ups (all #1163 / downstream); arbitrary HTML, file upload, live chat and an embeddable widget (the issue allows a widget only after a CSP/SSRF/multi-domain review, which is a separate later decision); building a second forms engine (the module stores a **bounded, schema-validated** payload; form rendering stays with the website).

### 2. Data model (shape, not DDL; the migration lands with the implementation)

All tables are tenant-scoped with RLS `FORCE` and default-deny RBAC/ABAC (I1).

- **`engagement_sources`**: one row per website/form channel of a tenant: `id`, `tenant_id`, `code` (unique per tenant), `name`, optional `tenant_domain_id` (the host(s) allowed), `status`, `form_schema_version`, `consent_copy_version`, challenge mode, `token_hash`, `token_prefix`, rotation timestamps, soft delete. **Three websites under one tenant are three sources**; two tenant domains may map to one or more sources.
- **`engagement_submissions`**: `id`, `tenant_id`, `source_id`, `event_id` (client-supplied idempotency/replay key), `received_at`, `occurred_at`, `kind` (closed list: `contact`, `lead`, `interaction`), `payload` (bounded, allow-listed fields), `locale`, attribution (`referrer_host`, UTM fields, landing path; no full URL query), consent block (see §5), `privacy_class`, `status`, and **encrypted** direct identifiers (email, phone, name) using the shared field-encryption helper with keyed hashes for lookup (ADR-0137 pattern). Unique `(tenant_id, source_id, event_id)` is the replay key.
- No visitor identity is inferred: no fingerprint, no cookie, no IP stored in clear (only a short-lived keyed hash for rate limiting, which is not persisted on the submission).

### 3. Authenticated provenance: source token plus Origin/host check (conforms to ADR-0148 I9 and the #1139 conditions)

1. The tenant is resolved **from the source token** (an opaque, high-entropy per-source bearer, stored only as a keyed hash, shown once on creation, rotatable and revocable). A `tenant_id`, `source_id` or `tenant_code` in the body or query is **ignored if present and rejected if it disagrees** (tenant-ID-substitution test).
2. The request's `Origin` (falling back to `Referer` host) must match the hosts registered for that source through `tenant_domain`. A mismatch is rejected before any database write. The token is a bearer secret visible in page source, so it is **not** treated as proof that the caller is the website: the Origin check, the challenge and the rate limit are co-equal controls. A forged `Origin` from a non-browser client is possible; therefore the Origin check is defence in depth, never the only gate, and server-to-server submissions use a distinct non-browser mode (signed with a separate secret) that is out of scope until requested.
3. CORS: the endpoint answers preflight only for the source's registered origins (reuse the `newsletter-cors` approach), with no wildcard and no credentials.

### 4. Public intake endpoint behaviour

- `POST /api/v1/website-engagement/submissions` (versioned, public, anonymous; OpenAPI + AsyncAPI in the implementation PR).
- Order of checks, cheapest first and **before database work**: method and content-type, `Content-Length` and streamed body cap, per-IP and per-source rate limit (reuse `rate-limit`), token and Origin check, anti-abuse challenge (§7), schema validation, then one transaction.
- Validation: closed field set per `form_schema_version`, length caps, no HTML (text is stored as text and escaped on output, never rendered raw), no upload, no URL fetch (SSRF: the module makes **no** outbound request while ingesting).
- Idempotent: a duplicate `(source, event_id)` returns the **same** neutral success body and does not create a second row or event. The response never reveals whether a person or address was already known (the ADR-0103 principle).
- Failures use the standard envelope with generic messages; the log and audit record carry a redacted fingerprint, never the payload or address.
- A honeypot field and a minimum-fill-time token (as `comments` does) are cheap additional signals; they do not replace the challenge.

### 5. Consent, opt-out and UU PDP (Law No. 27/2022) minimisation

- A submission is accepted only if the form states the processing purpose. The record stores the **consent provenance**: `consent_given` (explicit boolean, never pre-ticked or inferred), `consent_purpose` (closed list, e.g. `respond_to_inquiry`, `marketing_follow_up`), `consent_copy_version` (the exact text version shown), `consent_source` (source code and page path), `consent_at`. Responding to the inquiry and marketing follow-up are **separate** purposes with separate boxes; marketing consent is never implied by the inquiry (ADR-0148 I8).
- **Opt-out / withdrawal** is a first-class operation by the controller (admin, audited) and by the data subject through a later subject-rights channel (ADR-0094). Withdrawal marks the submission and emits a withdrawal event; downstream consumers must honour it. Raw withdrawal requests from the public are out of this first slice and recorded as a limitation.
- **Minimisation:** collect only the fields the source's schema declares; no national ID numbers, no special-category data (the validator denies those field names, as `form_drafts` denies secret-shaped names); direct identifiers encrypted at rest and masked in admin lists, logs and events (the event carries a reference and a privacy class, not the address, unless the consumer is explicitly granted).
- **Retention:** declared on day one in the migration through the `data_lifecycle` registry (ADR-0148 I12): a default retention window per tenant, expire-then-purge, legal-hold aware, subject-data descriptor per ADR-0094. The ADR proposes a default for the maintainer to confirm; the controller (the tenant) sets the final window.
- The controller's DPIA and the consent copy are **human sign-offs this ADR cannot give** (as in ADR-0148).

### 6. CRM seam that does not presume ADR-0153

The only outward surface is a domain event published through the outbox (ADR-0134 descriptor-declared consumers), e.g. `website_engagement.submission.received`, in the ADR-0148 §6 envelope: `tenant_id`, `source_id` (the channel account analogue), `event_id` (the provider-event-id analogue), `occurred_at`, authenticated provenance (`source_token`, `origin_verified`), `correlation_id`, `privacy_class`, plus the consent block and attribution. The event carries an **opaque submission reference** and the minimum needed; a consumer reads details through a sanctioned port with its own permission.

- No person is created, matched or merged here. Linking a submission to a CRM person happens **only** downstream through `contact_link_evidence` with a deterministic method (the visitor typed the identifier on a first-party form, which is exactly what this module records) (ADR-0148 §6).
- **Whatever ADR-0153 is accepted as governs the consumer side.** If ADR-0153 admits a `lead_pipeline` bounded context, it subscribes to this event; if it composes from existing modules, those subscribe; if it is rejected, the downstream consumer (awcms-one) subscribes. This module's event contract is the stable seam in all three cases. If ADR-0153's accepted outcome requires a different event shape or a different owner of capture, this ADR must be amended before implementation proceeds.

### 7. Anti-abuse challenge: OPEN QUESTION for the maintainer

**Recommended option (not decided by this document): Cloudflare Turnstile**, reusing `src/lib/security/turnstile.ts` (server-side verification with action, hostname and freshness checks, bounded body, no token logging). Required per source and honoured per deployment profile: where `TURNSTILE_ENABLED` is off (offline/LAN) the module falls back to the **non-third-party** controls only (token, Origin, rate limit, honeypot, timing token, proof-of-work optional) and the source is marked `challenge: none`, which the admin UI must show. Default for public deployments: challenge required.

| Criterion               | **A. Turnstile (recommended)**                                                                                | B. Self-hosted proof-of-work (e.g. ALTCHA)                             | C. Honeypot + timing token + rate limit only        | D. Image/puzzle CAPTCHA (reCAPTCHA/hCaptcha)         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------- |
| Security                | Strong against commodity bots; server-verified; action/hostname binding; one third party sees visitor signals | Raises per-submission cost; weaker vs. determined bots; no third party | Stops naive bots only; trivial for targeted scripts | Strong; heavier third-party data flow                |
| Accessibility (WCAG)    | Usually invisible or one click; no image puzzle; keyboard operable                                            | Invisible to the user; costs CPU on low-end phones                     | Fully invisible; nothing to fail                    | Image/audio puzzles are the worst accessibility case |
| Privacy / UU PDP        | Visitor data processed by Cloudflare, outside Indonesia: controller must disclose (ADR-0148 Art. 56 reading)  | No third party; best fit for strict deployments                        | No third party                                      | Third party plus tracking concerns                   |
| Performance / SEO / UX  | One script on form pages only (CSP origin added only where active); no layout shift when invisible            | No external script; adds hashing time before submit                    | Zero cost                                           | Heavier script, visible friction                     |
| Maintainability         | Adapter exists and is hardened; one more env pair per deployment                                              | New code to own and keep correct; more tests                           | Existing pieces                                     | A second adapter                                     |
| Scalability / operation | Offloaded to the provider; availability dependency fails **closed**, so an outage blocks forms                | Scales with our CPU; no dependency                                     | No dependency                                       | Provider dependency                                  |
| Offline/LAN profile     | Not available (off); falls back to C                                                                          | Works                                                                  | Works                                               | Not available                                        |

Reasoning for A: it is already in the repository and reviewed (ADR for online auth hardening), has the best accessibility and lowest friction, and the issue's acceptance list (forged Origin, malicious payload, duplicate form) is addressed by the other controls in §3 and §4 rather than by the challenge alone. B is the strongest alternative if the maintainer prefers no third-party processing; it can be added later as a second `challenge` mode without changing the contract. **The maintainer decides; acceptance of this ADR with a different answer to this question changes only §7 and the implementation's challenge adapter.**

### 8. Authorisation, audit, admin read access

- Admin read is **default-deny** behind a seeded permission triple (e.g. `website_engagement.submission.read`), plus separate grants for `source.manage` (create, rotate, revoke) and `submission.withdraw`/`purge`. Seeded to the roles the owner decides, enforced by the endpoint and navigation `requiredPermission` (the repo's recurring trap, per AGENTS.md).
- Audit (with redaction): source create/rotate/revoke, token reveal, submission read of decrypted identifiers, withdrawal, purge. The public intake itself is logged as a redacted metric, not as an audit row per anonymous request.
- The navigation entry and its admin page ship in the same change (AGENTS.md rule).

### 9. Sequencing and gates

Implementation (migrations 321-322 reserved to this issue) starts only after: this ADR is **Accepted**, the §7 question is answered, and ADR-0153's direction is known well enough to confirm §6 (or §6 is amended). Then the normal checks: security review (public unauthenticated write surface), full `bun run check`, OpenAPI and AsyncAPI in sync, EN/ID docs, changeset, and the acceptance list of the issue (two domains, three websites in one tenant, forged Origin, duplicate, opt-out, malicious payload, tenant-ID substitution, localisation, WCAG, DB RLS, 2-tenant tests).

## Options considered (module home)

| Criterion        | **A. New `website_engagement` system module (chosen)**                     | B. Extend `newsletter`                                                | C. Extend `comments` or `form_drafts`           | D. Build it downstream only (`awcms-one`)                                       |
| ---------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------- |
| Security         | One reviewed public write surface; token/Origin/consent owned in one place | Mixes a subscriber list's neutral-response rules with inquiry storage | Moderation/draft semantics unrelated to intake  | Moves the public surface away from the upstream gates (ADR-0055 upstream-first) |
| Maintainability  | Narrow, removable, single responsibility                                   | Dilutes ADR-0103's definition of the module                           | Same dilution, plus coupling to unrelated tests | Every product re-derives it                                                     |
| Performance      | Independent rate limit and retention tuning                                | Shared limits and indexes                                             | Shared                                          | Same as A                                                                       |
| Scalability      | Rows and sources, not queues; outbox for consumers                         | Same, tangled                                                         | Same, tangled                                   | Same as A                                                                       |
| Compatibility    | Additive; inert until a source exists                                      | Changes a live module's contract                                      | Changes a live module's contract                | Divergence from upstream                                                        |
| Operational cost | One more module, flag-free (inert without sources)                         | Lowest new surface, highest coupling                                  | As B                                            | Lowest upstream                                                                 |

## Consequences

- **Positive:** a single, reviewable public intake surface with provenance, consent and retention decided up front; a stable event seam for whichever CRM consumer ADR-0153 settles on; no second forms engine or customer authority.
- **Negative / trade-off:** one more module; a public unauthenticated write endpoint to defend permanently; a bearer token that is public by nature, so Origin, challenge and rate limit must all hold; a third-party dependency if Turnstile is chosen.
- **Neutral:** inert until a tenant creates a source; no change to any existing module; offline/LAN deployments can still capture with the non-third-party controls.
- **Limitations recorded:** no public withdrawal channel in the first slice; no server-to-server signed mode; no widget; no live chat (needs its own approval); no deduplication or person matching.
- **Human sign-off still needed:** maintainer acceptance; the §7 challenge decision; the controller/DPO for consent copy, DPIA and retention window; the security review at implementation.

## Alternatives rejected

- **A second forms engine** that renders and stores arbitrary forms: out of scope, duplicates the website's own form rendering, and widens the validation surface.
- **Trusting the Origin header alone**: non-browser clients forge it.
- **Taking the tenant from the request body or from the Host alone**: the substitution risk the #1139 conditions name; host-only resolution also fails for third-party-hosted forms.
- **Storing full IP addresses, fingerprints or cookies to "recognise" visitors**: violates minimisation and the no-inferred-identity rule.
- **Creating or matching CRM people upstream**: ADR-0148 I7 and the ADR-0153 question.

## Addendum 2026-12-26 — a submission can be withdrawn without a person, and found by contact (Issue #2340)

A controller may have to erase sooner than the 30-day retention minimum: a child's data whose guardian does not confirm within a week. Until now a person had to press the button, on holidays too. And section 5 stored keyed hashes for a person's request, but nothing searched them. Both are now a port for other modules, `website_submission` 1.0.0 (`src/modules/_shared/ports/website-submission-port.ts`). There is no HTTP route, no permission and no bulk form, and nothing in this repository calls it yet.

1. **Reasons of the system.** A closed list of its own: `consent_not_confirmed` and `erasure_request_executed` (owner decision, 26 December 2026). A person cannot pick them, the system cannot use a person's three, and a row with one of them names no person (CHECK in `sql/1025`). "The retention period ended" is not a reason: it would be a way around the minimum.
2. **One submission per call, by id, in the caller's transaction.** The contact details, hashes and masked values are erased as in section 5, with one `submission.withdrawn` event and one audit row that names the module and the reason. An unknown id, another tenant's id and a malformed one get the same answer. Repeating it changes nothing: the first actor and reason stand. If the caller rolls back, everything goes, the audit row included.
3. **The calling module declares itself.** It must list `website_submission` in `capabilities.consumes` of its descriptor. This is a declaration, not a lock: code in the same process could name another module. It makes every caller visible in review and in the audit log. What bounds a caller is its database role.
4. **What a job may do** (owner decision, 26 December 2026: column grants). `awcms_worker` may UPDATE the five emptied columns, `status`, `withdrawn_at` and `withdrawal_reason`, and may read `status`, `source_id` and `privacy_class` of a submission and `id`, `tenant_id` and `code` of a source. A RESTRICTIVE policy allows one change only: from `received` to `withdrawn`, now, for a reason of the system, with the five columns empty. So a compromised job can erase live submissions of any tenant, without a legal-hold check. It could already delete them (the retention purge). It cannot read a contact, name a person, use a person's reason, set another date or change a withdrawn row. It cannot test a guess at a contact either: the evidence guard of `sql/327`, re-created in `sql/1025`, refuses a job before it compares anything with the stored row, with one message for a right and a wrong guess. A job can still learn whether a contact column is empty. `security:readiness` pins the column grants, the policy and that guard.
5. **A legal hold wins over an erasure.** The port answers `held` and changes nothing; the caller asks again after the release. Source: `docs/awcms/data-lifecycle.md`, "Legal hold vs the right to erasure", ADR-0108, and the owner's same decision for Issue #2341. The hold is enforced in code, with the tenant's retention lock (Issue #1938), not by the database. A caller gets the port from `src/lib/retention/website-submission-withdrawal.ts`, which binds the real guard; a test refuses any other use of the factory in `src/` or `scripts/`. The answers `held` and `refused` write no audit row here: the caller records them.
6. **Withdrawal by a person.** This addendum left the withdrawal by a PERSON (section 5) without a legal-hold check. Since Issue #2355 a legal hold stops it too (addendum of 27 December 2026).
7. **Finding by contact** compares keyed hashes and decrypts nothing. The caller passes every written form (`0812…`, `62812…`, `+62812…`), at most ten values. The port does not derive one from another, because that needs a country and a wrong guess would name a stranger's submission. It answers ids only, at most 500. They are the submissions that carry one of the values, which is not proof that they are one person's. One audit row per search holds the numbers and never a value or an id.
8. **"None" must mean none.** A hash written under a key that is no longer configured cannot be compared. The key id tells which key that was, so an id must never be reused for another key: the search would then answer "none" without a warning. If the tenant has such a row, or more than 500 match, the answer is `found_incomplete`. Without usable keys it is `misconfigured`.
9. **A job may not search.** Source: the issue limits a job's rights to the emptied columns, and `sql/325` and `security:readiness` pin that a job reads no hash. With the hash key as well, a job could test which numbers are in the table. An UPDATE does not answer that question either (item 4). The search is for a request, as `awcms_app`; its audit row can name the person who asked.
10. **The event contract is widened, not changed.** `submission.withdrawn` stays version 1.0; its `reason` may carry two more values. A consumer that switches over the reasons must accept them. The one consumer here, the inbox, does not read the reason.
11. **What this does not do.** A lead made from the submission stays; erasing it is an operation of `crm_leads`. The retention minimum does not change.

Rejected: a SECURITY DEFINER function with its own role instead of column grants. It would be tighter, but it is one more privileged role to maintain, and the policy already limits the change to an erasure.

## Addendum 2026-12-27 — a legal hold also stops a person's withdrawal (Issue #2355)

This settles item 6 of the addendum of 26 December 2026. A legal hold wins over any erasure, so the withdrawal by a person (section 5) now asks the same guard as the withdrawal by the system, for the same descriptor (`website_engagement.submissions`), in the transaction that erases.

1. **Held: `409 LEGAL_HOLD_ACTIVE`.** Nothing changes and no event is published. One audit row, `website_engagement.submission.withdraw_refused_legal_hold`, names the submission, the person who asked and the reason they gave. The refusal is not stored for replay, so the same `Idempotency-Key` decides again after the release.
2. **An unknown id stays a 404 and a withdrawn submission stays a 200.** Neither has anything left to erase, so the hold is not asked.
3. **The guard is a required argument** of `withdrawSubmission`. The route passes the real one; this module must not import it (ADR-0011).

The hold is enforced in code, with the tenant's retention lock (Issue #1938), not by the database.

## Addendum 2026-12-27 — a form source may show a notice instead of asking for consent (Issue #2379)

Section 5 made `respond_to_inquiry` a box that every contact and lead had to carry. A website that only answers a question, and tells the visitor so without a box, had to send it as well. Its record then named a consent that nobody was asked for.

1. **A source has a `consentMode`: `consent` or `notice`.** `consent` is the default and the value of every source that exists; its rules do not change. `notice` says what the website shows.
2. **A `notice` submission needs the version of the notice and no purpose.** A missing or stale version is refused as before (`409 CONSENT_COPY_MISMATCH`).
3. **`respond_to_inquiry` is never stored for a `notice` submission.** A form that still sends it is accepted, and the purpose is left out of the record and the event. The database refuses such a row too.
4. **`marketing_follow_up` needs its own box in both modes.** `consent_at` is set only when a box was ticked.
5. **The submission keeps a copy of the mode** (`consent_mode`), which the evidence guard makes unchangeable. A later change of the source does not change what an older record means. A contact or lead from before `sql/1050` has none and was a consent; an interaction has none because it has no consent at all. No row was rewritten.
6. **Readers can tell the two apart.** `consent.mode` is in the admin API, on both screens and in `submission.received`, which stays version 1.0 because the field is an addition. **A contact or lead event of a `notice` source can carry `purposes: []` and `consentAt: null`**, which no contact or lead event did before. A consumer that predates `consent.mode` must be updated before its tenant switches a source to `notice`.
7. **A lead never calls a notice a consent.** `crm_leads` files a lead with the legal basis of the tenant's intake rule. When that basis is `consent` and the submission saw a notice, the writer answers `notice_is_not_consent`, makes no lead, logs a warning and writes an audit row (`crm_leads.website_intake.notice_is_not_consent`: ids and the kind, no value of the visitor). A rule with another basis makes the lead. The skip is final: correcting the rule later does not bring those submissions back as leads. They stay in the submission list.
8. **A change of the mode needs a new `consentCopyVersion`**, in both directions (`422 CONSENT_COPY_VERSION_UNCHANGED`). A page that was open before the change still sends the old version and gets the 409 of item 2. Without this rule, a form that showed a notice and still sends `respond_to_inquiry` would be stored as a consent after the source goes back to `consent`. The earlier versions of a source are not kept, so the server cannot see that a label is used a second time. Never reuse one.
9. **A change of the mode is audited** at warning with the old and the new value.
10. **A `notice` source states its lawful basis** (owner decision, 27 December 2026). `noticeLawfulBasis` is `pre_contract_request`, `legitimate_interest` or `public_task`. The controller chooses it, and there is no default: a create or a change to `notice` without one is refused (`422 NOTICE_LAWFUL_BASIS_REQUIRED`), by the database too. A legitimate interest also needs `noticeLawfulBasisReference`, one line that names the controller's own analysis. A source that asks for consent has neither field. Another basis needs a new `consentCopyVersion`, like a change of the mode (item 8): the visitor must have read the basis that is stored. Another reference needs none: it names a document of the controller, not something that the notice tells the visitor.
11. **`pre_contract_request` is narrow.** Article 42 of Government Regulation (PP) 33/2026, in force from 16 January 2027, covers a person's request only when an agreement is in view, such as a question about a price or an order. A general question needs another basis.
12. **Each submission keeps the basis and the reference of its time.** The evidence guard makes both unchangeable. They are in the admin API, on the detail screen and in the audit row of the source, and not in `submission.received`. The basis of a lead stays the one of the tenant's intake rule (item 7); nothing compares the two.

Rejected: a third purpose such as `informed`. The purposes are what a visitor ticked, and a reader that only checks for a purpose would have taken it for a consent.

Rollback: set every source back to `consent`, each with a new copy version that its website shows too. The old CHECK can return once no `notice` row is left.
