🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0133-generic-delivery-capability-whatsapp-promotion.id.md)

# ADR-0133 — WhatsApp delivery is promoted to a generic upstream capability (`whatsapp_delivery`); Telegram and orchestration are deferred

- **Status:** Accepted
- **Date:** 2026-10-08
- **Decision maker:** ahliweb
- **Extends:** [ADR-0006](0006-offline-first-sync-outbox.md) (no network call inside a DB transaction), [ADR-0011](0011-capability-ports-for-cross-module-collaboration.md) (consumers depend on a neutral port), [ADR-0074](0074-push-delivery-is-a-second-outbox.md) (the lease-outbox precedent and the "credentials per deployment" rule), [ADR-0094](0094-a-data-subject-is-answered-per-tenant.md) (every table answers the data-subject question)
- **Related:** Issue #917 (this ADR); downstream `ahliweb/awcms-one#280` (epic) item A4, [awcms-one ADR-0040](https://github.com/ahliweb/awcms-one/blob/main/docs/adr/0040-aw-business-platform-capability-ownership-and-boundaries.md) (placement: generic delivery goes upstream first), awcms-one ADR-0017 (the commerce-owned WhatsApp port) and ADR-0034 (document delivery rides that outbox); siblings admitted in parallel: booking (ADR-0131), hr_payroll (ADR-0132), consumer registration (ADR-0134)

**Docs-only.** No module code, migration, OpenAPI path or AsyncAPI channel is added by this ADR. Implementation is a separate issue, gated on the checklist in §9.

## Context

Three upstream modules are about to need to send a WhatsApp message: booking (reminders, confirmations), workforce/hr_payroll (shift and payroll _notices_) and, already today in the downstream template, `commerce` (customer OTP, order-paid, campaigns, receipt/invoice delivery). Upstream has two delivery capabilities:

- `email` — outbox + lease dispatcher + `EmailProvider` port + Mailketing adapter + categories/templates + suppression list.
- `push_delivery` — a **second** outbox (ADR-0074) with FCM v1 and Web Push/VAPID adapters.

WhatsApp exists only downstream: `awcms-one`'s `commerce` module owns a `WhatsappProvider` port (`send`, `healthCheck`), Fonnte / Meta Cloud / `log` adapters, the tables `awcms_commerce_whatsapp_messages` and `awcms_commerce_whatsapp_delivery_attempts` (migrations `sql/9xx`), the jobs `commerce:whatsapp:dispatch` and `commerce:whatsapp:purge`, and a template registry (`commerce.customer_otp`, `commerce.order_paid`, `commerce.campaign`, `commerce.document`). Its credentials are per deployment and read from the environment; it is wrapped in `withTimeout` and `getProviderCircuitBreaker`; the provider is called outside any transaction. That is a sound implementation, in the wrong place for a capability that more than one domain needs: upstream booking and hr_payroll cannot depend on a module that exists only in a derived template, and a derived template that grows its own copy per domain is the thing epic #280 is designed to avoid.

The constraint in the issue is **no second outbox**. Read literally that cannot be satisfied (ADR-0074 already made push a second one, with reasons that still hold), so §3 states precisely what the constraint means and what is reused.

## Decision

### 1. Option (a): a generic upstream module `whatsapp_delivery`, beside `email` and `push_delivery`

Compared on the axes the issue names:

| Axis                   | **(a) Promote to a generic upstream capability; commerce keeps a compatibility adapter until it migrates (chosen)**                                                                                                                             | (b) Stable upstream port only; the commerce implementation remains the adapter during migration                                                                                                                                                                               |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Security               | One implementation of the credential path, circuit breaker, masking, consent check and no-I/O-in-transaction rule to audit, in the repo that has the security gates (`bun run check`, RLS `FORCE`, ABAC default-deny, data-lifecycle registry). | The rules would be enforced by a **port contract** upstream and by **code upstream cannot see or test** downstream. A port with no upstream implementation is a promise the CI cannot check; the rules drift in the adapter first.                                            |
| Performance            | Booking and hr enqueue with an in-process call and a single INSERT in their own transaction; no cross-repo hop. Same claim/lease dispatcher shape already measured for email and push.                                                          | Identical at runtime, but upstream modules and their tests need a fake adapter, so the real hot path is never exercised upstream.                                                                                                                                             |
| Maintainability        | One owner for providers (Fonnte/Meta), templates, retry policy. Upstream is the system of record; downstream consumes by subtree sync, the path inventory, tax and procurement already took (ADR-0126/0127/0128).                               | The dependency points the wrong way: upstream calls an adapter that lives in a template that depends on upstream. Every fix is made downstream and back-ported, which ADR-0034 (family direct-use) and ADR-0055 (development confined to awcms/awcms-astro) exist to prevent. |
| Scalability            | Per-tenant tables, `(tenant_id, status, next_attempt_at)` claim index, same shape as `awcms_email_messages`. More domains add rows, not queues or workers.                                                                                      | Same shape, but a deployment without `commerce` (booking-only, hr-only) has **no WhatsApp at all**, so every such deployment must carry commerce to send a reminder.                                                                                                          |
| Compatibility          | Commerce keeps working throughout: its public functions (`enqueueWhatsappMessage`, the dispatch/purge jobs, the admin screens and API) stay until the end condition in §6; they become a thin adapter over the port.                            | Zero change for commerce — but also zero progress on the problem.                                                                                                                                                                                                             |
| Operational complexity | One new job pair (`whatsapp:dispatch`, `whatsapp:purge`) and, for a time, the old commerce pair draining. Bounded by the end condition. Ops already know the lease/retry shape.                                                                 | No new job, but permanently two places where WhatsApp can be stuck, retried twice or misconfigured.                                                                                                                                                                           |
| Long-term              | Telegram, if ever admitted, is a sibling adapter or module on the same pattern; commerce shrinks. The migration has a defined end.                                                                                                              | Commerce becomes a de-facto platform service that other modules must depend on, inverting the DAG epic #280 draws (ADR-0040: "no domain depends on a channel, commerce above generic infrastructure"). The "temporary" adapter has no natural end and becomes permanent.      |

