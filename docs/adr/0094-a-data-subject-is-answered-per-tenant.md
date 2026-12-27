🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](0094-a-data-subject-is-answered-per-tenant.id.md)

# ADR-0094 — A data subject is answered PER TENANT, and every table answers for itself

- **Status:** Accepted (2026-08-13).
- **Context:** Issue #542, from
  [`privacy-analysis.md`](../awcms/privacy-analysis.md) §4, which places
  per-subject export and per-subject deletion in the **gap** column, not as a
  reduction of coverage.
- **Builds on:**
  [ADR-0037](0037-data-lifecycle-module-admission.md) (per-table retention
  descriptors, declared by their owner, read by a single engine),
  [ADR-0076](0076-infrastructure-tables-may-hold-lifecycle-descriptors.md)
  (tables owned by `src/lib/` get a SECOND registry),
  [ADR-0087](0087-mfa-moves-to-the-principal.md) (a principal is GLOBAL, and
  reaching outside a tenant is a platform action), and
  [ADR-0003](0003-postgresql-rls-multi-tenant.md) (FORCE RLS).

## Why an ADR, and why not a single endpoint

A data subject spreads across identity, profiles, sessions, audit, the decision
log, comments, form drafts, media, and analytics — nine modules with different
table owners and different retention rules. Writing the table list by hand in
one module will drift **silently** with the next module that lands: exactly the
class of defect that gave birth to the `data-lifecycle:table-coverage:check`
gate (#437).

So the shape is the one already proven: **every table answers its own question,
and a gate makes "not answering" impossible.** The new question is one sentence
— _how does this table answer about a subject_ — and the only answer that is not
accepted is silence.

## Decision 1 — The subject is the TENANT USER, and the request is answered PER TENANT

Not the global `awcms_principals`.

This is the first Definition of Ready question, and this repo has already paid
for it twice: **ADR-0087 and ADR-0088 both planned a cross-tenant read that
FORCE RLS forbids**, and both were only caught at implementation time. An export
for one principal across every tenant is the same plan for the third time.

And RLS here is not merely a technical obstacle to be worked around — it
**models the right thing**. Each tenant is a separate data controller. One
controller must not hand over data held by another controller, and a human being
who is a member of three tenants genuinely has three different relationships.
Answering per tenant is not a compromise; it is the correct answer, which also
happens to be the only one that can be written.

The consequence is stated bluntly: **there is no single button that answers
"forget me everywhere"**, and nothing may pretend there is.

## Decision 2 — Deletion ANONYMISES by default, and a table that declares otherwise must justify it

An audit row referencing an actor is a foreign key, and deleting it deletes the
evidence that something happened — including the evidence that the deletion
itself happened.

The vocabulary already exists in `LifecycleDeletionMode` and is reused, not
reinvented: `hard_delete`, `anonymize`, `status_transition_then_purge`, plus one
specific to this question — `retain_under_obligation`, for rows that genuinely
must not be deleted (a statutory obligation, an active legal hold).
"Delete everything" is not what the law says, and a descriptor that pretends it
is would lie to the operator who trusts it.

The default is `anonymize` because the direction of error is asymmetric:
anonymising a row that could actually have been deleted leaves a row with nobody
in it, while deleting a row that should have been anonymised destroys an audit
trail that cannot be recovered.

## Decision 3 — Export and deletion are TWO authorities, and deletion is maker/checker

Export is disclosure: anyone who can export any subject can exfiltrate the whole
user base one request at a time. It is gated by its own permission, and every
export is **audited as a disclosure**, not as a read.

Deletion cannot be undone. It is high-risk, demands a reason, is audited
`critical`, and becomes a **maker/checker** pair through the existing SoD
registry — the very engine that just got its inbox in #545, so its checker has
somewhere to see what is waiting instead of being told through a channel outside
the system.

## What lands in this PR, and what does NOT

Issue #542 says itself that this is not one PR. What lands is the FOUNDATION —
the shape that makes the rest mechanical, and the gate that makes it impossible
for the next module to forget:

| Lands                                                             | Not yet                      |
| ----------------------------------------------------------------- | ---------------------------- |
| `SubjectDataDescriptor` in the module contract                    | the export endpoint          |
| `subject-data:coverage:check` — every `awcms_*` table must ANSWER | the deletion endpoint        |
| a shrink-only ledger for tables that predate the rule             | the admin screen             |
| the first wave of descriptors                                     | permissions + seed migration |
| a pure planner that assembles a subject's table list              | the executor                 |

The reason for the ordering is not convenience. An endpoint that landed first
would export **the tables its author happened to remember**, and stay silent
about the rest — a complete report that is not complete is a worse failure than
having no report at all, because it is signed. The gate lands first so that
completeness becomes a forced property, not a claimed one.

## Amendment — the export returns whole rows only where the row IS the person's (Issue #1845, 2026-12-08)

Decision 1 said the export reads "every table that names the person". It did
so through EVERY subject column, including the actor stamps (`created_by`,
`invited_by_tenant_user_id`, `reviewed_by_tenant_user_id`), so the export of a
staff member carried the name and address of the colleague they had invited,
the applicant whose registration they reviewed and the supplier profile they
created: third parties' data, disclosed to somebody with no claim on it.

Since module contract 4.23.0 the column `kind` (4.22.0, introduced for the
erasure) governs the export as well. A row matched through a `subject` column is
exported whole, exactly as before. A row matched ONLY through `actor` columns
is returned as metadata in `actorStampedRows`: its id, the matched stamp, its
timestamps and the descriptor's allow-listed `actorRowColumns`. An allow-list
rather than a longer `redactedColumns`, because `redactedColumns` is global to
the table and would also hide an invitee's own address from the invitee, and
because the leak was a block-list that named one column. An unclassified column
is read as `actor` (fail-closed), and `subject-data:registry:check` refuses an
exportable descriptor with an unclassified column. Recorded as a decision
rather than a default: tables that log the person's OWN conduct (their audit
events, decisions, read windows) classify their actor column `subject`, because
the record of what one did is the person's to see; tables where they only
administered somebody else's row classify it `actor`.

