🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# Email

Reusable, provider-neutral email service ported from awcms-mini (epic #492).
Generic infrastructure — analogous to `sync_storage`'s object-storage port —
for password reset, system announcements, and workflow notifications; **not**
a domain-specific "send a receipt" feature. Mailketing is _one_ adapter, not
a reason the module becomes domain-specific.

Schema, RLS, delivery queue, and ABAC permissions live in
`sql/014_awcms_email_schema.sql`. The module depends on `tenant_admin`,
`profile_identity`, and `identity_access`.

## Provider contract — `domain/email-provider-contract.ts`

The `EmailProvider` port (`send`, `healthCheck`) plus the DTOs
`EmailMessage`/`EmailAddress`/`EmailAttachmentRef` (attachment references,
never raw bytes) and `EmailDeliveryResult` (`retryable` distinguishes a
transient failure worth retrying from a permanent one). Directly analogous to
`sync-storage`'s `ObjectUploader` — one interface, concrete adapters resolved
at a single edge (`infrastructure/email-provider-resolver.ts`), never
imported by name anywhere else.

Provider calls **never** happen inside a DB transaction (ADR-0006, doc 16
§Transactional outbox). Callers write an `awcms_email_messages` row inside
their own business transaction; a separate dispatcher
(`application/email-dispatch.ts`, `bun run email:dispatch`) claims rows in a
short transaction (`FOR UPDATE SKIP LOCKED`, reusing `next_attempt_at` as the
claim lease), calls `EmailProvider.send` **outside** any transaction, then
finalizes to `sent`/`retry_wait`/`failed`/`suppressed` and records an
`awcms_email_delivery_attempts` row.

The claim lease is **read back**, not just written (Issue #143): a row left
`sending` by a worker that died mid-pass is re-claimed once its lease
(`EMAIL_DISPATCH_LEASE_MINUTES`) expires — same rule as
`sync-storage/application/object-dispatch.ts`. Without that, such a row is
permanent limbo: every finalize is guarded by `status = 'sending'` and
`cancelEmailMessage` refuses `sending`. The accepted trade-off is one possible
duplicate send when the crash lands between "provider accepted" and FINALIZE;
the attempts ledger is idempotent per `(message_id, attempt_no)`, so a
re-claim can never abort the pass. A re-claim of an expired lease also counts
as a failed attempt (Issue #1985): the claim increments `retry_count`, and a
re-claimed row whose counter has reached `EMAIL_SEND_MAX_RETRIES` is failed
with `LEASE_EXPIRED_RETRY_CAP` without being sent, so a message that keeps
killing its worker cannot crash-loop the dispatcher. Templates are looked up
once per distinct `template_key` per pass, not once per message.

### Adapters

- `infrastructure/mailketing-provider.ts` — the real adapter.
  `POST {baseUrl}/api/v1/send`, form-urlencoded
  `api_token`/`recipient`/`from_email`/`from_name`/`subject`/`content`,
  JSON response `{status, response, message_id?}`. Auth is token-only
  (`EMAIL_MAILKETING_ACCOUNT_ID` is an operator label, never sent to the
  provider). One send = one recipient — hence one `awcms_email_messages` row
  per recipient. HTTP/network/timeout/5xx failures are `retryable: true`; a
  `status:"failed"` business rejection is `retryable: false`. Per-provider
  circuit breaker (`getProviderCircuitBreaker("email-mailketing")`). Egress goes
  through `ssrfSafeFetch` (Issue #1987) with `maxRedirects: 0` (the form body
  carries the token), a 64 KiB response cap and a total timeout that aborts the
  connection; a private or loopback `EMAIL_MAILKETING_API_BASE_URL` is refused.
  The connection is pinned to the address the guard validated (the guard's
  default since Issue #2048; `Host` and the TLS certificate check keep
  `api.mailketing.co.id`). `tests/outbound-fetch-gate.test.ts` fails on a new bare
  `fetch(` under `src/modules/**` and `scripts/**`.
- `infrastructure/mailketing-v2-provider.ts` — **optional** Mailketing REST
  API **v2** adapter (Issue #1159, ADR-0151 §1), selected only by
  `EMAIL_MAILKETING_API_VERSION=v2`. `POST /api/v2/send` as JSON; the token is
  sent in **one header only** (never URL, query, body, log or result):
  `X-Api-Token` by default, or `Authorization: Bearer` when
  `EMAIL_MAILKETING_V2_AUTH_SCHEME=bearer` (ADR-0151 Q12; an unknown value is a
  deferred configuration error and nothing is sent). **Open decision:** the
  default rests on live evidence from one production consumer (issue #1159
  comment, 2026-11-14); `bearer` has none, and the vendor's canonical form is
  confirmed only by the stage-2 check (`EMAIL_MAILKETING_V2_VERIFIED`). Egress goes through `ssrfSafeFetch` to the **fixed** host
  `https://api.mailketing.co.id` (`EMAIL_MAILKETING_API_BASE_URL` must be unset
  or exactly that origin), with `maxRedirects: 0`, a total timeout and a
  response-size cap. Classification (pure, `domain/mailketing-v2-contract.ts`):
  200 `success:true` = **accepted/queued by the provider, not delivered** (stored
  as `sent`, `message_id` kept as `provider_message_id`, never an idempotency
  key); 200 `success:false` = refusal (terminal); 404 / 422 terminal;
  **401** = terminal and **operator-actionable** (a rejected API credential, owner
  decision 2026-12-16): never retried, and the dispatcher also logs
  `email.dispatch.credential_rejected`, counts `credentialRejected`, and
  `email:dispatch` prints `credentialRejected=N` plus a `CREDENTIAL REJECTED`
  line and exits non-zero; **403** = terminal per-item permission answer
  (unverified sender), **not counted by the breaker**; **402** = held in `queued` for 15 minutes without spending a retry
  or writing an attempt, and **bounded**: once the message is older than 1 hour
  it fails with `CREDIT_HOLD_BUDGET_EXCEEDED` instead of arriving late;
  **429** = retry no sooner than `Retry-After` (clamped 1 s to 1 h); 5xx /
  timeout / network / egress-policy denial = retryable. A **200 with no boolean
  `success`** (or non-JSON) is **uncertain**: the provider may have accepted it,
  so it is terminal, never retried (no duplicate copies), and counted
  `uncertain`. Results carry
  fixed text plus a status code, never provider body text or a recipient.
  Breaker key is shared with v1 (`email-mailketing`) and counts service-level
  faults, malformed 200s, egress denials and 401/402 **and also refusals**
  (`success:false`, 404/422/other 4xx): 5 consecutive open it and any success
  resets it, so one bad recipient never trips it but a wrong field name cannot
  silently mark the whole queue `failed`. 403 is deliberately outside the
  breaker (one unverified sender must not stop mail for the other senders that
  share the account's breaker; it neither records a failure nor a success, and
  a half-open trial permit is released). Health probe
  is `GET /api/v2/credits` (read-only, never sends mail). **The v2 send-body
  field names and all provider statuses come from the documented contract
  (v2.0.2); they have not been verified against the live API.**
- `infrastructure/log-email-provider.ts` — `EMAIL_PROVIDER=log`. Writes a
  structured log line (recipient masked, reusing
  `profile-identity/domain/identifier.ts`) instead of calling a real
  provider; used for local dev without credentials and for tests. This is
  **different** from `EMAIL_ENABLED=false` (the dispatcher never claims rows
  at all in that case).

## Template management

`template_key` doubles as the category for allowlist purposes
(`domain/email-template-categories.ts`). Six fixed base categories
(`auth.password_reset`, `system.announcement`, `system.security_notice`,
`system.maintenance`, `workflow.task_assigned`, `workflow.decision_required`)
plus `derived.transactional` each carry an allowed-variable list, and (#1044) the
three `hr.attendance_correction_{applied,rejected,cancelled}` categories
(`userName`, `employeeName`, `correctionDate`; never a reason) that
`hr_workforce` sends through the `workflow_notification` capability this module
now provides (`application/workflow-notification-port-adapter.ts`, subject
rendered in the tenant's default locale). `comments.reply_confirmation`
(`confirmUrl`, `unsubscribeUrl`, `siteName`, #2592) is the confirmation mail of
a comment reply subscription, queued for an address without an account through
the `direct_address_mail` capability
(`application/direct-address-mail-adapter.ts`), which also cancels the mails
that still wait for one address. A module
declares its own `derived.<name>` category in its descriptor
(`emailTemplateCategories`, ADR-0164), resolved on demand in every process
including `email:dispatch`; an undeclared category is rejected at create
(fail-closed). The categories a worker transaction may enqueue are rows of
`awcms_email_worker_categories` (sql/410), not a function body: a module seeds
its row in its own migration. The worker's UPDATE on `awcms_email_messages` is
column-only (sql/415, Issue #1364): `status`, `next_attempt_at`, `retry_count`,
`last_error`, `sent_at`, `provider_name`, `provider_message_id`. It cannot
rewrite a queued row's recipient, subject, variables, template or category
(pinned in `security:readiness` as `WORKER_COLUMN_GRANTS`).

- Body columns are `jsonb` per-locale (`{"en": "...", "id": "..."}`, doc 04
  §Multi-language content). Rendering (`domain/email-template-render.ts`)
  resolves the locale, filters caller variables through the category
  allowlist (unlisted variables are silently dropped, never substituted),
  then substitutes `{{key}}` tokens — HTML-escaped for `htmlBody` only.
- The subject is rendered when a mail is queued and is stored on its row; the
  body is rendered when the mail is sent. Both use the language of the row
  (`locale`, `sql/1055`, Issue #2315). A row without one, such as a workflow
  notification or a row from before the migration, uses the tenant's default
  language (`application/tenant-mail-locale.ts`). The announcement endpoint and
  the newsletter confirmation take the `locale` of the request, or the tenant's
  default language when there is none; the announcement preview follows the same
  rule. The whole mail is in one language: the requested one only when
  the subject and every authored body have it, otherwise English. The queue row
  stores that result, and the template preview shows it.
- Known limit: `awcms_worker` may not write the language column, so a mail that
  the worker queues has none. Its title is in the tenant's default language at
  that moment, and its body in the default language when it is sent. The two
  differ only if the tenant changes its default language, or somebody adds or
  removes a language of the template, while the mail waits.
- Validation (`domain/email-template-validation.ts`) enforces the
  `templateKey` format + known category, an `en` entry on each localized
  text, 2-letter locale codes, and rejects `htmlBodyTemplate` containing
  `<script>`/`<iframe>`/inline event handlers/`javascript:` (defense in depth
  on top of render-time escaping).
- CRUD + soft-delete/restore + preview:
  `POST/GET/PATCH/DELETE /api/v1/email/templates[/{id}]`,
  `POST /api/v1/email/templates/{id}/restore` (dedicated action),
  `POST /api/v1/email/templates/{id}/preview` (renders with synthetic sample
  data — never a real recipient address, never touches the queue).
- Default template copy (EN+ID) for the base categories lives in
  `domain/email-default-templates.ts`; `seedDefaultEmailTemplates` inserts
  them for one tenant (idempotent — never overwrites a tenant customization),
  run via `bun run email:templates:seed-defaults -- --tenant=<id> --actor=<tenantUserId>`.

## Announcement / notification workflows

`POST /api/v1/email/announcements` (bulk-capable enqueue) and
`.../preview` (dry-run) —
`application/announcement-directory.ts` + `domain/announcement-validation.ts`.

- **Targeting** — `{type:"users", userIds}` (explicit, bound via
  `tx.array(ids,"uuid")`), `{type:"role", roleId}`, or `{type:"tenant"}`.
  Each target resolves only **active** identities and always excludes anyone
  on `awcms_email_suppression_list`.
- **Two-tier ABAC** — `email.notification.create` is required for every
  request; `target.type = "role"|"tenant"` (unbounded) **additionally**
  requires `email.announcement.create`.
- **Idempotency required** — `Idempotency-Key` is always demanded (reuses
  `_shared/idempotency.ts`).
- **Preview is safe** — returns only `matchedCount` + a rendered synthetic
  sample; never a recipient list/address, never touches the queue.
- One `awcms_email_messages` row per recipient sharing a `correlation_id`;
  the subject is rendered per-recipient at enqueue. Audit is one row per
  request (`announcement_sent`) with counts only, never a recipient list.
- **Bounded + batched** (Issue #153) — `role`/`tenant` targets resolve at most
  `ANNOUNCEMENT_MAX_RECIPIENTS` (5000) rows, ordered deterministically, and are
  enqueued with multi-row `unnest` INSERTs of 500 rows each rather than one
  INSERT per recipient. Hitting the cap returns `truncated: true` from
  `enqueueAnnouncement` and logs `email.announcement.recipients_truncated` at
  `warning` — reaching an audience larger than the cap needs an async enqueue
  job, which does not exist yet.

## Notices about an automatic erasure (Issue #2405)

`domain/email-erasure-notice.ts` holds four fixed texts, in English and Indonesian: for a
deleted profile the categories `system.erasure_notice_before` and
`system.erasure_notice_after`, for an inactive account
`system.account_erasure_notice_before` and `system.account_erasure_notice_after`. Like the test
message they are not template categories: a tenant cannot change them. They go out from the
deployment's own sender as `security` mail, so an unsubscribe does not stop them; a block
by an administrator, a complaint or a hard bounce does.

No code inserts such a message. The functions `awcms_record_profile_erasure_notice`
(`sql/1190`), `awcms_record_account_erasure_notice_before` and
`awcms_record_account_erasure_notice_after` (`sql/1192`), called by `data_lifecycle`, do,
and a trigger refuses the four categories from anybody else, also as a change of a queued message. The adapter
`application/erasure-notice-mail-adapter.ts` only answers whether an address may be used,
with its keyed hash. The messages do not name the person. An administrator cannot cancel
one (`409 ERASURE_NOTICE_NOT_CANCELLABLE`), because the wait before the erasure would run for
somebody who was not told. Once the person is erased, `awcms_clear_erasure_notice_mail` or
`awcms_clear_account_erasure_notice_mail` cancels a notice before that still waits (and any notice that still waits after 7 days),
but none that a dispatcher holds under a live lease. When a message has its final state,
the same function overwrites address and variables with `[erased]`; the keyed hash stays
until the queue is purged.

## Observability & ops

- **Queue diagnostics** — `GET /api/v1/email/messages?status=...`
  (`email.message.read`), keyset-paginated, `to_address_masked` only.
- **Cancel** — `POST /api/v1/email/messages/{id}/cancel`
  (`email.message.cancel`); only `queued`/`retry_wait` are cancellable
  (mitigation for accidental bulk send).
- **Suppression list** — `GET/POST /api/v1/email/suppressions`,
  `DELETE /api/v1/email/suppressions/{id}`
  (`email.suppression.{read,create,delete}`). The dispatcher re-checks
  suppression right before sending, so a recipient suppressed after enqueue
  is still excluded (moved straight to `suppressed`, no delivery attempt).
- **Suppression retention: none, by decision (Issue #1689, ADR-0179 answer 2).**
  `awcms_email_suppression_list` has no time limit and no age-based purge: an
  entry is a compliance record, and deleting it by age would resume mail to
  someone who unsubscribed, complained or hard-bounced. It is a reasoned
  refusal declared by this module (`exemptions.boundedByDesign`), not a
  `dataLifecycle` descriptor. Its growth is bounded by the tenant's recipient
  population (one row per address by the unique index, every writer
  `ON CONFLICT DO NOTHING`), a row leaves only when an administrator removes it
  (`email.suppression.delete`), and erasure of the actor anonymises it in place
  (`subjectData`). `tests/email-suppression-retention.test.ts` fails if an
  age-based delete or a worker `DELETE` grant appears.
- **Provider outage** — the circuit breaker opens after 5 consecutive
  failures; the dispatcher stops claiming (`email.dispatch.breaker_open`) and
  drains automatically once it closes. Because the provider call is strictly
  outside any DB transaction, an email outage never blocks unrelated writes.
- **Structured logs** — every lifecycle stage is a JSON log line carrying
  `correlationId`/`tenantId`/`moduleKey`, never a raw recipient:
  `email.message.queued`, `email.dispatch.claimed`, `email.dispatch.sent`,
  `email.dispatch.retry_scheduled`, `email.dispatch.failed`,
  `email.dispatch.suppressed`, `email.dispatch.breaker_open`,
  `email.message.cancelled`. The queued/sent/failed/suppressed/cancelled
  lines are also documented AsyncAPI channels
  (`asyncapi/awcms-domain-events.asyncapi.yaml`) — contract-only, the
  structured logger is the producer (same convention as
  `awcms.database.pool.saturated`; no live pub/sub bus in this repo).

## Configuration

| Var                                      | Required        | Default | Function                      |
| ---------------------------------------- | --------------- | ------- | ----------------------------- |
| `EMAIL_ENABLED`                          | –               | `false` | Enable the email module       |
| `EMAIL_PROVIDER`                         | when enabled    | –       | `"mailketing"` or `"log"`     |
| `EMAIL_FROM_ADDRESS`                     | when enabled    | –       | Default sender address        |
| `EMAIL_FROM_NAME`                        | –               | `AWCMS` | Default sender name           |
| `EMAIL_SEND_TIMEOUT_MS`                  | –               | `10000` | Per-attempt send timeout      |
| `EMAIL_SEND_MAX_RETRIES`                 | –               | `5`     | Retry ceiling before `failed` |
| `EMAIL_MAILKETING_ACCOUNT_ID`            | when mailketing | –       | Operator label (never sent)   |
| `EMAIL_MAILKETING_API_TOKEN`             | when mailketing | –       | Mailketing API token (secret) |
| `EMAIL_MAILKETING_API_BASE_URL`          | when mailketing | –       | Mailketing API base URL       |
| `EMAIL_MAILKETING_API_VERSION`           | –               | `v1`    | `v1` (default) or `v2`        |
| `EMAIL_MAILKETING_V2_VERIFIED`           | –               | unset   | Stage-2 acknowledgement flag  |
| `EMAIL_MAILKETING_V1_DEPRECATION_NOTICE` | –               | unset   | Opt-in v1 deprecation warning |
| `EMAIL_RECIPIENT_HASH_KEYS`              | prod + email on | unset   | Recipient-hash ring (secret)  |

**Recipient-hash ring (Issue #1663, ADR-0179).** `EMAIL_RECIPIENT_HASH_KEYS` is
the secret HMAC ring (`keyId:base64` pairs, exactly 32 random bytes each, first
key writes, all keys read) that keys the recipient hash of all four `email`
tables: the outbox, the suppression list, provider events and the test-recipient
allow-list. **Required in production when `EMAIL_ENABLED=true`**
(`config:validate` fails without it; owner decision of 2026-12-07); outside
production the same condition is a `config:validate` WARNING, not an error. No default and
no unkeyed fallback: with no usable ring the enqueue paths, the suppression write
and the provider callback refuse or queue nothing (details below).
`config:validate` also refuses a malformed ring or one that shares a key with ANY
other secret rule (the list is derived from the rules marked `secret: true`). It is
held by the request role and by the seven jobs that enqueue mail
(`crm-follow-up:dispatch`, `omnichannel-inbox:sla`,
`channel-accounts:authorization-notice`, `domain-events:dispatch-email`,
`data-lifecycle:erasure-notices:queue`,
`data-lifecycle:account-erasure-notices:queue`,
`data-lifecycle:retained-profile-anonymization:run`),
never by `email:dispatch` and never by `domain-events:dispatch` (the consumers that
enqueue mail are declared `requiresEmailRing` and run in the `-email` job, Issue
#1869) (`jobScoped` on this module's descriptor,
`jobs:env-allowlist`). Back it up with the other rings: a lost key makes a
hash-only row, a suppression above all, unmatchable. Details in the section
"Keyed recipient hash" below.
`GET /api/v1/email/progress` (snapshot, polling fallback) and `GET /api/v1/email/progress/stream` (SSE, re-authorized every tick) project `awcms_email_messages` as the topic `email.delivery.progress`, under the permission `email.progress.read` (`sql/590`, separate from `email.message.read`). A frame carries counts per status over the last seven days and, per changed message, only its id, status and time: never the recipient address (raw, masked or hashed), subject, template key or variable, sender, business scope, provider name or message id, category, correlation id or error text. Counts are capped per status at 10,000 (`countCap`; a counter equal to the cap means "at least"), each counted over a LIMITed index range of `awcms_email_messages_progress_status_idx`, so a tick costs at most seven times the cap in index entries however large the queue is (`tests/integration/email-progress-query-budget.integration.test.ts`). `sql/590` adds two indexes and two wake-hint triggers (INSERT and STATUS change only; off unless `awcms.realtime_wake = 'on'`); read its lock note before running it on a busy queue. No admin screen consumes it yet (`screensPending` on the descriptor).

**Open decision (fail-closed alternative recorded).** A message may carry a business scope (`sql/346`). There is no row filter: `email.message.read` does not confine rows by scope either, and this topic exposes strictly less than that list. A holder of `email.progress.read` therefore sees the tenant's whole queue as counts, ids and statuses. If the owner decides that a scope-confined caller must see only their own scopes' rows, `whatsapp.sender.progress` is the pattern (a row filter in the counts, changes, recent list and cursor); that would also have to apply to `GET /api/v1/email/messages`.

## Keyed recipient hash (Issue #1663, ADR-0179)

Four tables store a HASH of a recipient address, and two of them store nothing
else about it. Until #1663 that hash was `sha256(lowercase(trim(address)))`: no
key, so a dictionary of likely addresses recovers an address from a database or a
backup copy, and a hash-only row can never be migrated away later. The hash is
now `keyedHash(address, { purpose: "email.recipient", tenantId }, key)`
(`domain/email-recipient-hash.ts`, the shared helper of ADR-0137 sections 2-3):
`keyId:hex` under `EMAIL_RECIPIENT_HASH_KEYS`, bound to the tenant and to one
purpose shared by every `email` table so they stay joinable.

**State (slice 2b, this change).** All four columns are keyed:
`awcms_email_messages.to_address_hash`, `awcms_email_suppression_list.recipient_hash`,
`awcms_email_provider_events.recipient_hash` and
`awcms_email_test_recipients.recipient_hash`. They join each other by equality, so
they moved together. `tests/email-recipient-hash-coverage.test.ts` forbids every
email file from naming an unkeyed spelling (its pending list is empty and can only
shrink). `sql/840` widens the CHECK on the provider-event column, which used to
pin the unkeyed shape.

- **Write keyed, read all forms.** Every writer writes under the FIRST ring key. A
  lookup matches one candidate per ring key (always the ring's size, so timing does
  not say which key wrote a row) PLUS the pre-#1663 unkeyed value, which stays in
  the candidate list while any such row can exist (the ADR sets no date for the
  suppression list). The suppression filter at enqueue, the message binding of the
  webhook and the soft-bounce count all use that list.
- **Upgrade on touch, no backfill.** A hash-only row holds nothing to hash from, so
  there is no bulk job. Whenever the application sees the raw address and finds the
  address under another form, it rewrites the row under the active key: the
  suppression list by `UPDATE` (same id, reason and source) on a manual re-add and
  on a provider event, the test-recipient allow-list by DELETE and INSERT (the
  request role holds no UPDATE there, `sql/490`), now for ANY non-active form, not
  only the unkeyed one (audit F-5 of #1775), so an old key can be retired as soon as
  its rows are touched. A provider event is immutable (`sql/379`) and ages out under
  the module retention instead. Queued messages are never rewritten: they are
  transient.
- **Cancel-on-suppress (ADR-0179 section 4.4).** `email:dispatch` holds no ring and
  re-checks a queued message by comparing the hash it carries with the hash a
  suppression carries. That equality proves "same address" only while an address has
  one form, so the transaction that adds or upgrades a suppression also marks
  `suppressed` every still-queued message of the address under ANY form that the
  suppression blocks, by the dispatcher's own purpose rule
  (`suppressionBlocksPurpose`: an `unsubscribed` entry or a provider report leaves
  queued `security` mail alone; a manual, bounced or complained operator entry stops
  it). Every enqueue checks every form too, and the dispatcher's equality stays as
  the backstop. One window remains and is recorded: a suppression written by an OLD
  release during a rolling deploy carries the unkeyed form and is not seen by the
  new dispatcher's equality; drain the queue (or deploy in one step) when rotating. The
  order is in [`email-recipient-hash-rotation-runbook.md`](../../../docs/awcms/email-recipient-hash-rotation-runbook.md).
- **Fail closed, and what it looks like.** No usable ring: the suppression write is
  `503 KEY_RING_UNAVAILABLE`; `POST /email/announcements` and its preview are the
  same 503; the provider callback is a 503 (the provider retries); the review of an
  event is a 503 when it has to derive the address. The auth, workflow and
  newsletter paths never reveal it: they log `email.recipient_ring.unavailable` and
  queue nothing (as for a tenant with no active template). A test send is refused
  with the uniform `RECIPIENT_NOT_ALLOWED`, **including the caller's own login**
  (the queue row needs the keyed hash; it used to be exempt because nothing was
  hashed for it). ADR-0179 section 4.5 let `security` mail keep storing the unkeyed
  value without a ring; the owner WITHDREW that exception (decision of 2026-12-07,
  section 4.5 narrowed): `security` mail is fail-closed like every other purpose and
  no new unkeyed hash is ever written. `config:validate` fails in production and
  WARNS elsewhere when `EMAIL_ENABLED=true` has no ring.
- **Confirming an event whose address is gone.** The review derives the address from
  the message the event is bound to (accepted only if one of its forms equals the
  event's stored hash) or, failing that, from the event's own hash when it is keyed
  under the ACTIVE key (the first of the ring; audit M-1 of #1828). An older key's
  hash is one of several forms of the address: after a rotation (`k2,k1`) a
  suppression written under `k1` alone would leave mail queued under `k2` to be sent
  to a suppressed address. An event recorded before this slice with the unkeyed hash,
  or under an older key, whose message was purged has neither: confirming it would
  write a NEW unkeyed (or partial) hash, so it is `409 ADDRESS_UNAVAILABLE` and the
  operator adds the address by hand (`POST /email/suppressions`), which keys it under
  the active key and cancels every queued form.
- **Who holds the ring.** The ring is read in ONE file
  (`domain/email-recipient-ring-env.ts`) that only a composition root imports; the
  hashing code resolves it from a source the root installed
  (`domain/email-recipient-ring-source.ts`, the shape of ADR-0164's extension-point
  source). The roots are `src/middleware.ts` and the jobs that enqueue mail. This is
  deliberate: `hr_workforce`'s lazy import of the workflow adapter puts the enqueue
  code in the import closure of every script that loads the module registry, so a
  file that merely NAMED the variable would have made seventy-odd jobs look like
  holders (and handed them the ring). `email:dispatch` installs no source and
  imports `application/suppression-index.ts`, which imports nothing from the ring
  (since Issue #2062 it imports one key-free module, `domain/hash-list-param.ts`,
  for the shape a hash list takes in a query; that file imports nothing at all,
  and the ring test checks it).
  A job that enqueues without installing one fails closed with a log line, never
  with an unkeyed hash; `tests/email-recipient-ring-source.test.ts` holds both
  directions to the code, and also that `src/middleware.ts` CALLS the install (the
  test preload installs a random ring, so a forgotten call would otherwise stay
  green). The three enqueuing jobs run a PREFLIGHT before anything else
  (`emailRecipientRingPreflightRefusal`, audit M-2 of #1828): with
  `EMAIL_ENABLED=true` and no usable ring they log one line
  (`email.recipient_ring.preflight_failed`, no secret) and exit non-zero, because the
  workflow port answers "queued: 0" and their callers would read it as "handled" and
  consume work that was only waiting for the ring
  (`tests/email-recipient-ring-preflight.test.ts`).
- **A test send to a suppressed address** answers `202` with the REAL status of the
  row, `suppressed`, not `queued` (audit L-3 of #1828): the guard records the message
  as suppressed and nothing will be sent.
- **Rotation.** Prepend `k2` to the ring and deploy: new rows use `k2`, lookups match
  all. A row without a raw value cannot be re-keyed, so a key id is retired only when
  `security:readiness` ("Email recipient hashes are all under a key id in the ring")
  shows no row on it, in the database or any retained backup (ADR-0137 section 2).
  That check FAILS when a row is on a key id the ring lacks (a suppression that
  silently stops suppressing), when an id was reused for different material (a
  material probe over the outbox, the one table that still has the address), when
  keyed rows exist with no ring, and in production with email on and no ring; it
  PASSES with the legacy and non-active counts in its evidence. The test-recipient
  allow-list and provider events are transient and leave by use or by retention;
  the suppression list has no cut-off (owner decision 2).
- **Idempotency (audit F-4 of #1775).** The request hash of `POST
/email/test-recipients` and of the test send carries the NORMALISED address, not a
  recipient hash: what is stored is an HMAC under `IDEMPOTENCY_HMAC_SECRET`, and a
  keyed hash there changed with every rotation, so a replay of an old key answered 409.

### Open decisions of this slice

- **Security mail without a ring: DECIDED (owner, 2026-12-07).** ADR-0179 section
  4.5 let `security` mail keep sending, storing the unkeyed value, when the ring is
  unusable. The owner withdrew the exception: `security` mail stays fail-closed
  (queued nowhere, logged, never revealed) and `config:validate` warns outside
  production, fails in production. The cost, that a password reset or an invitation
  is not queued on a deployment whose ring is missing, is accepted.
- **Dated cut-off for the transient tables: DONE (owner, 2026-12-09, Issue #1829,
  `sql/735`).** Provider events already left under the module retention; the
  test-recipient allow-list now leaves 180 days after `created_at` through
  `email:queue:purge` (`awcms_worker`, SELECT and DELETE only; also in its `--dry-run`),
  with a 30-day DATABASE floor: a RESTRICTIVE `FOR DELETE TO awcms_worker` policy and a
  worker-keyed BEFORE DELETE trigger (`pg_has_role(current_user, 'awcms_worker', 'USAGE')`, so members of the role are held too, superusers excluded) refuse any younger row, and a BEFORE INSERT
  trigger clamps a future `created_at` to the database clock, so neither role can move
  the clock the floor rests on (the worker holds no INSERT or UPDATE; the request role
  holds no UPDATE). The request role still removes a row of any age through
  `DELETE /email/test-recipients/{id}`. An administrator re-adds an address that is
  still wanted after the 180 days. The policy and both trigger bodies are pinned
  exactly by `security:readiness`, whose own check ("Email test-recipient allowlist
  retention") also probes the real worker role in a rolled-back transaction (INSERT, UPDATE and TRUNCATE refused, a member of the role held to the floor). Its worker/setup grant matrix also refuses TRUNCATE, TRIGGER and REFERENCES as excess, and `email:queue:purge` logs `email.queue_purge.not_worker_role` when it runs as another role.
  `awcms_email_test_recipients` is therefore no longer a bounded-by-design exception
  of the lifecycle coverage gate: it has a `dataLifecycle` descriptor
  (`email.test_recipients`, a legal hold applies).
- **Provider-event dedupe across a rotation (audit L-2 of #1828, fixed in #1829).**
  The dedupe KEY of a click or unsubscribe carries the active hash, so a rotation
  inside one UTC day used to let one duplicate in. The intake now looks for the same
  (account, type, day) under EVERY form of the recipient hash before inserting and
  counts a hit as `duplicate`, so no second row and no extra pending quota.
- **Queued mail under an older form (M-1 residual, #1829).** Confirming an event keyed
  under the ACTIVE key whose message is purged now scans the tenant's queued mail
  (at most `EVENT_QUEUE_SCAN_LIMIT` = 5000 rows; more is `409 ADDRESS_UNAVAILABLE`)
  and adds every form carried by a queued address whose active form is the event's,
  so the cancel guard reaches `k1` and legacy rows.
- **Audit of the guard (#1829).** `suppression_created`,
  `email_provider_event.confirmed` and `.auto_confirmed` carry
  `cancelledMessages`; an add that finds the address already listed but still
  cancelled queued mail records `suppression_queue_cancelled`. The count never
  appears in a response body.
- **One writer, repo-wide (L-4, #1829).** `tests/email-recipient-table-writers.test.ts`
  lists the only files in `src/` and `scripts/` that may `INSERT` the outbox, the
  provider-event ledger, or `INSERT/UPDATE` the suppression list; a listed file that
  stops writing fails too.
- **Foreign-secret lists of the other rings (F-3, #1829).** `crm_leads`,
  `website_engagement` and the identifier-protection rings now derive "must not share
  key material with" from every `secret: true` rule, like the email ring.
- **Accepted residual (L-1): ACCEPTED by the owner (2026-12-09, Issue #1829).** The
  idempotency request hash holds the normalised address under
  `IDEMPOTENCY_HMAC_SECRET`, which every job carries; it gives binary membership only,
  and only for the retention of the idempotency row. Recorded in ADR-0179 and in the
  runbook section 5. No code change.
- **Secrets the foreign-secret list did not see (#1829).** `PUSH_VAPID_PRIVATE_KEY`,
  `PUSH_FCM_CREDENTIALS_BASE64`, `WHATSAPP_FONNTE_TOKEN` and
  `WHATSAPP_META_ACCESS_TOKEN` are now `secret: true`, so every ring is checked against
  them. The comparison also reads a foreign secret as HEX and as raw UTF-8 bytes
  (`foreignKeyMaterialOf`), not only as base64: a hex secret holding a ring's bytes, or
  a token reused as a ring key, is now refused.

## Retention and a processing restriction (Issue #2463, ADR-0203)

`email:queue:purge` keeps the finished messages and the delivery attempts of a person whose
processing is restricted, or asked to be, until the request has ended. A row names an
address and no person, so the purge matches `to_address`, trimmed and in lower case, against
the login identifiers and the email identifiers of those profiles. Mail to an address the
person no longer has is not found. Mail to a shared address is kept longer. Provider events
and test-send recipients are still purged by age. The dry run applies the same condition.

## Disabled / offline-LAN behavior

`EMAIL_ENABLED=false` must never stop the app or any business path.
`dispatchEmailQueue` returns early without claiming any row — not "try and
fail", it simply does not try. Queued messages are processed on a later run
once the module is enabled.

## Ported subset / intentional drops vs awcms-mini

- The password-reset flow (`/api/v1/auth/password/*`) lives in
  `identity_access` in mini and is **not** part of this email-module port —
  the outbox contract is available for it to enqueue against when that flow
  is ported.
- `GET /api/v1/reports/email-health` and the `security:readiness`
  provider-config gate are **dropped** here — the `reporting` module and the
  `security:readiness` script do not exist in this repo yet. The equivalent
  data is available via `GET /api/v1/email/messages?status=...`.
- Integration tests against a live PostgreSQL are not part of this repo's
  test suite; the ported tests are the pure-domain unit tests.

## Related skills

`awcms-integration` (outbox/retry/circuit-breaker), `awcms-sensitive-data`
(normalize/hash/mask), `awcms-idempotency`, `awcms-abac-guard`,
`awcms-audit-log`.

## Email Bun runtime / planned UI status

Existing `bun run email:dispatch` is a Bun queue worker calling HTTP provider outside DB transaction. Future campaigns, multi-account Mailketing and realtime progress must keep Bun; WebSocket/SSE would only display authorized status, not send email. [Runtime standard](../../../docs/awcms/bun-delivery-realtime-runtime.md).
