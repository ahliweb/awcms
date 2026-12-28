🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](restore-drill.id.md)

# Backup, restore and business-continuity drill (generic half)

> **Status:** the automated, synthetic half is built (Issue #968, owner decision
> K13 of 22 Nov 2026). The **payroll half is not**: `hr_payroll`
> has its first tables (#957), but nothing writes a run yet and there is no payslip or
> payout account to check, so its checks are listed as `deferred` in every report (section 6). A rehearsal that
> includes payroll is a condition for enabling the module, not for building it. The drill
> **against a production deployment is the operator's** (section 5), not
> automated here.

Companion to [`deploy/backup/README.md`](../../deploy/backup/README.md) (the
backup and restore scripts and the encryption/manifest design, ADR-0123),
[`resilience-dr-verification.md`](resilience-dr-verification.md) and
[`production-preflight-runbook.md`](production-preflight-runbook.md).

**Its legal statements are the project's reading of the law, not legal advice:** [`legal-basis-and-retention.md`](legal-basis-and-retention.md).

## 1. What the drill proves

`bun run ops:restore-drill` takes a dump of a database holding synthetic data,
restores it into a **second, fresh cluster**, and shows that:

| Claim                                        | Check ids                                                                                                                                    |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| every table and row came back, unchanged     | `table_set`, `row_counts`, `row_checksums` (an order-independent `md5` of every row, per table)                                              |
| no sequence went backwards                   | `sequences_not_behind` (the next insert cannot reuse a key)                                                                                  |
| reservations and allocations are one instant | `booking_point_in_time`, `booking_reconciliation_clean` (booking.md section 7.1, run after the restore)                                      |
| row-level security survived                  | `rls_force_catalog`, `policies`, `rls_force_no_new_offenders`, and as `awcms_app`: `rls_isolation_as_app`, `rls_cross_tenant_write_refused`  |
| role grants survived                         | `roles`, `grants_relations`, `grants_columns`, `functions_and_grants`, `triggers`, `append_only_grant_as_app`, `runtime_role_not_privileged` |
| the schema around the data is intact         | `constraints`, `indexes`, `extensions`                                                                                                       |

Seeded domains: booking (holds, confirmations, cancellations, reschedules, slot
and stay reservations, all written through the real service as `awcms_app`, so
allocations, history, audit rows and events are the production ones) and
hr_workforce attendance (employments and clock events). Everything else is
whatever the migrations and those writers produce; every table in `public` is
compared.

**Point in time.** The drill exports a snapshot, reads the witness digests
inside it, commits more reservations and an attendance event **after** it, and
only then runs `pg_dump --snapshot`. The restore must equal the witness and must
contain none of the later writes; a copy that was not one instant would show up
as reconciliation drift. A drill that wrote nothing after the snapshot fails
(`booking_point_in_time` refuses to pass vacuously).

**As `awcms_app`, not a superuser.** A superuser bypasses RLS, so every isolation
check would pass whatever the restore did. The behaviour probes log in as the
real runtime role on the restored database: it must not be a superuser or
`BYPASSRLS`, see zero rows with no tenant context and for a foreign tenant, see
exactly the witness count per tenant, be refused a cross-tenant `INSERT`
(`42501`), and be refused an `UPDATE` on the append-only attendance log. A probe
that is wrongly accepted is rolled back, never left behind.

**Roles are cluster-scoped.** `pg_dump` carries no roles, and a restore into a
cluster without them fails at the first `GRANT`. The drill re-creates the
`awcms_*` roles from the source's attributes, per-role settings (the fail-closed
`app.current_tenant_id` default) and memberships, and sets a throwaway password
(the operator supplies a real secret, as for any deployment; sql/019 header).
That step is timed on its own so the RTO does not hide it.

## 2. Running it

Two disposable loopback clusters (different host:port; the script refuses the
same cluster, because roles would already exist and prove nothing) and a
`pg_dump`/`pg_restore` whose major version is at least the server's:

```bash
docker run -d --name drill-src --network host -e POSTGRES_USER=awcms -e POSTGRES_PASSWORD=awcms_password -e PGPORT=55968 postgres:18-alpine
docker run -d --name drill-dst --network host -e POSTGRES_USER=awcms -e POSTGRES_PASSWORD=awcms_password -e PGPORT=55969 postgres:18-alpine

export TMPDIR=/path/with/space   # the dump is written here
DRILL_SOURCE_URL=postgres://awcms:awcms_password@127.0.0.1:55968/postgres \
DRILL_TARGET_URL=postgres://awcms:awcms_password@127.0.0.1:55969/postgres \
  bun run ops:restore-drill --reservations 40 --employees 6 --days 5 --report drill.json

docker rm -f -v drill-src drill-dst
```