**Decision: (a).** The port in (b) is not discarded: it is the contract in §8, and it is what makes (a) migratable, because commerce's compatibility adapter implements the same shape in the opposite direction (commerce calls the port). Choosing (a) means the port has a real upstream implementation, not that there is no port.

### 2. What is promoted, and what is not

Promoted into `src/modules/whatsapp-delivery/` (key `whatsapp_delivery`, `type: "system"`, feature-flagged **off** by default, `WHATSAPP_ENABLED=true` to enable, exactly as `PUSH_ENABLED`/email):

- the provider port (`send`, `healthCheck`) and result shape (`ok` / `retryable` / `skipped`), with Fonnte, Meta Cloud and `log` adapters;
- the per-tenant queue and the per-attempt ledger, the claim/send/finalise dispatcher, retry/backoff, the purge job;
- a template registry keyed by `templateKey`, with a versioned variable allow-list;
- a suppression/consent record and the purpose check (§4);
- an admin observability surface (queue diagnostics, cancel, suppression CRUD), following `email`'s precedent — required by ADR-0021 before the module may be `active`.

**Not promoted**: the commerce templates (`commerce.customer_otp`, `commerce.order_paid`, `commerce.campaign`, `commerce.document`) and the commerce domain logic that decides _when_ to send them. They are owned by their domain and registered into the upstream registry as module-prefixed keys. Upstream ships no business wording except a neutral `system.notice` template.

### 3. "No second outbox", stated precisely

`push_delivery` **is** a second outbox (ADR-0074), and ADR-0074's reason applies to WhatsApp unchanged: `awcms_domain_events` runs claim, handler and finalise in one transaction by design, and a WhatsApp provider is an HTTP call, which ADR-0006 forbids inside a transaction. WhatsApp therefore cannot be a domain-event consumer, and it does **not** join `awcms_domain_events`.

It also does not join `awcms_email_messages`. That table's row is shaped for e-mail (recipients, attachments, category, suppression by address); stretching it to carry a channel discriminator would make both dispatchers claim from a mixed table and make e-mail retry policy a WhatsApp concern. ADR-0074 rejected the same generalisation for the same reason.

So the honest answer is: **WhatsApp gets a channel queue table, and that is a third outbox table in the repo.** What the constraint is _for_ is the rule below, which this ADR makes binding:

> **One queue per channel per deployment, never one per domain.** Booking, hr_payroll, commerce and every future consumer enqueue into `whatsapp_delivery`'s single queue through its port. No consumer module adds its own WhatsApp (or e-mail, or push) table, dispatcher, or provider call. The thing being refused is a **second WhatsApp queue** — in particular the one that would exist if commerce's table and the new upstream table both stayed live — and a fourth, fifth, sixth queue from each new domain.

A channel table is not a new outbox _mechanism_. What is reused, and by reference not by copy where code can be shared:

- **Lease semantics**: claim with `FOR UPDATE SKIP LOCKED`, lease by reusing `next_attempt_at` (no new column), send outside the transaction, finalise per row — the shape of `email-dispatch.ts`, `object-dispatch.ts`, `purge-queue.ts` and the push dispatcher. The pure helpers (backoff calculation, lease constants, attempt accounting) are imported from the existing shared locations where they are shared today; this ADR does not require extracting a new shared abstraction first, and does not forbid doing so in the implementation PR if a fourth copy would otherwise be written.
- **Retry/backoff and the circuit breaker**: `getProviderCircuitBreaker(providerKey)` inside the adapter only, so a per-message rejection (bad number, bad template) never trips it; `retryable` / `skipped` semantics as in `EmailDeliveryResult`.
- **Retention**: every table of the module carries a descriptor in the `data_lifecycle` registry from day one (ADR-0074 §3: `TABLES_PREDATING_THE_RULE` is closed and `BOUNDED_BY_DESIGN` is empty). The purge uses the **`delegated`** form with explicit terminal statuses and `updated_at` as the cursor, never age alone — a generic age-based delete aimed at a queue deletes messages still waiting out a provider outage.
- **Credentials per deployment** (ADR-0074 §5, awcms-one ADR-0017 D1), the **three-column discipline** for addresses (`recipient` / `recipient_hash` / `recipient_masked`, the raw column named in one file only), and the **same-origin/no-token-in-events** rule: a domain event carries _who_ and _what_, never a phone number.

What is **not** reused: the `awcms_domain_events` consumer path, the e-mail table, and any per-domain queue.

### 4. Purpose classes and consent

Every message carries a `purpose` set by the **caller's template registration**, not by free input per message: a template key is registered with exactly one purpose, and a caller cannot send a `marketing` template as `transactional`.

