🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](README.id.md)

# comments

Tenant-scoped, **moderation-first** commenting over **published, public**
resources. Admitted by
[ADR-0041](../../../docs/adr/0041-comments-module-admission.md), ported from
awcms-micro Issue #271 as a Wave-1 row of
[`docs/awcms/absorb-awcms-micro-roadmap.md`](../../../docs/awcms/absorb-awcms-micro-roadmap.md).

## The one thing to understand first

This is an **unauthenticated public WRITE surface**. That single fact drives
almost every design decision here, and it is why the security notes below are
not boilerplate. If you change anything in this module, the question to keep
asking is: _what stops an anonymous stranger from using this to store markup,
enumerate unpublished content, or flood the queue?_

## Direction of the arrow

`comments` depends on **Core only** (`tenant_admin`, `identity_access`). It
never imports a content module.

Content modules DECLARE which of their resources may be commented on, via
`ModuleDescriptor.commentableResources` — pure data: reviewed table and column
names plus a declarative `publicationFilter`. `comments` discovers them through
`listModules()`, so a new commentable content type is one declaration in that
module's own `module.ts` and zero changes here.

It is a descriptor list rather than a capability `provides` because many content
modules are expected to want comments, and a second provider would trip
`capability_provider_conflict`.

`src/lib/comments/commentable-resources.ts` is the composition root — the one
place allowed to call `listModules()`. Everything under `domain/` and
`application/` takes descriptors as a parameter, which is also what lets the
engine be driven from a fixture registry in tests.

## Security spine

1. **Publication boundary.** A comment is only ever accepted against, or shown
   on, a resource that satisfies its owning module's `publicationFilter`. A
   draft, private, soft-deleted, or scheduled-but-not-yet-live resource neither
   receives nor exposes comments. The comment surface is **never** an
   authorization source for the resource underneath it.
2. **No stored XSS, by construction.** Bodies are stored as **raw plain text**,
   never HTML. At render time every character is escaped first, and only then
   are bare http(s) URLs autolinked, with the URL escaped in both `href` and
   visible text plus `rel="nofollow ugc noopener noreferrer"`. There is no
   sanitizer allow-list to get wrong and no path by which a stored comment
   reaches a browser as markup.
3. **No oracle.** Public submit responses are uniform: an unresolved resource, a
   disabled module, an anti-abuse block, and an accepted-but-pending comment all
   return `{"status":"received"}`. Author-bound operations return **404, not
   403**, so they cannot confirm another author's comment exists.
4. **Server-side anti-abuse.** Honeypot, HMAC-signed submit-timing floor,
   length and link bounds, per-tenant blocked terms, duplicate fingerprint, and
   per-IP rate limits. All fail closed: with a timing floor configured, a
   missing measurement counts as too fast, so stripping the token is not a
   bypass.