It creates and drops only databases named `awcms_drill_*`, refuses any
non-loopback host, prints a JSON report and exits non-zero unless every
**required** check is present and passing: removing a check from the pipeline
fails the drill (`REQUIRED_CHECK_IDS`). Passwords are passed to `pg_dump` and
`pg_restore` through the environment, never argv.

Tests: `tests/restore-drill-compare.test.ts` (each comparator fails on a
deliberately broken input, and a drill missing any required check fails) and
`tests/integration/restore-drill.integration.test.ts` (a real restore, then
twelve tampers of the restored database, each of which must turn the matching
check red and, once reverted, green again: lost FORCE, a widened or revoked
grant, `BYPASSRLS`, a widened policy, a rewound sequence, a changed cell, a
missing event, a missing allocation, a function turned `SECURITY INVOKER`, a
disabled trigger, a column grant; plus a witness that claims a leaked or absent
post-snapshot write).

## 3. RTO and RPO

**RTO (measured, LOCAL).** The drill reports `measuredRtoMs` = dump + role
provisioning + restore + verification, with each phase separately; set-up
(migrate, seed) is not part of it.

**RPO is a property of the backup policy, not something a drill measures.** It is
the interval between two usable dumps (plus any archived WAL, which this
deployment does not run): `deploy/backup/backup-postgres.sh` taken every _T_
gives an RPO of at most _T_ plus the time to copy it off-site. The drill
restores a given dump; it does not choose one. The production RPO is whatever
schedule the operator runs and records in the drill log; no figure is asserted
here. (`deploy/backup/restore-drill.sh` reports the age of the restored backup
as `restoreRpoSeconds`: an observation of one backup, not a policy.)

### Mapping to the gate-15 restore evidence

Gate 15 ([`alur-pengembangan.md`](alur-pengembangan.md) §15, evidence group C,
[ADR-0195](../adr/0195-adopt-development-flow-v2-1-security-architecture-performance-and-ai-output-quality-items-in-two-pull-requests.md)) asks for the latest restore result. What this drill supplies, and what it
does not:

| Gate-15 item                                  | Where it comes from                                                                                                                                                                                                              |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Date, who ran it, backup source, environment  | the run report of `bun run ops:restore-drill` (local), or the drill log of section 5 (a real backup)                                                                                                                             |
| **RTO, measured**                             | `measuredRtoMs` of the report, by phase                                                                                                                                                                                          |
| Integrity checks                              | the required checks of the report                                                                                                                                                                                                |
| **RPO, achieved**                             | **an operator input, not a drill output** (this section 3): the age of the restored backup against the policy interval, written in the drill log                                                                                 |
| Target RPO and RTO; maximum age of the result | RPO 24 hours (hard floor 48), **RTO (provisional) 4 hours** until a production drill measures it, result at most 14 days old ([ADR-0197](../adr/0197-propose-policy-numbers-for-gates-incidents-and-recovery-from-repo-data.md)) |

A local drill is not production evidence (section 4). The gate-15 result for a
release is the production drill of section 5, or the gate record says it was not
run. Post the result as a comment on the gate-15 issue and link it from the gate
record ([`templates/gate-record.md`](templates/gate-record.md)).

## 4. Drill log

> **LOCAL.** Loopback Docker clusters on a shared developer machine
> (PostgreSQL 18.x, `pg_dump` 18.6), default `fsync`, synthetic data, no
> encryption layer. These are **not** production figures and not a capacity
> statement; they bound what the procedure costs on a small schema-dominated
> database.

Run of 23 Nov 2026, four runs, all `ok`:

| Run     | Reservations/tenant | Employees/tenant | Days | Tables | Rows (all tables) | Dump bytes | dump ms | roles ms | restore ms | verify ms | **RTO ms** |
| ------- | ------------------- | ---------------- | ---- | ------ | ----------------- | ---------- | ------- | -------- | ---------- | --------- | ---------- |
| small 1 | 40                  | 6                | 5    | 278    | 3168              | 2,894,580  | 540     | 44       | 6884       | 736       | **8204**   |
| small 2 | 40                  | 6                | 5    | 278    | 3168              | 2,894,789  | 535     | 41       | 6229       | 690       | **7495**   |
| small 3 | 40                  | 6                | 5    | 278    | 3168              | 2,894,404  | 535     | 177      | 5747       | 755       | **7214**   |
| medium  | 300                 | 30               | 6    | 278    | 12252             | 3,536,971  | 574     | 42       | 5669       | 748       | **7033**   |