| Purpose         | Examples                                                                                | Consent                                                                                                                                                         | Suppression / opt-out                                                                                                                                                             |
| --------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transactional` | booking confirmation/reminder, receipt, order status, shift notice (no PII, no amounts) | No marketing consent. The recipient defaults to the source record's own subject; any other recipient is a separate permission (awcms-one ADR-0034 D5).          | Honours the channel **suppression list** (hard failures, "stop" replies, number reassigned). Marketing opt-out does not hide a transactional message; a hard bounce does stop it. |
| `security`      | OTP, login/step-up code, account-change alert                                           | None, and a marketing opt-out never blocks it. Reaching it is the point.                                                                                        | Honours hard-failure suppression only. Never batched, never in a campaign.                                                                                                        |
| `marketing`     | campaign, promotion, re-engagement                                                      | **Explicit, per recipient, per channel, recorded opt-in** with source and time. Checked at enqueue **and again at dispatch**, so a withdrawal lands in minutes. | Opt-out is immediate and wins over everything queued. Sending to a number with no recorded consent is refused (`CONSENT_REQUIRED`), not silently skipped.                         |

**Consent is independent of segment membership.** Being in a customer segment, a loyalty tier, a CRM list or a campaign audience never implies consent; segments narrow _who is eligible to be asked_, the consent record decides _who may be sent to_. The marketing check joins the consent table, not the segment. A segment definition changing can therefore never turn a non-consenting person into a recipient.

Security-class specifics (they carry secrets and are time-bound):

- `expiresAt` is mandatory. A message past it is **expired, not retried late** — an OTP that arrives after its validity is worse than none.
- Any variable that is a secret (the OTP code) is **cleared from the queue row on reaching a terminal state** and is never written to attempts, audit, logs or events. Providers that need the value at send time (Meta's OTP template parameter) receive it in memory from the claimed row.
- Per-recipient and per-tenant rate limits apply at enqueue; they are a security control as well as a cost control.
- No cross-channel fallback is performed by this module (§7).

**Payroll and personal data.** An hr_payroll message is `transactional` and is a **notice only**: it says that something is available, with at most a same-origin link to an authenticated page. It never carries salary, deductions, bank details, tax identifiers, national IDs, or health data in the body or variables. This is enforced by the template's variable allow-list (a variable not on the list is dropped by the renderer, as in `email`), not by caller discipline.

### 5. Provider rules (binding on the implementation)

1. **Credentials from the environment only**, one set per deployment, never per tenant (a tenant-supplied token lets one tenant's admin make the deployment speak as someone else — ADR-0074 §5). Never stored plaintext in the database, never in logs, audit rows, events or error messages. Multi-line or JSON-shaped values arrive base64, because `scripts/validate-env.ts` parses `.env` line by line. The provider is selected by env (`WHATSAPP_PROVIDER=fonnte|meta|log`), with `log` the default so a missing provider degrades to "recorded, not sent", never to a crash.
2. **No network I/O inside a DB transaction** (ADR-0006). Enqueue is one INSERT in the _caller's_ transaction (so a rolled-back booking never sends a reminder); the dispatcher claims in a short transaction, commits, calls the provider, then finalises per row in a new one.
3. **Bounded provider calls**: every call wrapped in `withTimeout`; `getProviderCircuitBreaker` in the adapter; an open breaker returns `skipped`, so no attempt is recorded and no retry is spent.
4. **Retry/backoff**: `retryable` for timeout/429/5xx, terminal for a 4xx rejection of the message; capped attempts with exponential backoff and jitter; a terminal `failed` is a state the caller can read, not an exception.
5. **Idempotency**: enqueue takes a caller-supplied idempotency key (unique per `(tenant_id, idempotency_key)`); a replay returns the existing message without inserting. The dispatcher claim is lease-based so a crashed worker's rows are re-claimable and a row is never sent by two workers at once. At-least-once to the provider is acknowledged; the provider message id is recorded to detect a duplicate on reconciliation.
6. **Masking**: the phone number is normalised to E.164, stored in the raw column, hashed (`recipient_hash`) for suppression lookups and duplicate detection, and masked (`recipient_masked`) everywhere else — admin lists, audit rows, logs, events and error text. No response other than the single-message reveal path (if one is ever added, as a separate audited permission with `no-store`) carries the raw number.
7. **Redaction at rest**: the rendered `body` is the sensitive part of the row; the purge job and the data-subject erasure path (ADR-0094) both address it, and the terminal-state clearing in §4 applies to secrets.
8. **Inbound callbacks** (delivery receipts, "stop" replies) are an open question (§10), not decided here; if built, they follow awcms-one ADR-0017 D2 (opaque per-tenant endpoint token, signature verified timing-safe, replay protection by unique key) and never resolve a tenant from the payload.

### 6. Migration path and the END CONDITION of the commerce compatibility adapter

Phases (each its own PR; none starts until the previous merged):

0. **This ADR** (docs only).
1. **Upstream implementation** (a later issue): `whatsapp_delivery` lands inert (flag off), with its own tables, jobs, adapters, admin surface, OpenAPI/AsyncAPI. Upstream consumers (booking, hr_payroll) may call the port.
2. **Downstream sync + adapter**: awcms-one syncs the subtree; commerce's `enqueueWhatsappMessage` becomes a thin adapter that calls the port and registers the `commerce.*` templates. A per-tenant mode (`legacy` | `upstream`) selects where **new** messages go.
3. **Cutover per tenant**: flip to `upstream`. **No dual write and no row copying**: in-flight rows in the old table are drained by the old dispatcher to a terminal state; only new messages enter the new queue. Two live queues for one tenant at once is exactly the "second WhatsApp queue" this ADR refuses, so a tenant is in exactly one mode at a time, and the flip happens only when that tenant has no non-terminal rows in the old queue (the flip waits for the drain).
4. **Removal.**

**End condition (all must hold; then the adapter and the legacy path are deleted, not left dormant):**

1. Every commerce caller — customer OTP, order-paid, campaigns, and document delivery (awcms-one ADR-0034) — enqueues through the upstream port, verified by a downstream test that fails if a commerce file imports its own WhatsApp table or provider.
2. Every tenant on every deployment is in `upstream` mode, and `awcms_commerce_whatsapp_messages` has **zero non-terminal rows**.
3. The old retention window has elapsed for terminal rows, or they have been purged by `commerce:whatsapp:purge`; the delivery-attempts ledger likewise.
4. `commerce:whatsapp:dispatch`, `commerce:whatsapp:purge`, the commerce-owned WhatsApp admin screens/API paths and the `legacy` mode flag are removed, with the API paths first redirected or aliased to the upstream ones for **one minor release** and announced in the changelog.
5. A final downstream migration drops the two legacy tables (a restore-class decision recorded in the downstream ADR, not a `down` migration).

**Backstop:** the adapter is removed no later than the **second minor release of the downstream template after the release that first ships the `upstream` mode (step 2)**; if the conditions above are not met by then, the decision to extend it needs a new ADR with a new date. A compatibility adapter without a dated end is the failure mode option (b) has by construction, and this ADR does not accept it for (a).

### 7. Deferred: Telegram (owner decision O10) and notification orchestration (O11)

**Telegram is deferred, not decided.** It depends on downstream owner decision O10 (whether to build it at all, and for which message classes). This ADR neither admits nor rejects it. Recorded constraints _if_ it is ever built, so a future ADR starts from them: off by default (flag, no provider = no module); explicit chat authorization (a chat is bound to a profile or tenant by a deliberate, audited, revocable act — a bot cannot message a chat that merely contains it); and **never a fallback for payroll or personal data** — hr_payroll notices, anything carrying PII, and `security`-class messages must not reach Telegram because WhatsApp failed. Such an ADR would also have to answer the credential and group-chat leakage questions it creates; none is answered here.

**Notification orchestration is NOT admitted**, pending a written value case (O11): per-user channel preferences, cross-channel fallback ("WhatsApp failed, send e-mail"), and a unified cross-channel status are not part of this capability. Consequences that this ADR makes explicit so they are not smuggled in: the port in §8 is **WhatsApp-specific** (`WhatsappDeliveryPort`), not a `MessageDeliveryPort(channel, …)` multi-channel facade — a facade with a channel parameter is the first step of orchestration; callers that want e-mail call the e-mail port; and no module in this repo may implement automatic fallback between channels. `workflow_approval`'s existing notification port is unaffected.

**Update (2026-10-10): owner answers recorded, this ADR unchanged.** The awcms-one owner answered O10 and O11. **O10:** Telegram is admitted as an optional, off-by-default adapter. **O11:** notification orchestration is wanted, subject to a written value case and an upstream ADR. Taken faithfully, this changes who decides, not what this repository has accepted: Telegram is still **not admitted here** until its own ADR/issue exists, and that ADR starts from the constraints recorded above (off by default, explicit chat authorization, never a fallback for payroll or personal data). Orchestration is still **not admitted** until the value case and its ADR exist; the WhatsApp-specific port (§8) and the rule that no module implements automatic fallback between channels stand until such an ADR amends them.

**Update (2026-10-12): O11 resolved by ADR-0139.** The written value case for notification orchestration now exists and concludes **not admitted, for now**: no facade, no fallback engine, no second outbox. The rules above stand unchanged; ADR-0139 §3 lists the conditions under which the question reopens and §4 the smallest design that would then be acceptable.

**Update (2026-10-12): O10 resolved by ADR-0140.** Telegram is now admitted, as an optional, off-by-default adapter for **operational and staff alerts only** (`staff_ops`): never payroll, never personal data, never customer-facing, never OTP or `security`-class messages, never a fallback for another channel. The constraints recorded above become binding decisions there (explicit chat binding by an audited, revocable one-time-code handshake with confirmation in the authenticated session; private chats only; one Telegram queue per deployment; chat id encrypted with the ADR-0137 helper and looked up by keyed hash; webhook with a verified secret and no inbound command beyond the handshake and `/stop`). The rest of this section, in particular the WhatsApp-specific port (§8) and the no-fallback rule, stands unchanged. Implementation is issue #965.

### 8. The delivery port contract (what booking and hr call)

Shape only; names are **provisional** and are fixed by the implementation ADR/PR (no code now). A capability port per ADR-0011, in `src/modules/_shared/ports/`, with the module's application layer as the adapter:

```ts
type WhatsappPurpose = "transactional" | "security" | "marketing";

