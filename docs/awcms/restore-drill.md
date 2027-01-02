🇬🇧 English (source) · 🇮🇩 [Bahasa Indonesia](restore-drill.id.md)

# Backup, restore and business-continuity drill (generic half)

> **Status:** the automated, synthetic half is built (Issue #968, owner decision
> K13 of 22 Nov 2026). The **payroll half is not**: `hr_payroll`
> has its first tables (#957), but nothing writes a run yet, there is no payslip, and the checks
> of the payout accounts (#959) are not written, so its checks are listed as `deferred` in every report (section 6). A rehearsal that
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
fails the drill (`REQUIRED_CHECK_IDS`). One of them, `erasure_replay`, runs a data subject
erasure recorded after the dump against the restore, as `awcms_app` and as a dry run. Passwords are passed to `pg_dump` and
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
   ([`production-preflight-runbook.md`](production-preflight-runbook.md)). When
   `sql/1372` stops on accounts that share an address, `bun run
identity:principals:preflight` names them; decide as was done in production.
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
7. **Replay the erasures, revocations and stops.** A backup still holds people who were
   erased after it was made, access that was revoked, and no record of who asked to stop.
   Before the restored database serves anybody, erase, revoke and stop again (ADR-0202,
   ADR-0208, ADR-0209, ADR-0210):
   - stop the scheduled `export-erasures.sh` until this step has ended with exit code `0`,
     or with exit code `2` and the copies described below: the restored ledger holds only
     what the backup held;
   - outbound messages stay held until this step has ended and the changes of step 8 are
     applied. A restore with `--target` sets the hold (section 8). Without it, do not start
     the scheduled jobs whose name contains `dispatch` (`ops/awcms-jobs.crontab`);
   - enter the legal holds placed after the backup first: the restore removed them;
   - take the `*.erasures.jsonl.age` list named in the restore output, or the newest one
     written BEFORE the restore (after a disaster, on the other host), with its `.sha256`
     and manifest files;
   - run the command as a dry run, read the counts, then run it again with `--apply`:

   - put the settings in an environment file that only the operator can read (mode `600`),
     so the owner password is not on a command line: `DATABASE_URL` (the restored database
     as `awcms_app`), `ERASURE_REPLAY_OWNER_DATABASE_URL` (its owner),
     `BACKUP_HMAC_KEY_FILE` and `RESTORE_AGE_IDENTITY_FILE`. Delete the file afterwards.

     ```bash
     set -a; . <environment file>; set +a
     bun run erasures:replay --list=<list> --backup=<restored dump> \
       --actor=<tenant_code>:<tenant_user_id> --apply
     ```

     Name one `--actor` per tenant, an active user of that tenant who is not one of the
     people being erased, and whose access was not ended after the backup (the restore
     brought that access back). Exit code `0` means nothing is left open, `2` that entries
     are held, have no usable actor, name a tenant the restore does not have, or have to be
     checked or repeated by hand, `1` a refusal or a failure. A dry run also prints the
     number of active legal holds. A second run changes nothing;

   - after exit code `2`, keep what a later run needs **outside `BACKUP_DIR`**, where
     retention would prune it: the list and the restored dump, each with its `.sha256` and
     manifest files. When a hold ends, run the command again against the restored database
     with the same two files. The hourly export may start once the copies exist. It does
     not name the entries that are still held, so the kept list is their only record, and
     the command refuses it after a later restore of a newer backup: then compare it by
     hand. Delete the copies when nothing is open;

   - a retention proposal that was still open in the backup is erased but stays open, because
     only an approval with its notices completes it (#2405). It cannot be approved while the
     hold is active (`409 OUTBOUND_HOLD_ACTIVE`): the order is this replay, then
     `outbound:release` (section 8), then the approval. Without a recorded notice (none in
     the backup, or removed by the release), run
     `data-lifecycle:account-erasure-notices:queue` after the release and before the
     approval; it finds no address any more and sends nothing to that person;

   - role grants, business-scope assignments, machine credentials and delegated access
     grants revoked after the backup are on the same list and are revoked again (kinds
     ending in `_revoked`, ADR-0208). A scope assignment counted as `would_widen` is the
     person's last scope limit in the restored database and is left in place. Check what
     limit they have now: grant it first, then revoke the old one, or deactivate the
     person. The dry run
     undoes each entry on its own, so where both of a person's two scope limits were
     revoked it says `would_revoke=2`, while `--apply` gives `revoked=1 would_widen=1`.
     When the replay says that a tenant has no active user with the owner role,
     because its successor was granted after the backup, grant it again as the database
     owner and write it in the drill log:

     ```sql
     BEGIN;
     SELECT set_config('app.current_tenant_id', '<tenant id>', true);
     WITH granted AS (
       INSERT INTO awcms_access_policies
         (tenant_id, tenant_user_id, role_id, scope_id, reason)
       SELECT tenant_id, '<tenant user id>', id, tenant_id, 'owner granted after a restore'
       FROM awcms_roles
       WHERE tenant_id = '<tenant id>' AND role_code = 'owner'
         AND is_system AND deleted_at IS NULL
       RETURNING id, tenant_id
     )
     INSERT INTO awcms_access_policy_events (tenant_id, policy_id, event_type, reason)
     SELECT tenant_id, id, 'granted', 'owner granted after a restore' FROM granted;
     COMMIT;
     ```

   - a password or second factor changed after the backup is on the list too
     (`password_changed`, `mfa_changed`, ADR-0209). The replay takes the old password away
     in every tenant, and after an MFA change also the factor and its recovery codes. The
     person uses "forgot password". After an MFA change the next sign-in also asks for a new
     factor before it issues a session, whatever the tenant's MFA policy says (see "Getting
     back in" below). The message leaves only when
     `email:dispatch` runs, so run this step to the end first: it puts the suppressions back
     (for a list from before `sql/1700`, apply those of step 8). For an account
     without a working mailbox, print a one-time link on the server and hand it over in
     person or over another channel you trust. Do not keep the output:

     ```bash
     bun run identity:reset-link --tenant=<tenant_code> --user=<tenant_user_id>
     ```

     Run it with the environment of the application. The audit log records it
     (`password_reset_link_issued`). Not possible for an account that is not active or that
     the tenant lets sign in through single sign-on only;

     **Getting back in after an MFA change.** The application must run with
     `AUTH_MFA_ENABLED=true` and its MFA keys set; with MFA switched off the
     sign-in is refused (403 `MFA_DISABLED`; the sign-in page shows its general refusal).
     - **Password sign-in:** sign in at `/login` with the new password. The page shows the QR
       code, then the recovery codes. The old authenticator entry and the old recovery codes
       do not work.
     - **Single sign-on:** the callback answers 401 `MFA_ENROLLMENT_REQUIRED` with
       `mfaEnrollmentToken`. An API client finishes with
       `POST /api/v1/auth/mfa/totp/enroll/start` and `.../enroll/verify`, header
       `X-AWCMS-MFA-Enrollment-Token`. There is no browser page for this step today: the
       browser shows the JSON.
     - **Single sign-on, and also in another tenant:** one tenant's identity provider is
       not enough. `enroll/start` answers `PASSWORD_REQUIRED` without `currentPassword`, so
       the person resets the password first ("forgot password" or `identity:reset-link`)
       and sends the new one. Where this tenant has password sign-in turned off (403
       `REAUTHENTICATION_REQUIRED`), they sign in by password in a tenant that allows it and
       enroll there, or an administrator puts the identity on the break-glass list.
     - **Single sign-on only, in a browser:** let a tenant administrator add the identity to
       the break-glass list (`PATCH /api/v1/auth/sso-policy`, `breakGlassIdentityIds`; send
       the whole list), then "forgot password" and the password sign-in above, then take the
       identity off the list again. Where that administrator is locked out too, a tenant
       without password sign-in has at least one break-glass owner: that owner gets back in
       by password first.
     - The requirement comes from the replay. Without step 7 nothing asks for a new factor
       and the restored one still works, so finish step 7 before the database serves anybody;

   - newsletter unsubscribes, suppressions and removals, withdrawn WhatsApp marketing consents, and
     processing restrictions requested or applied after the backup are on the list too
     (ADR-0210) and are counted as `stopped`, a removal as `erased`. To remove a suppressed
     address again, add `EMAIL_RECIPIENT_HASH_KEYS` of the application to the environment
     file. A removal under a legal hold is left open as `held`, or as `held_withdrawn` where
     a pending or active address was unsubscribed; run again when the hold ends. A repeated
     restriction covers all processing; where less is wanted, lift it and
     record a new one.
     Nothing is resubscribed or lifted: where a person took a stop back after the backup,
     do that again by hand. A restriction counted as `manual` is an older, narrower one in
     the restored database, or a profile that was merged: compare it with the person's
     request and decide;

   - entries of the e-mail and WhatsApp suppression lists added after the backup are on the
     list too (ADR-0210) and are counted as `stopped`, except e-mail entries with an unkeyed
     hash (from before Issue #1663), which step 8 reviews. The replay adds or widens an entry
     under its stored hash and removes none. Add `EMAIL_RECIPIENT_HASH_KEYS` and
     `WHATSAPP_RECIPIENT_HASH_KEYS` of the application to the environment file: without
     the key of an entry it is counted `manual`. A restored entry shows
     `repeated after a restore` instead of the masked address or number;

   - Telegram opt-outs of customer contacts (one kind per purpose) and ended staff chat
     bindings are on the list too (ADR-0210) and are counted as `stopped`. A replayed
     binding shows the cause `admin`. A replayed consent withdrawal is recorded with the
     method `operator_withdrawal` and the operator, not how the person stopped; a replayed
     `support` withdrawal also sets the contact to `stopped`. Nothing is opted in or linked
     again;

   - removed push subscriptions, CRM follow-up stops and revoked Telegram bot endpoints are
     on the list too (ADR-0210). A replayed subscription loses its stored address or token,
     and a browser that is still wanted registers again. A replayed follow-up stop is
     recorded by the operator and is permanent. A replayed endpoint is revoked without any
     call to Telegram: register that bot again. For a bot that you do not register again,
     remove its webhook at Telegram by hand (`deleteWebhook`);

   - repeat by hand what is counted as `manual`: a WhatsApp erasure with no hash, or a
     `password_changed` or `mfa_changed` entry whose person the restored database does not
     have under that id. That person was added after the backup, or the backup is older than
     `sql/1372`. In the second case the account may still have the old password. List the
     accounts linked after the backup, with a role that row-level
     security does not filter (the role the backup uses):

     ```sql
     SELECT i.tenant_id, u.id AS tenant_user_id
     FROM awcms_principals p
     JOIN awcms_identities i ON i.principal_id = p.id
     JOIN awcms_tenant_users u
       ON u.tenant_id = i.tenant_id AND u.identity_id = i.id
     WHERE p.created_at > '<time of the backup>' AND p.password_hash IS NULL;
     ```

     No row: nothing to do. For each row, use the manual way of step 8. For WhatsApp, keep the
     old keys in `WHATSAPP_RECIPIENT_HASH_KEYS` (ADR-0202 explains a rotated key);

   - check every `unknown_tenant` and `unconfirmed` line. They stay open on every run by
     their nature, so the check, not the exit code, closes them; write its result in the
     drill log (line number and finding, no number or id of a person). The line number is
     that of the decrypted list:
     - `unknown_tenant`: a tenant created after the backup is not in the restore, so nothing
       of it is there to erase. Confirm that from the operator's records. For the kinds
       `password_changed` and `mfa_changed` the person may also be in a tenant that the
       restore does have, with the old password: look for the `id` of the entry in
       `awcms_principals`, and when it is there use the manual way of step 8. Any other
       unknown tenant means the list or the backup is not the one you meant;
     - `unconfirmed`: a WhatsApp erasure dated before the backup that the restored ledger
       does not name. Count the rows of `awcms_whatsapp_messages` of that tenant whose
       `recipient_hash` is one of the entry's `recipient_hashes` and that were created before
       its `executed_at`. None: nothing to do. Some: no command or route erases by number
       today, so take it to the data protection officer before the database serves anybody;
   - note the list's `generated_at`: erasures made after it are not listed, so check the
     requests received since then.

8. **Review opt-outs and access by hand (#2437).** First, what needs no review: a restore
   with `--target` ends the sessions, password reset links, invitations, handoff codes, MFA
   challenges, Telegram link codes and OMES enrollment challenges that the restored
   database still holds as usable (ADR-0207). Everybody signs in again and open invitations are issued again. After a
   physical restore or a manual `pg_restore`, do it yourself before the database serves
   anybody, as its owner:

   ```bash
   psql --host=<host> --username=<owner role> --dbname=<database> \
     --set=ON_ERROR_STOP=1 --file=deploy/backup/end-restored-access.sql
   ```

   Step 7 repeats the newsletter stops and removals, the withdrawn WhatsApp marketing consents the
   processing restrictions, the e-mail and WhatsApp suppressions with a keyed hash, the
   Telegram opt-outs and ended bindings, removed push subscriptions, CRM follow-up stops and
   revoked Telegram bot endpoints. The restore still
   brings back unkeyed e-mail suppressions,
   deactivations, removed group memberships and role permissions, other
   revoked access and used MFA recovery codes. The list of step 7 does not hold them. Where the database that is about to be overwritten can still be read, run these
   read-only queries on it BEFORE the restore, with the role the backup uses, and apply the
   same changes afterwards:

   ```sql
   -- access-review: run with psql -v since="'<backup time>'"
   SELECT tenant_id, module_key, action, resource_type, resource_id, created_at
     FROM awcms_audit_events
    WHERE created_at > :since
      AND module_key IN ('identity_access', 'newsletter', 'whatsapp_delivery',
                         'email', 'telegram_engagement', 'telegram_delivery',
                         'tenant_admin')
    ORDER BY created_at;
   -- The next two, and the restrictions: for a backup or a list from before sql/1580.
   SELECT tenant_id, id FROM awcms_whatsapp_consents WHERE withdrawn_at > :since;
   SELECT tenant_id, id FROM awcms_newsletter_subscribers
    WHERE unsubscribed_at > :since OR suppressed_at > :since;
   SELECT tenant_id, id, profile_id, status FROM awcms_processing_restrictions
    WHERE created_at > :since OR decided_at > :since;
   -- The next two: for a backup or a list from before sql/1700 (the replay notes it).
   SELECT tenant_id, id FROM awcms_email_suppression_list
    WHERE created_at > :since;
   SELECT tenant_id, id FROM awcms_whatsapp_suppressions WHERE created_at > :since;
   -- For every list: an unkeyed e-mail suppression is never listed.
   SELECT tenant_id, id, reason FROM awcms_email_suppression_list
    WHERE created_at > :since AND strpos(recipient_hash, ':') = 0;
   SELECT tenant_id, id, status FROM awcms_tenant_users WHERE updated_at > :since;
   SELECT tenant_id, id, status FROM awcms_identities WHERE updated_at > :since;
   SELECT principal_id, id FROM awcms_principal_passkeys
    WHERE updated_at > :since;
   -- The next and the bindings: for a backup or a list from before sql/1900.
   SELECT tenant_id, contact_id, purpose FROM awcms_telegram_engagement_consents
    WHERE action = 'opt_out' AND recorded_at > :since;
   -- The next three: for a backup or a list from before sql/2200.
   SELECT tenant_id, id FROM awcms_telegram_engagement_endpoints
    WHERE revoked_at > :since;
   SELECT tenant_id, id FROM awcms_push_subscriptions
    WHERE status = 'disabled' AND updated_at > :since;
   SELECT tenant_id, lead_id, kind FROM awcms_crm_follow_up_stop_signals
    WHERE recorded_at > :since;
   SELECT tenant_id, id FROM awcms_telegram_bindings WHERE revoked_at > :since;
   SELECT tenant_id, id FROM awcms_bff_clients WHERE updated_at > :since;
   SELECT tenant_id, id FROM awcms_engagement_sources WHERE updated_at > :since;
   -- For a list written before sql/1330 only (the replay warns when a list holds no
   -- revocation). A newer list repeats these in step 7.
   SELECT tenant_id, id FROM awcms_machine_credentials WHERE revoked_at > :since;
   SELECT tenant_id, id FROM awcms_delegated_access_grants
    WHERE revoked_at > :since;
   SELECT tenant_id, id FROM awcms_access_policies WHERE revoked_at > :since;
   SELECT tenant_id, id FROM awcms_business_scope_assignments
    WHERE revoked_at > :since;
   -- For a backup or a list from before sql/1370 (the replay warns).
   SELECT id FROM awcms_principals WHERE updated_at > :since;
   SELECT tenant_id, identity_id FROM awcms_identity_mfa_factors
    WHERE disabled_at > :since;
   SELECT principal_id, id FROM awcms_principal_mfa_factors
    WHERE updated_at > :since;
   -- For every list.
   SELECT tenant_id, id FROM awcms_channel_provider_connections
    WHERE updated_at > :since;
   SELECT tenant_id, id FROM awcms_channel_accounts WHERE updated_at > :since;
   SELECT tenant_id, identity_id FROM awcms_identity_mfa_recovery_codes
    WHERE used_at > :since;
   SELECT principal_id, id FROM awcms_principal_mfa_recovery_codes
    WHERE used_at > :since;
   SELECT tenant_id, from_status, to_status FROM awcms_tenant_status_transitions
    WHERE created_at > :since ORDER BY created_at;
   ```

   The queries do not cover
   channel account disconnections, or anything that was deleted rather than marked.

   Step 7 takes away the passwords and second factors that were changed. The manual way,
   for a backup or a list from before `sql/1370` (the replay warns and counts it as open)
   or an account that the replay could not reach:

   - **Password.** Set the tenant user to `inactive`
     (`PATCH /api/v1/users/{id}`) and end the sessions
     (`POST /api/v1/users/{id}/sessions/revoke-all`). When the person is ready, set
     `active` and have them use "forgot password" at once: until the new password is set,
     the old one works again. It needs `email:dispatch`, which under the hold sends password
     resets only, and only once step 7 has completed. Step 7 puts the suppressions back.
     Where the password was changed because it may have been known to someone else, keep
     the account `inactive` until the person is there to set a new one. After activation, read the sign-in audit of the account
     (`awcms_audit_events`, actions `login_succeeded` and `login_failed`).
   - **MFA.** `POST /api/v1/auth/mfa/admin/reset` removes the factor (permission
     `identity_access.mfa_admin.reset`, not for one's own account). The reset alone does not
     make anybody enrol again where the tenant's MFA policy does not ask for it. To require it,
     as the database owner, after the reset:

     ```sql
     UPDATE awcms_principals
        SET mfa_reenrollment_required_at = now(),
            credential_epoch = credential_epoch + 1,
            selection_token_hash = NULL,
            selection_token_expires_at = NULL
      WHERE id = '<principal id>';
     ```

     The new `credential_epoch` ends the person's sessions in every tenant.

   - **MFA recovery codes.** A code used after the backup works again. The queries above
     name the accounts where the database about to be overwritten can be read. Reset the
     MFA of each (above), so that the person enrols again and gets new codes.
   - **Passkey.** No function in this repository stores a passkey today.

   Release the hold (section 8), or without one start the `dispatch` jobs, only after these
   changes are applied.

   The output holds ids only. Where that database is lost, this review is not possible from
   the database: take what you can from the providers (WhatsApp, e-mail), and tell the
   tenants which period is affected.

9. **Record** in the drill log: date, artifact and `sha256`, backup age (the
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
  answered: encrypted backups age out, and erasures are repeated after a restore
  (`bun run erasures:replay`).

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
- The owner of `awcms_setup_state` decides whether it needs row-level security.

## 8. The hold on outbound messages (Issue #2437)

`restore-postgres.sh --target` sets `awcms.outbound_hold` before it restores
(ADR-0204, `deploy/backup/README.md`). While it is active the dispatch jobs send
nothing, `booking:reminders:dispatch` queues nothing, the two jobs of the
automatic profile erasure (`data-lifecycle:erasure-notices:queue` and
`data-lifecycle:retained-profile-anonymization:run`) tell and erase nobody,
`data-lifecycle:account-erasure-notices:queue` tells nobody, no retention
proposal of an account can be approved, and
the OMES worker poll
answers `idle`. Then:

1. **Until the release, keep `crm-follow-up:dispatch`,
   `omnichannel-inbox:sla` and `channel-accounts:authorization-notice`
   stopped**: what they queue during the hold is sent
   after the release. Their notices go to staff; one repeated or late notice
   after the release is a known limit.
2. Run `erasures:replay --apply` (section 5, step 7), then apply the changes of
   step 8. The replay writes its result on the hold: the release waits for it,
   and asks for `--accept-open` when entries were left open (exit code `2`).
   After a run that fails (exit code `1`) the release waits again. The replay
   refuses, before it erases anything, a hold whose start it cannot read or that
   its owner role may not write.
3. **Before the release, run `blog:publish:scheduled` once, and
   `booking:reminders:dispatch` once.** The first publishes the articles that
   fell due before the restore without an automatic social post (it counts them
   as `socialSkippedByHold`; post by hand where wanted). Run only after the
   release, it would post them a second time. The second records the reminder
   intents, so that the release can cancel those already due.
4. **OMES, before the release.** Neither the hold nor the release changes the
   OMES queue. At `/admin/omes/operations` and `/admin/omes/jobs`, compare every
   `approved` request without a job, and every `queued`, `leased` or `running`
   job, with what the managed server shows was done after the backup. Cancel a
   `queued` job that already ran. An `approved` request without a job cannot be
   withdrawn in the application and is picked up at the first poll: unless
   running it again is acceptable to whoever may approve it, keep the worker of
   that server stopped, or revoke its enrollment. Check the same way before
   retrying a `failed` job.
5. `bun run outbound:release --actor=<tenant_code>:<tenant_user_id>` as the
   database owner. It cancels what was queued before the restore began, the
   booking reminders already due, and the pending deliveries of the consumers
   that would send again. It keeps an approved attendance correction, which
   counts for pay: the requester can get that outcome e-mail a second time.
   A notice before an automatic erasure that was queued in the backup is
   cancelled like any mail, and its record is removed: the next run of the
   notice jobs tells the person again, and the erasure waits 72 hours from then.
   A notice after that was queued in the backup is cancelled and not repeated.
   Approve the retention proposals that the replay left open only after this step.
   Where the replay cannot be run at all,
   `--without-replay --reason=<text>` releases anyway and is audited: erased
   people may be back. Do not put personal data in the reason.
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
   keep it stopped until that is checked. `social-publishing:token-exchange`
   and `social-publishing:token-refresh` are not held either: they call the
   provider with the tokens of the backup. A provider that rotates refresh tokens
   may refuse the stale one of an older backup, and the grant then ends during
   the hold; authorize that account again. The only refresher registered today,
   Instagram, rotates no refresh token.

Fill in one line in the drill log for every restore:

> Outbound hold: set at ______ / **not set** (`--without-outbound-hold`, reason
> ______; every dispatch job stopped by ______ until ______). Released at
> ______ by (role) ______.