(Each run: 2 tenants; the medium run seeded 810 reservation rows and 720
attendance events; the small runs 108 and 120.)

Reading it: **the restore is dominated by the schema, not the rows.** 278
tables, 1,270 indexes, 298 policies and 162 triggers cost about 5.7 to 6.9 s
whether the database holds 3 thousand or 12 thousand rows, so four times the
rows moved RTO by nothing beyond run-to-run noise (7.0 to 8.2 s). Do not extrapolate row volume from this;
a production-sized drill (section 5) is what measures it.

All 21 required checks passed in every run, the 15 `CHECK` constraints compare
equal modulo grouping parentheses (see limitations), and the post-restore
booking reconciliation reported drift 0 for both tenants. The restored runtime
role logged in as `awcms_app` (not superuser, not `BYPASSRLS`).

**One finding, not a drill failure.** `awcms_setup_state` carries a `tenant_id`
column and has no row-level security, before and after the restore; it is the
single "tenant table without FORCE" in the schema. The check
(`rls_force_no_new_offenders`) fails only on a table that **lost** FORCE through
the restore, so the drill is green; whether that table should be protected is a
separate question for its owner, recorded here rather than silently accepted.

**Limitations of the drill, stated.**

- `CHECK` definitions are compared modulo parentheses and whitespace, because
  `pg_dump` re-emits and the restore re-parses them, flattening nested `AND`/`OR`
  groups (15 checks differed only in grouping). A changed, dropped or added
  condition still fails; a pure regrouping would not be seen.
- Sequences are compared "not behind": a sequence is not transactional, so the
  dump may legitimately read a value ahead of the snapshot.
- The drill uses plain `pg_dump`/`pg_restore`. It does not exercise `age`
  encryption, the authenticated manifest or the off-site copy of ADR-0123;
  `deploy/backup/restore-drill.sh` does, on a real backup, and is the one to run
  on a schedule.
- It does not exercise WAL archiving or point-in-time recovery (none is
  configured), a replica, or a different PostgreSQL major version.
- `security:readiness` was not run against the restored database by this drill.

## 5. Production drill: operator runbook

Run by the operator against the real deployment's backups, on a schedule the
operator owns (at least before each major release and after any change to
backup, encryption or role set-up). The drill never targets production itself.

1. **Choose a real backup** produced by `deploy/backup/backup-postgres.sh`
   (encrypted, with its manifest) and copied off-site; record the artifact name
   and its `sha256`. Restoring the local copy only proves the local copy.
2. **Scratch cluster, same PostgreSQL major as production**, isolated from it
   (no shared network, no production secrets). Create the roles first: the
   `awcms_*` roles are cluster-scoped and are not in the dump. List them from
   production (`SELECT rolname FROM pg_roles WHERE rolname LIKE 'awcms\_%'`) and
   create them with the same attributes and `ALTER ROLE ... SET` defaults
   (`docs/awcms/environments.md`); set real runtime passwords the way a new
   deployment does (`ALTER ROLE awcms_app LOGIN PASSWORD '<secret>'`).