5. **Minimized PII.** Only the MASKED form of an author email is stored, never
   the address and, since ADR-0179 slice 3 (Issue #1663), no hash of it either:
   nothing ever read `author_email_hash`, so new rows leave it `NULL` (the
   column is still to be dropped by a later contract step (Issue #1663); the retention sweep and the
   subject erasure still null a legacy value). The duplicate fingerprint no
   longer embeds the typed address: it keys on the account, or the hashed IP of
   an anonymous commenter. IP and user-agent are tenant-salted hashes.
   Subscription addresses are AES-256-GCM encrypted under their own key; with no
   key configured, no subscription is recorded. The
   de-duplication key of a reply subscription is an HMAC-SHA256 under the
   `COMMENTS_EMAIL_HASH_KEYS` ring (`keyId:hex`, purpose
   `comments.subscriber_email`, tenant-bound; the first key writes, every key
   matches); with no usable ring NO subscription is recorded and nothing is ever
   stored under an unkeyed hash. A subscription written before the change
   (`sha256:...`) is still matched and is rewritten under the active key when the
   same address subscribes again (upgrade on touch). `sql/2100` removed every
   row stored before confirmation existed, and `comments:retention` deletes an
   unconfirmed subscription after seven days, so no bulk re-hash job exists.
6. **Tenant isolation.** All seven tables carry `ENABLE` **and** `FORCE` RLS.
   `ENABLE` alone is inert while the app connects as table owner.
   Beyond RLS, the database itself refuses a row that names another tenant's
   thread or comment: every reference between the comments tables (`thread_id`,
   `parent_id`, `comment_id`) has a composite twin
   `(tenant_id, col) -> parent (tenant_id, id)` (Issue #1640 phase 2,
   `sql/780`-`sql/782`), added `NOT VALID` and then validated. The
   single-column keys stay for one release and are dropped by a follow-up.

## Reply subscriptions: confirm and unsubscribe (Issue #2592)

A visitor asks with `subscribeToReplies`, and only when the tenant's
`notifyOnReply` setting is on. **No sender of reply notifications exists yet.**
What exists is the consent:

- **Confirmation mail.** It goes through the mail queue of the `email` module
  with the tenant's template `comments.reply_confirmation` (variables
  `confirmUrl`, `unsubscribeUrl`, `siteName`). A default is part of
  `bun run email:templates:seed-defaults`; while the tenant has no active
  template, nothing is sent and nothing is stored.
- **Links.** `/comment-subscription?action=..&tenant=..#token=..` under the
  origin of the declared `APP_URL`, never a request header. The token is in the
  fragment, so no server or proxy log holds it. Opening the link changes
  nothing; the button posts to
  `/api/v1/comments/subscriptions/{confirm,unsubscribe}`.
- **Tokens.** 32 random bytes, stored only as SHA-256. The confirm token works
  once and for 24 hours. Asking again after it expired sends a new mail; the
  unsubscribe link of every earlier mail keeps working.
- **Limits** (`application/confirmation-mail-budget.ts`). Per source 5 attempts
  in an hour. Per tenant 100 mails in an hour, per deployment 500 in an hour,
  per mailbox (`+tag` ignored) 3 in 24 hours over all tenants. The last three
  are charged only when a mail is about to be queued, and given back when none
  is or when the transaction rolls back. All fail closed: when Redis is
  configured and cannot be reached, no mail goes out. The public answer is the
  same whether a mail went out or not, and is held to 500 ms steps. Each
  refusal counts in `comments_confirmation_mail_refusals_total` (labels
  `limit` and `cause`).
- **Accepted limits.** Somebody with many source addresses can use up the
  tenant or deployment ceiling and hold back real confirmations for up to an
  hour; the counter above shows it. Without Redis each instance counts for
  itself. The three mail budgets are counted while the transaction is open.
- **Queued mail.** The mail row of the `email` module holds the address and
  both links in clear text until the lifecycle purge of `email.email_messages`
  (90 days by default) removes it, also after it was sent. The subscription
  names the row of its latest confirmation mail. Ending the subscription, or
  asking again after the link expired, cancels that mail by id when it still
  waits; no key is needed, and mail of other threads or tenants stays. A mail
  that is being sent, or was sent, cannot be cancelled: the audit event of the
  end says `not_waiting`.
- **Rules for a sender.** Mail only a row with `confirmed = true` and
  `ended_at IS NULL`. An end removes the address, and is recorded in
  `awcms_executed_erasures` so `erasures:replay` repeats it after a restore
  (ADR-0210). The ended row stays until the lifecycle purge of the table (365
  days) and blocks a new confirmation mail for the same thread or comment.
- **Open for the sender.** Only the hash of the unsubscribe token is stored, so
  a sender cannot rebuild the link of the confirmation mail. How a notification
  carries its own unsubscribe link has to be decided with the sender.

## Layout

| Path                                         | What lives there                                                                                                                          |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `domain/comment-sanitization.ts`             | The escape-then-autolink renderer. The security spine.                                                                                    |
| `domain/comment-policy.ts`                   | Accept/reject plus initial status, from policy mode and author kind.                                                                      |
| `domain/comment-status.ts`                   | The moderation state machine and its legal transitions.                                                                                   |
| `domain/comment-thread.ts`                   | Bounded-depth tree builder, hard cap 4.                                                                                                   |
| `domain/comment-settings.ts`                 | Shape, defaults, validation. Bounds mirror the sql/066 CHECKs.                                                                            |
| `domain/anti-abuse.ts`                       | Honeypot, timing floor, blocked terms, duplicate fingerprint.                                                                             |
| `domain/timing-token.ts`                     | HMAC-signed render-time token.                                                                                                            |
| `domain/subscriber-crypto.ts`                | AES-256-GCM for notification recipients.                                                                                                  |
| `domain/subscription-link.ts`                | Link, token and address rules of the confirmation mail.                                                                                   |
| `application/reply-subscription*.ts`         | Request, confirm, end and replay of a reply subscription.                                                                                 |
| `application/confirmation-mail-budget.ts`    | Limits on confirmation mails, fail closed.                                                                                                |
| `domain/commentable-resource-registry.ts`    | Aggregate + validate the contributed descriptors.                                                                                         |
| `application/commentable-resource-engine.ts` | Parameterized publication query; URL resolution.                                                                                          |
| `application/comment-service.ts`             | Submit, list, edit, report, delete-request.                                                                                               |
| `application/comment-moderation.ts`          | Queue and the moderator transitions.                                                                                                      |
| `application/comment-retention.ts`           | Anonymization sweep, unconfirmed-subscription purge and abuse-report retention (anonymise at 90 days, delete at 395 days after resolved). |

## Operations

- `bun run comments:resources:check` — registry gate, part of `bun run check`.
  Pure, no database. It runs BEFORE any SQL is built, which is the point: the
  engine interpolates descriptor-declared identifiers.
- `bun run comments:retention` — scheduled sweep. Anonymizes author identity on
  aged comments **in place** (never deletes: the append-only moderation history
  must keep pointing at a row), appends an `anonymize` moderation event, and
  deletes unconfirmed reply subscriptions. Skips any tenant under an active
  legal hold on `comments.comments`. Also ages abuse reports, see below.
  The comments of a registered author whose processing is restricted (a `requested` or
  `applied` request, ADR-0203, Issue #2463) keep their author fields; anonymous comments,
  subscriptions and reports name no account and are not held, and neither is a comment already
  marked `[erased]` by the person's own erasure.

## Retention of abuse reports (enforced, Issue #1933)

`awcms_comments_reports` follows the **telemetry** class (owner decisions of
2026-12-09 and 2026-12-10, Issues #1690 and #1933, epic #1397). The two stages
count from different days:

- **90 days after the report was created**, in **any status** (an `open` report
  included), the reporter address hash is replaced by `anonymized:<uuid>` and the
  free text `detail` is emptied (`NULL`). The reason, status and reported
  comment stay as moderation evidence;
- **395 days (13 months) after the report was resolved** (`status` `reviewed` or
  `dismissed`) the row is deleted. A report that is still `open` is **never
  deleted**, whatever its age.

`bun run comments:retention` runs both passes (delete first, so a report old
enough to go is not rewritten), per tenant, in bounded batches, skipping a tenant
under an active legal hold on `comments.reports` (or tenant-wide). The windows
are the owner's numbers, not settings (`domain/report-retention-windows.ts`).

- **The clocks.** Anonymisation counts from `created_at`, which the worker
  cannot write. Deletion counts from `resolved_at` (`sql/985`): the database
  stamps it when `status` becomes `reviewed` or `dismissed` and ignores a value a
  statement supplies, so no writer can back-date it; re-opening clears it, and a
  CHECK keeps the stamp present if and only if the report is resolved. Reports
  already resolved before the migration start their deletion clock at the
  migration (their real decision time was never recorded), so they are deleted
  later than the rule, never earlier.
- **First run after deploy.** The first `comments:retention` run after the
  migration anonymises every report created more than 90 days ago, whatever its
  status. After that, the same address can report the same comment and reason
  again: duplicate suppression by address holds only inside the 90 days.
- **A failing report pass** for one tenant is logged, makes the run exit with a
  non-zero code, and stops neither the comment passes nor the other tenants.
- **The replacement is not `NULL` or a constant.** `reporter_ip_hash` is `NOT
NULL` and part of the unique dedup index, so each anonymised row gets its own
  `anonymized:<uuid>` (one-way, and it can never be mistaken for a real
  `sha256:` hash). An anonymised row no longer represents a reporter, so it
  never suppresses a new report; a report still inside the window keeps blocking
  duplicates from the same address.
- **The database binds the role that runs it.** `awcms_worker` reads five
  columns, writes only `reporter_ip_hash` and `detail` (and only in one
  statement that anonymises a whole report created 90 days ago, with the exact
  `anonymized:<uuid>` shape), and may delete only a report resolved for 395 days
  (a RESTRICTIVE policy on the positive list `reviewed`, `dismissed`). `security:readiness` pins the policy and both triggers
  exactly and probes them on back-dated rows. The legal hold itself is checked by
  the application, not the database.
- **The descriptor** `comments.reports` is `delegated` to this job, and the table
  left the legacy ledger (`TABLES_PREDATING_THE_RULE`) in the same change.

`reporter_email_hash` is always `NULL` (no writer passes a value any more: the
parameter was removed by ADR-0179 slice 3) and the column is still to be dropped by a later contract step (Issue #1663).

## Retention of abuse reports (decided, not yet enforced)

`awcms_comments_reports` follows the **telemetry** class (owner decision of
2026-12-09, Issue #1690, epic #1397): `reporter_ip_hash` is anonymised after 90
days and the row is deleted 13 months after the report is resolved. Open
reports are never aged out. **None of this runs today**: no code deletes or
anonymises a report row, `awcms_worker` holds no grant on the table, and the
table has no resolution timestamp to count from. The table therefore stays on
the legacy ledger (`TABLES_PREDATING_THE_RULE`) with no `dataLifecycle`
descriptor until Issue #1933 builds the path. `reporter_email_hash` is always
`NULL` (no writer passes a value any more: the parameter was removed by ADR-0179
slice 3) and the column is still to be dropped by a later contract step (Issue #1663).

## Configuration

All three secrets are optional and all degrade safely, which is why
`security:readiness` reports them as warnings rather than critical findings —
see `.env.example` for the full text.

- `COMMENTS_SUBSCRIBER_ENCRYPTION_KEY` — 32 bytes base64. Unset means no reply
  subscription is recorded; no plaintext address is ever written.
- `COMMENTS_EMAIL_HASH_KEYS` — a ring of `keyId:base64` pairs, exactly 32 random
  bytes each (`openssl rand -base64 32`; `k1:<base64>`), separate from every
  other key. Unset means no reply subscription is recorded (fail closed); the
  rest of the module is unaffected. A key id is retired only when no
  `subscriber_email_hash` row (and no retained backup) still carries it.
- `COMMENTS_TIMING_SECRET` — unset means a per-process random key, so tokens do
  not survive a restart and the visitor is asked to resubmit.
- `COMMENTS_RETENTION_DAYS` — default 365.

## Follow-up, deliberately not in this port

- **Reply-notification dispatcher.** The events are published
  (`awcms.comments.reply.created`, `awcms.comments.comment.approved`); the
  email consumer that resolves the encrypted recipient and sends is not written
  yet. Comments work fully without it. It has to follow the rules above.
- **Public comment form component.** The API is complete; this base has no
  `src/components/ui/` library yet (an open Wave-0 roadmap row), and a
  theme supplies its own form.
- **Turnstile on the comment form.** `turnstileEnabled` exists in settings and
  is honoured by the schema, but the verification call is not yet wired into the
  submit path. It must run OUTSIDE the database transaction when it is
  (ADR-0006).