## Amendment: what an erasure leaves behind is REPORTED, and two residuals are recorded (Issue #1845, owner decisions of 2026-12-09)

**F-4: the machine credentials the person CREATED.** The erasure revokes the
credentials issued TO the person (their own service accounts, ADR-0092,
`status_transition_then_purge`), but not the ones they issued to somebody
else's service account: those belong to that account and may keep a production
job running, so revoking them on an erasure would stop work nobody asked to
stop. The owner chose to leave them and to SHOW them, so an administrator
revokes them by hand (`POST /api/v1/access/machine-credentials/{id}/revoke`) or
keeps them consciously:

- **In the subject-access export**, such a credential is actor-stamped
  metadata (`actorStampedRows`): its id, its NAME and its instants (created,
  expires, revoked, last used). Never the hash, the permission keys, the IP
  ranges or the service account's id. The name is free text, which the
  actor-row gate (`ACTOR_ROW_COLUMN_PERSONAL`) refuses by pattern; it is
  admitted by ONE exact exception, `identity_access.machine_credentials.name`
  (`ACTOR_ROW_COLUMN_EXCEPTIONS`, pinned as a list), because it is the label an
  administrator typed for a machine credential, a tenant asset and not a
  person's name.
- **In the erasure report** (the approval response of `POST
/subject-requests/{id}/decide`), `credentialsCreatedBySubject` lists the
  credentials the person created that are still live (not revoked, not
  expired), oldest first, capped at 100 with `credentialsCreatedBySubjectTruncated`
  saying so. The audit row carries their ids (`stillLiveCreatedIds`), never a
  name. Names and instants go only to a caller who ALSO holds
  `identity_access.machine_credentials.read` (decided in the same transaction);
  without it the items are `{id}` plus `credentialsCreatedBySubjectCount`. The
  stored idempotency record never holds a name (a replay carries ids only). A
  rejection reports an empty list.
- Running this for the first time found that the erasure of a person holding a
  LIVE machine credential aborted with SQLSTATE 23514: the
  `status_transition_then_purge` UPDATE wrote `revoked_at` without
  `revoked_by_tenant_user_id`, which the table's own CHECK refuses, so the whole
  approval rolled back. The executor now writes the approver as the revoker
  (REQUIRED, no fallback to the erased account), and the registry gate refuses
  the mode on a table without that column.

**F-5: mail.** Every message addressed to a person, the test email they queued
to their OWN address included, is a row of `awcms_email_messages` (`to_address`
is the address as written, which the provider needs). It leaves with the email
queue's own retention (a terminal row, 90 days after it settles,
`email:queue:purge`), and with nothing else. In particular it does NOT leave
with the test-recipient allow-list of Issue #1829 (180 days, `sql/735`): that
table holds the THIRD-PARTY addresses an administrator allowed a test to go to,
as keyed hashes plus a masked form, and a person's own login address is never on
it. **The mail a person sent to themselves or RECEIVED is a recorded
residual:** the message is keyed by an address hash, not by the account, so the
erasure does not reach it until the queue retention removes it, and the export
does not return it. The erasure anonymises the account's own login address, not
the queue.

## Amendment — the replay of an export reads again (Issue #2417, 2026-12-27)

The export used to be kept whole in `awcms_idempotency_keys` for the retention
of that store (30 days by default, 7 to 90), with the payroll tables as the only
exception (Issue #1018). An erasure does not reach that store, so a copy outlived
the erasure of the person it describes.

The stored record is now a receipt without content for every table: record ids,
the table's metadata and the id of the disclosure record. A replay with the same
key reads the rows again. It therefore answers with their **current** values: an
erased or changed value is not repeated and a deleted row is absent. A table
whose rows carry no `id` is not read again: the replay names it under `withheld`,
and a new request reads it.

A replay is recorded as a disclosure too: the same action and the same request
id, marked `replay: true`, with its row count and the withheld tables. There is
still one request record. Of two concurrent first requests with one key, one is
answered; the other gets a 409, and its retry is a replay.

`sql/1170` deletes the export answers stored before this change (owner decision
of 27 December 2026) and adds a CHECK that refuses rows in the stored record of
this scope. An old request repeated afterwards is a new export. An instance that
still runs the previous release has its export refused until it is replaced.

Rejected: deleting the stored copies inside the erasure transaction. It needs the
erasure to find every record that mentions the person, and a route that forgets
it would leave a copy again.

## Rejected

- **One endpoint that knows everything.** A hand-written table list that drifts
  silently with the next module — the same defect that gave birth to `#437`.
- **Subject = `awcms_principals`, answered across tenants.** FORCE RLS forbids
  it, TWO ADRs have already slipped on exactly that, and it is also
  substantively wrong: one controller handing over another controller's data.
- **`hard_delete` as the default.** Deleting an audit row deletes the evidence
  that the deletion happened.
- **One permission for both export and deletion.** Disclosure and destruction
  are two different things, and neither implies the other.
- **Waiting until everything is ready.** A gate with no endpoint still closes
  the most expensive gap — the next module landing with a personal-data table
  and nobody knowing.