3. **Restore:** `deploy/backup/restore-postgres.sh <artifact>` (drill mode, the
   default; it verifies the manifest and decrypts first) into the scratch
   database. Start a timer at step 2 and stop it when step 6 passes: that is the
   actual RTO of this deployment. **Passkey user handles:** every principal's
   `awcms_principals.webauthn_user_handle` (`sql/551`) is the WebAuthn `user.id`
   already stored inside each person's authenticators, and a trigger regenerates
   it on any INSERT that fires triggers. A full `pg_restore` (schema and data)
   does not fire it. A `pg_restore --data-only` into an existing schema without
   `--disable-triggers`, or an `INSERT ... SELECT` import of principals into
   another instance, rotates every handle and silently disables every
   registered passkey (the credentials stay, but no assertion maps back to its
   principal). Check afterwards that the handles equal the source's. A data-only
   restore of a dump older than `sql/1170` is refused for
   `awcms_idempotency_keys` where it holds a subject export answer with rows, on
   purpose (#2417): leave those rows out.
4. **Migrate forward:** `bun run db:migrate` against the restored database to
   prove the current release applies on the restored data
   ([`production-preflight-runbook.md`](production-preflight-runbook.md)).
5. **Compare** with what production holds at the backup's instant, where you
   can: row counts for the domain tables (`awcms_booking_reservations`,
   `awcms_booking_resource_allocations`, `awcms_hr_attendance_events`, the
   payroll tables once they exist), and `SELECT relname, relforcerowsecurity FROM
pg_class WHERE relrowsecurity` for FORCE.
6. **Verify as the runtime role, not the owner:** log in as `awcms_app`; with no
   tenant context a tenant table must return 0 rows; with a real tenant id it
   must return that tenant's count; with a foreign UUID, 0. Then run the booking
   reconciliation (`GET /api/v1/booking/reservations/reconciliation`, booking.md
   section 7.1) for each active tenant: reservations and allocations must come
   back from the same point in time, `drift` 0. After any restore also run
   `bun run security:readiness` with the production environment (not a local
   `.env`).
7. **Replay the erasures.** A backup still holds people who were erased after it was made.
   Before the restored database serves anybody, erase them again (ADR-0202):
   - stop the scheduled `export-erasures.sh` until this step is done: the restored ledger
     holds only what the backup held;
   - take the `*.erasures.jsonl.age` list named in the restore output, or the newest one
     written BEFORE the restore (after a disaster, on the other host). Verify and decrypt it
     as a dump (`manifest.sh verify`, then `age --decrypt`);
   - for every entry, erase that record again through the application (data subject
     request for `subject_tenant_user_id`, lead anonymization, lead note erase, form
     withdrawal, Telegram contact erase). A
     `whatsapp_recipient` entry holds no number, only its keyed hashes, and the request it
     came from may be gone: take the number from a restored message whose
     `recipient_hash` is listed and have it erased again by the module that asked
     for it. A consent, suppression or reply window found only by its hash has no number,
     and there is no command for it yet (#2404). Keep the old keys in
     `WHATSAPP_RECIPIENT_HASH_KEYS` until the erasure is repeated, so that rows
     restored under them are still matched (ADR-0202 explains a rotated key);
   - note the list's `generated_at`: erasures made after it are not listed, so check the
     requests received since then.
     **Not built (#2404):** a command that replays the list; until then this step is by hand.
     Enter legal holds placed after the backup first: the restore removed them.
     Opt-outs and revoked access return with the restore too: review them by hand.
8. **Record** in the drill log: date, artifact and `sha256`, backup age (the
   observed RPO of that backup) and the policy RPO, measured RTO by phase, the
   data volume, who ran it, and every discrepancy. Destroy the scratch cluster.

Payroll additions (apply once #957 lands; the checks are `deferred` in the
report until then, section 6):

- keep every key id a restorable backup still needs in **both** the encryption
  and the hash key rings (ADR-0137 sections 2 and 6): before dropping a key id,
  query the `keyId` prefix of `account_ciphertext` in the database **and in every
  retained backup**;
- drill the restore **without** the key ring (reveal and re-encryption must fail
  closed; masked reads work) and **with** it (reveal works, the AAD-bound
  ciphertext authenticates);
- run the payroll reconciliation (hr-payroll.md section 14) after attendance,
  commission and payroll are restored from the same point in time;
- show that an erased person is still erased after the replay of step 7. Question L-P8 is
  answered: encrypted backups age out, and erasures are repeated after a restore, by hand
  until #2404 has a command.

## 6. Payroll: deferred, with its hook

The payroll controls above are the part of #968 that needs payout accounts and
the key ring, i.e. #957. They are present in every report as `deferred`, never
absent and never counted as passed (`PAYROLL_DEFERRED_CHECKS` in
`scripts/lib/restore-drill.ts`):

| Deferred check                         | Contract                                                                                   |
| -------------------------------------- | ------------------------------------------------------------------------------------------ |
| `payroll_key_ring_retention`           | every key id a restorable backup needs is in both the encryption and hash rings            |
| `payroll_restore_without_key_ring`     | reveal and re-encryption fail closed, masked reads work                                    |
| `payroll_restore_with_key_ring`        | reveal works, AAD-bound ciphertext authenticates                                           |
| `payroll_reconciliation_after_restore` | the payroll reconciliation after attendance, commission and payroll restore to one instant |

**Hook for #957:** add the payroll seed to `scripts/lib/restore-drill-seed.ts`
(synthetic payout accounts under a **throwaway** key ring, never a real key),
add the check ids to `REQUIRED_CHECK_IDS` and implement them in
`scripts/lib/restore-drill-verify.ts`, and move the entries out of
`PAYROLL_DEFERRED_CHECKS`. The integration test's tamper list is where a
"key ring missing" and "wrong key id" tamper belongs. Until then the checks stay
`deferred`.

## 7. Open points

- The production drill (section 5) has not been run: it needs the operator's
  deployment and backups.
- The target RPO is 24 hours (ADR-0197), which the daily schedule delivers; the RTO (provisional) of 4 hours is unmeasured until the first production drill.
- The replay of erasures after a restore (section 5, step 7) is by hand: the list is exported, the replay command is not built (#2404).
- The owner of `awcms_setup_state` decides whether it needs row-level security.

## 8. The hold on outbound messages (Issue #2437)

`restore-postgres.sh --target` sets `awcms.outbound_hold` before it restores
(ADR-0204, `deploy/backup/README.md`). While it is active the dispatch jobs send
nothing, `booking:reminders:dispatch` queues nothing and the OMES worker poll
answers `idle`. After step 7:

1. **Until the release, keep `crm-follow-up:dispatch` stopped**: what it queues
   during the hold is sent after the release. Its notices go to staff; one
   repeated or late notice after the release is a known limit.
2. Run `erasures:replay --apply`.
3. **Before the release, run `blog:publish:scheduled` once, and
   `booking:reminders:dispatch` once.** The first publishes the articles that
   fell due before the restore without an automatic social post (it counts them
   as `socialSkippedByHold`; post by hand where wanted). Run only after the
   release, it would post them a second time. The second records the reminder
   intents, so that the release can cancel those already due.
4. `bun run outbound:release --actor=<tenant_code>:<tenant_user_id>` as the
   database owner. It cancels what was queued before the restore began, the
   booking reminders already due, and the pending deliveries of the consumers
   that would send again. Where the replay cannot be run at all,
   `--without-replay --reason=<text>` releases anyway and is audited: erased
   people may be back. Do not put personal data in the reason.
5. **OMES, before the release.** Neither the hold nor the release changes the
   OMES queue. At `/admin/omes/operations` and `/admin/omes/jobs`, compare every
   `approved` request without a job, and every `queued`, `leased` or `running`
   job, with what the managed server shows was done after the backup. Cancel a
   `queued` job that already ran. An `approved` request without a job cannot be
   withdrawn in the application and is picked up at the first poll: unless
   running it again is acceptable to whoever may approve it, keep the worker of
   that server stopped, or revoke its enrollment. Check the same way before
   retrying a `failed` job.
6. **Skipped OMES verdicts.** The release leaves the request of a skipped
   delivery `requested`. As the database owner, per tenant, in one transaction:

   ```sql
   SELECT set_config('app.current_tenant_id', '<tenant id>', true);
   SELECT id, consumer_name, event_id, created_at
   FROM awcms_domain_event_deliveries WHERE last_error_code = 'restore_hold';

   -- Only for a delivery whose verdict should be applied after all:
   UPDATE awcms_domain_event_deliveries
   SET status = 'pending', next_attempt_at = now(), last_error_code = NULL,
       last_error_message = NULL, updated_at = now()
   WHERE id = '<delivery id>' AND status = 'skipped'
     AND last_error_code = 'restore_hold';
   ```

7. **Social publishing.** A job in `needs_reconciliation` is not cancelled: its
   outcome was already unknown in the backup. Open the publication at
   `/admin/social-publishing`, look for the post on the provider account, and
   cancel the publication if it is there; retry the job (with the confirmation
   that it may have been published) only if it is not. A job the release
   cancelled may also have been published after the backup: compare the provider
   account with the cancelled jobs before anybody publishes them again.
8. **Also from restored state, not held.** A Telegram engagement bot with a
   pending webhook change (`set` or `delete`, shown on the bot) applies it after
   the release: check it first. `tenant-domain:dns:sync` writes records for the
   restored subdomains and deletes none: remove again what was removed after the
   backup. `news-media:reconcile` can remove objects uploaded after the backup:
   keep it stopped until that is checked.

Fill in one line in the drill log for every restore:

> Outbound hold: set at ______ / **not set** (`--without-outbound-hold`, reason
> ______; every dispatch job stopped by ______ until the release). Released at
> ______ by (role) ______.