type WhatsappRecipient =
  | { kind: "profile"; profileId: string } // resolved inside the module from profile_identity
  | { kind: "address"; phone: string }; // direct, e.g. a guest; E.164-normalised on entry

type EnqueueWhatsappInput = {
  tenantId: string;
  templateKey: string; // module-prefixed, e.g. "booking.reminder"; registered with ONE purpose
  variables: Record<string, string>; // filtered by the template's allow-list
  recipient: WhatsappRecipient;
  idempotencyKey: string; // required
  correlationId?: string; // the caller's record id, for reading status back
  notBefore?: Date; // scheduled send (reminders)
  expiresAt?: Date; // mandatory when the template's purpose is "security"
};

type EnqueueWhatsappResult =
  | { status: "queued"; messageId: string }
  | { status: "duplicate"; messageId: string } // idempotent replay
  | { status: "suppressed"; reason: "hard_failure" | "opt_out" }
  | {
      status: "refused";
      reason:
        "CONSENT_REQUIRED" | "TEMPLATE_UNKNOWN" | "DISABLED" | "RATE_LIMITED";
    };

interface WhatsappDeliveryPort {
  /** One INSERT inside the CALLER's transaction. No network I/O. */
  enqueue(
    tx: TenantTx,
    input: EnqueueWhatsappInput
  ): Promise<EnqueueWhatsappResult>;
  /** Reads the outbox row back by correlation id; never copied into the caller's tables. */
  getStatusByCorrelation(
    tx: TenantTx,
    tenantId: string,
    correlationId: string
  ): Promise<WhatsappStatus[]>;
  /** Cancels a still-queued message (booking cancelled before the reminder). No-op once sent. */
  cancelByCorrelation(
    tx: TenantTx,
    tenantId: string,
    correlationId: string
  ): Promise<number>;
}
```

Notes: the port has **no `send`**; sending is the dispatcher's job, outside any transaction. A caller never learns the provider's answer synchronously. The caller reads status back from the outbox row (the pattern awcms-one ADR-0034 D1 uses: the request record references the outbox row by `correlation_id`; status is never duplicated into the caller's table, so it cannot drift). The `refused` and `suppressed` outcomes are returned, not thrown, so a booking is never rolled back because a reminder could not be queued.

Provisional events (AsyncAPI, by the implementation PR; payloads carry ids and masked recipient only, never a phone number, body or variable): `whatsapp.message.queued`, `whatsapp.message.sent`, `whatsapp.message.failed`, `whatsapp.message.expired`, `whatsapp.consent.granted`, `whatsapp.consent.withdrawn`, `whatsapp.dispatch.failed` (job-level), following the `email.message.*` / `push.dispatch.*` naming.

Provisional permissions: `whatsapp_delivery.messages.read|cancel`, `whatsapp_delivery.suppressions.read|create|delete`, `whatsapp_delivery.consents.read|create|withdraw`, `whatsapp_delivery.templates.read`; each registered by a migration seed in the same change as the endpoint (the seed-gap trap in `AGENTS.md`).

### 9. What must exist before implementation starts

- The downstream owner has accepted awcms-one ADR-0040 (Wave A item A1) — the gate stated in #917.
- An implementation issue that names the module key, `sql/NNN` range, the permission seeds and the `AccessAction` additions (if any), and the OpenAPI/AsyncAPI files.
- Confirmation of where consent is stored (§10, Q1) — the one design question that changes the schema.
- A security review (the module sends messages containing OTPs and handles phone numbers), per the sensitive-module rule in `AGENTS.md`.
- The consumer registration mechanism being settled in ADR-0134, so booking/hr/commerce register templates the same way.
- A plan for the admin screen and its `navigation` entry in the same change (ADR-0021 criterion 1; `AGENTS.md` navigation rule).
- Tests planned up front: template allow-list drops unlisted variables; marketing without consent is refused; consent checked again at dispatch; secrets cleared at terminal; no network I/O within a transaction (a harness that fails if a provider is called while a transaction is open); a purge never deletes non-terminal rows.

### 10. Open questions

1. **Where does consent live?** A `whatsapp_delivery`-owned `consents` table keyed by `(tenant_id, recipient_hash)`, or a channel-neutral contact-preference record owned by `profile_identity` (which every future channel could reuse, but which is one step toward the orchestration refused in §7)? Leaning: module-owned now, extracted only if a second channel is admitted.
2. **Inbound webhooks** (delivery receipts, "stop"/"berhenti" replies): in the first implementation or a follow-up? Without them, opt-out by reply and delivery confirmation do not exist; with them, the module gains a public unauthenticated surface (per awcms-one ADR-0017 D2 shape).
3. **Sender identity**: one WhatsApp number per deployment (what BjekMart-style deployments do today) or per tenant? Credentials stay per deployment (§5); the open point is whether a tenant may select _which_ of several deployment-level senders it uses.
4. **Meta template approval**: Meta requires pre-approved templates for business-initiated messages outside the 24-hour window; the registry needs a field for the approved template name/language, and a rule for what happens on mismatch (fail terminally, never fall back to free text for `transactional`/`marketing`).
5. **Shared dispatcher code**: extract a common lease/claim helper now, or let the fourth copy stand and extract in a follow-up? This ADR permits either; a reviewer should insist if the implementation PR would otherwise copy more than the claim query.
6. **Booking reminders at scale**: a reminder scheduled days ahead is a queue row waiting; confirm the dispatcher claim index and the purge's "waiting" exclusion hold for long `notBefore` horizons, or decide that reminders are enqueued shortly before the send time by a booking job instead.
7. **Reveal of the raw number** to an admin (to call a customer): required or not? Default is no.
8. **O10 and O11** were answered by the owner on 2026-10-10 (Telegram admitted as an optional, off-by-default adapter; orchestration wanted, subject to a value case); see the update note in §7. Neither is admitted in this repository until it has its own ADR/issue.

## Consequences

- Booking, hr_payroll and commerce share one WhatsApp queue, one set of provider rules and one consent check. A fix to the provider path lands once, upstream.
- The repo gains a **third channel table** (email, push, WhatsApp). The cost is real and is accepted: one more dispatcher job pair, one more admin surface and one more retention registration, bounded by the rule in §3 that no domain adds a fourth.
- Commerce carries a **dated** compatibility adapter. If the end condition is not met on time, the plan is wrong and needs a new ADR, not a quiet extension.
- No schema, API or event changes land with this ADR; `bun run check` is unaffected beyond documentation gates.
- Telegram and orchestration stay unbuilt and un-admitted; their owner decisions (O10, O11) are tracked downstream. Neither a stub module nor a multi-channel facade is introduced "for later".

## Alternatives rejected

- **(b) Port upstream, implementation stays in commerce.** Rejected in §1: wrong dependency direction, untestable upstream, no natural end for the adapter, and a booking-only or hr-only deployment would have no WhatsApp.
- **WhatsApp as a `domain_events` consumer.** Rejected: handlers run inside the dispatch transaction; a provider call there violates ADR-0006 (ADR-0074).
- **Add a channel discriminator to `awcms_email_messages`.** Rejected: mixed-shape table, two dispatchers contending, e-mail retry policy leaking into WhatsApp (ADR-0074's reasoning).
- **A generic `MessageDeliveryPort(channel, …)` facade now.** Rejected: that is notification orchestration admitted by the back door (§7, O11).
- **Per-domain WhatsApp queues** (booking's own, hr's own). Rejected: this is the exact outcome the issue exists to prevent; §3 makes it a binding rule.
- **Tenant-supplied provider credentials.** Rejected for the reason in ADR-0074 §5.
- **Consent inferred from segment membership or campaign audience.** Rejected: §4.

## Addendum 2026-12-26: a template may choose at-most-once, and no text is cut (Issue #2324)

This addendum amends sections 5.4 and 5.5. Owner decision, standard dialog, 26 December 2026: "Setujui arah di issue (Disarankan)" (amendments that follow the issue's scope and acceptance criteria are approved).

1. **Section 5.5 "at-least-once to the provider is acknowledged" becomes the default, not the only choice.** A template may declare `deliveryPolicy: "at_most_once"`; the row keeps the choice made at enqueue. Reason: a repeated reminder is a nuisance, a repeated reply in a conversation is a mistake a person sees. Templates that say nothing are unchanged, one-time codes included.
2. **Section 5.4 "`retryable` for timeout/429/5xx" holds for `at_least_once` only.** For `at_most_once` a repeat needs proof that the provider does not have the message (`not_sent` or `confirmed_failed` of `src/lib/integration/provider-outcome.ts`). A time-out, a lost connection, a 5xx and an answer nobody classified end `failed` with `outcome_unknown`.
3. **The dispatcher commits `send_started_at` before the call** (`sql/1002`). A crash after it ends `outcome_unknown`; a crash before it is a normal retry. No new status value: StarSender already ends such sends as `failed` with this code (Issue #1142).
4. **A signed Meta status can settle such a row by the row's own id**, handed back as `biz_opaque_callback_data`. The id is no secret, so it counts only for the same sender, tenant and recipient and for a row whose send had begun; it never replaces a known provider message id, and it is audited. This is the first queue write a webhook makes. Not proven by Meta's documentation: a send request that shows the field, and whether a `failed` status returns it. It is sent for `at_most_once` messages only, so nothing else depends on it.
5. **A text over its limit is refused (`TEXT_TOO_LONG`), never cut.** `multilineVariables` lets a variable keep its line breaks and use the whole 4,096 characters.
6. **Meta and Fonnte calls no longer follow redirects**, as StarSender's already did not: the access token stays with the host it was meant for, and a failure on a second host would prove nothing about the first.

Rejected: a new status `uncertain` (every reader of the queue would have to learn it, for a state that already has a code); at-most-once for every template (a lost reminder or code is worse than a second one); settling an `at_least_once` row that waits for its retry (it would change how codes are repeated, which the issue excludes).

## Addendum 2026-12-26: a recipient can be erased, and the ban on writing to them stays (Issue #2341)

This addendum extends section 4 and the port of section 8 (now 1.5.0). Owner decisions, standard dialog, 26 December 2026: "Setujui arah di issue (Disarankan)", "Simpan hash berkunci saja (Disarankan)", "Hanya milik orang itu (Disarankan)", "Putuskan dari nomornya (Disarankan)", "Penahanan menang (Disarankan)".

1. **Two ways in, one rule.** `eraseRecipient` of the port erases one NUMBER, for a consumer that forgets a lead or a guest. An approved data-subject request erases one PERSON: the messages of their profile, and those to their numbers that name no profile.
2. **What goes:** number, hash, masked form, content, provider text and the provider's message id (Meta's contains the number). A waiting message is cancelled (`recipient_erased`). One that is being sent ends `failed` with `outcome_unknown`, because the person may still get it; an `at_most_once` message whose call had not begun is cancelled. The dispatcher writes nothing about the person to the database afterwards; its log line of that one call still shows the masked number.
3. **A ban stays.** A suppression and a withdrawn consent keep their keyed hash and lose the masked form. Without the hash the next message would be sent to somebody who asked to stop. The hash cannot be turned back into the number without the deployment's key.
4. **A granted consent does not stay linked.** Its row remains for the counts, with a random value in place of the hash, so marketing is refused until there is a new consent. The proof of consent for messages sent earlier is lost with it.
5. **A number two people share.** In a person's request, messages to another profile are not touched, and the consent, suppression and reply window of a shared number stay as they are. The port has no person to compare with: it erases everything about the number.
6. **A legal hold wins.** A hold on the messages, the attempts or the reply windows, or on everything, refuses the erasure before it writes. Such a hold also protects a person who has only a consent or a suppression left. The refused approval leaves an audit row. The request stays pending and can be approved after the release. A statutory deadline can pass during a hold.
7. **`clearContentAtEnd`**: a template can ask that body and variables are emptied when a message ends, as a secret always was (`sql/1003`).

What it does not reach: copies at Meta or another provider; backups and the database's write-ahead log; application logs, earlier events and earlier audit rows, which hold the masked number; `idempotency_key` and `correlation_id`, which the caller chooses and must keep free of personal data; a reply window kept under a WhatsApp user id instead of a number. A message queued by a transaction that is still open during the erasure is not seen; erasing again reaches it. There is no endpoint and no screen for a number without an account: a consumer calls the port. The retention anonymisation of an old account overwrites its phone number without this erasure; afterwards that person's consent, suppression and profile-less messages can be found from the account only while a message of their profile still holds the number. A kept keyed hash is still personal data for whoever holds the key.

A key of the recipient ring must stay in the ring for as long as a ban made under it must hold. After an erasure nobody can compute the hash again under a newer key.

Rejected: deleting the suppression with the person (the next campaign would reach them); keeping the hash of a granted consent (a hash that only allows messages has no purpose once the person is erased); erasing despite a hold and reporting it later (it cannot be undone).

## Addendum 2026-12-26: a reply can carry one file (Issue #2342)

This addendum extends sections 4 and 5 and the port of section 8 (now 1.6.0). Owner decision, standard dialog, 26 December 2026: "Setujui arah di issue (Disarankan)".

1. **The queue stores no file.** It stores where the owning module keeps it (a declared source and an opaque reference), and what it must be (type, size, SHA-256). The module declares the source in its descriptor (`whatsappAttachmentSources`, module contract 4.28.0, the model of [ADR-0164](0164-descriptor-declared-email-categories-whatsapp-templates-and-a-data-driven-worker-category-allow-list.md)). A source is handed no database pool, only a runner for short transactions of the one tenant. That is an agreement, not a sandbox: a source is code in the job that holds the key ring of every tenant's sender credentials, so a module that declares one needs a security review.
2. **Only where a person is already in conversation:** a tenant-owned Meta number, the 24-hour window, a `transactional` and `at_most_once` template. Number and window are checked when it is queued and again before it is sent; the table itself refuses another purpose, a repeatable policy and the deployment sender (`sql/1004`).
3. **An upload is not a message.** It may be repeated whatever its outcome; the one message after it follows section 5.5 as amended for Issue #2324.
4. **Allowed is asked twice**, before the file is read and after it is uploaded, because somebody can ask to stop in between. Ownership of the row is proven once more by the statement that marks the start of the send.
5. **Files come after the texts of all tenants**, one at a time, with a time limit per run. A file takes seconds, a text milliseconds, and the text may be a one-time code. The next run waits for this one, so no file is started after 30 seconds; one slow file can still delay the next texts by up to about two minutes. A job of its own for files would avoid that, and is left until files are used enough to need it.
6. **Reference, hash and file name do not outlive the message.** A trigger empties them in every terminal status and for every role, so no path can forget it. An error text of Meta is not kept for such a message.
7. **Off by default** (`WHATSAPP_ATTACHMENTS_ENABLED`), read at enqueue: a dispatcher of an older version would send the text without the file.

What it does not do: scan for malware (`scannedClean: true` is the caller's word); send a template with a file in its header; take files from Fonnte, StarSender or the deployment sender. The limit of 16 MB for a PDF is ours, because the dispatcher holds the file in memory; Meta allows 100 MB. Meta keeps an uploaded file for up to 30 days; one whose message was not sent is deleted there on a best-effort basis. A source that needs storage credentials in the jobs needs its own security decision.

Rejected: a link for Meta to download (it would make a private file reachable without a login); storing the file in the queue (a second copy of a customer's document, in every backup); storing Meta's media id for the next attempt (it is worth nothing after the message, and one more thing to erase).

## Addendum 2026-12-27: a one-time code through Meta is a template with a button, never free text (Issue #2254)

This addendum extends sections 4 and 5 and answers question 4 of section 10 for `security`. Owner decision, standard dialog, 27 December 2026: "Setujui arah di issue (Disarankan)" for the amendments of Issues #2254, #2347 and #2359.

1. **The code goes into the request twice**, in the body and in the button that copies it, as Meta's page for copy-code templates asks (read on 27 December 2026). Meta writes the rest of the text, so no other variable is sent. This holds for tenant-owned numbers and for the deployment's own Meta number.
2. **The code is the template's only secret variable.** With several, nothing says which one it is: the message is treated as one without a template identity, and `extension-points:check` reports the template. It is no error at start-up, because the same template may work through a provider that sends its text.
3. **A `security` message is never free text through Meta**, also not inside an open 24-hour window. Until now a template without an identity was sent as a chat message there. A missing identity must stop a code, not change what it looks like.
4. **A code over 15 characters is refused, never cut**: `TEXT_TOO_LONG` at enqueue for a tenant-owned number, `authentication_code_invalid` without a call for the deployment's number.
5. **Meta's error 131009 bans nobody any more.** It says that a parameter of our request is invalid. Read as "this number cannot receive WhatsApp", it wrote a lasting ban that `security` messages obey too, so one badly formed code would have locked a person out. The message still fails for good. 131026 and 131021 keep their meaning.

Not proven: a request against a real Meta account. The form comes from Meta's documentation.

Rejected: a field in the template that names the code (the secret variable already does); refusing such a template at start-up (it would stop deployments on another provider).

## Addendum 2026-12-27: the name of a template at Meta is set per WABA (Issue #2254)

This addendum extends sections 4 and 5. Owner decisions, standard dialogs, 27 December 2026: the direction as in the addendum before this one, and for where a person sets the name: "API saja dulu (Disarankan)".

1. **An operator may give a template another name and language on one WABA** (`awcms_whatsapp_meta_template_identities`, `sql/1060`). A module declares one name for every tenant, but Meta approves per WABA and each business chooses its own. Without a row the declared name counts.
2. **A name approves nothing.** It needs its own approval row on the same WABA in the category of the message, checked at enqueue and again before the send. If it has none the message is refused. The declared name is not tried instead, or a message would go out with a text the operator replaced.
3. **One function answers for enqueue, dispatcher and preflight**, and the dispatcher sends the name whose approval it has just read. The queue row keeps no copy, so a corrected name helps messages that wait.
4. **Same guard as an approval:** `whatsapp_delivery.meta_templates.configure`, the `operator` assignment on the WABA account, `Idempotency-Key`, audit at `warning`. `awcms_worker` may only read.
5. **Not for every template.** One with a file or multi-line text, or a code template without exactly one secret variable, gets no name. The deployment's own Meta number keeps the declared name: it has one WABA for every tenant and no account to attach a name to.

Limits: one language per template and WABA. There is no screen, as for approvals.

Rejected: a name per tenant (two WABAs of one tenant may differ); a copy on the queue row; falling back to the declared name when the set one is not approved.

## Addendum 2026-12-27: a message may go to a business-scoped user id (Issue #2347)

This addendum extends sections 5 and 8. Owner decision, standard dialog, 27 December 2026: "Setujui arah di issue (Disarankan)" for the amendments of Issues #2254, #2347 and #2359.

People who adopted a username can write to a business without their number. Meta then names them by a business-scoped user id. Their reply window was already kept (Issue #2323), but nothing could answer them.

1. **The id stands where the number stands**, in `awcms_whatsapp_messages.recipient`; `recipient_kind` says which of the two it is (`sql/1065`). Erasure, purge, export and masking already cover that column. `awcms_worker` cannot change the kind.
2. **One function picks the hash from the kind.** Ban, reply window, rate limit and thread then work as for a number. A user id is never hashed as a number.
3. **Only through a tenant-owned Meta number, and only a `transactional` template.** Meta takes no one-time code for an id, and no marketing opt-in can be recorded under one. Anything else is refused at enqueue (`RECIPIENT_NOT_SUPPORTED`), by the table, and by every other adapter. No other sender is tried. A parent id is refused as well: it stands for the person in several business portfolios.
4. **The request carries `recipient` and no `to`.** With both, Meta would send to the number. Meta's error `131062` (this message cannot go to a user id) ends the message and bans nobody.
5. **A status is compared by the kind of the row.** Meta may name the person by id, by number or by both. For a message to an id only the id counts; the number beside it is not compared and not stored. Without this rule a message whose answer was lost could never be settled.
6. **A ban and an erasure take one number or one id.** They do not reach from one to the other, because no link between them is kept (ADR-0150, N7 and I7). A module that knows both calls for both, and one that sends to an id must erase by it.
7. **Off by default** (`WHATSAPP_USER_ID_RECIPIENTS_ENABLED`), read at enqueue: a dispatcher of an older version would take the id for a number. Switch it on after `sql/1065` has run and the web app and the jobs run this version. Switching it off is the way back: new messages are refused, waiting ones are still sent, ban and erasure keep working.

Limits: when a person changes their number, Meta gives them a new id, and an old ban does not follow (N8). A data-subject request does not find messages to an id; the module that knows the person erases them.

Not proven: a request against a real Meta account. The form comes from Meta's documentation (read on 27 December 2026).

Rejected: a second raw column (every rule for `recipient` would be needed twice); looking up the number of an id; copying a ban when Meta reports a changed id.

## Addendum 2026-12-27: a module can fetch a file somebody sent (Issue #2359)

This addendum extends sections 5 and 8. Owner decisions, standard dialog, 27 December 2026: "16 MB (Disarankan)", "PDF, gambar, audio, video (Disarankan)", "Job sendiri, login yang ada (Disarankan)" and, for the amendments, "Setujui arah di issue (Disarankan)".

An inbound handler gets the id of a file, not the file. Meta gives the file only to who holds the number's token, and that token is lent to senders only (ADR-0148).

1. **A module asks for each file, and none is fetched by itself.** It declares a receiver (`whatsappMediaReceivers`) and calls `requestInboundMedia`, from its own job or when a member of staff opens the message. The platform declares no receiver.
2. **This module keeps the request, never the file** (`awcms_whatsapp_media_requests`, `sql/1070`): Meta's id, the hash the webhook announced, the module's own reference, and a keyed hash of the sender. Id and hash go at every end, for every role. The row goes after eight days, one more than Meta keeps the file.
3. **A job of its own fetches it, as the dispatcher's database role.** That role can already read these tokens, so nobody gets more access than before, and a one-time code never waits for a file. The module never sees the token or the address.
4. **The token goes to two hosts only**: Meta's Graph host and its file host, compared as a whole name before the token is attached. Neither can be configured, and no redirect is followed.
5. **Nothing of the file is opened here.** It is counted, hashed and compared with the announced hash. Its first bytes must be those of a PDF, JPEG, PNG, WebP, audio or video file. The receiver gets the type found there, never a claimed one. 16 MB is the limit.
6. **Handed over once, or again under the same request id.** There is one request per receiver and reference, and a lease. If the job stops right after the hand-over, it happens again; without one transaction over both stores that cannot be excluded, so the receiver's contract says it. There are five attempts within about 15 hours; then the receiver is told. A number that needs somebody to act makes its files wait and uses up no attempt.
7. **An erasure cancels what waits and unlinks the rest**, by number or user id. A file already handed over is the module's to erase. An erasure may come while the module stores a file: each transaction in which the module records it holds the request (`FOR SHARE`), so the erasure either waits for that short transaction and finds the record, or came first and the module is refused with `WhatsappMediaWithdrawnError` and removes the bytes. The request is not held while the bytes are stored: that may take a minute, and an erasure gives up after 15 seconds by default. The module therefore calls `eraseRecipient` before it erases its own files. A legal hold on the requests stops the erasure, as one on the queue does.

Limits: documents over 16 MB and other types (Office files, stickers in motion, archives) end as `too_large` or `type_not_supported`. This module does not scan for malware; the module that stores the file must. Off by default (`WHATSAPP_MEDIA_FETCH_ENABLED`).

Not proven: a fetch from the real Meta. Its documentation (read on 27 December 2026) shows the name of the file host only in an example, and does not say how an expired id is answered. Fetch one real file before the first use.

Rejected: lending the token to a module; handing out the address (it needs the token); fetching inside `whatsapp:dispatch`, where one slow file would hold up texts; a database role of its own, which every receiving module would have to grant its tables to.
