# AWCMS backup & restore — operator guide

Small composable scripts, not one opaque wrapper — each one is independently
readable and runnable. See
[ADR-0123](../../docs/adr/0123-backup-encryption-manifest-authentication.md)
for why encryption is `age`, why the manifest is HMAC-SHA256, and what was
rejected. Every script is plain Bash (AGENTS.md rule 11 exempts OS-level
`pg_dump`/`pg_restore` wrappers — see each script's own header comment) and
runs inside a `postgres:18.7`-based image, version-matched to the server.

| Script                    | Job                                                                                                                                                                                          |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backup-postgres.sh`      | Dump the database. Optionally encrypt + generate an authenticated manifest.                                                                                                                  |
| `restore-postgres.sh`     | Verify (+ decrypt) a backup, then restore it — drill mode by default, destructive only with `--target` + confirmation.                                                                       |
| `end-restored-access.sql` | End the sessions, links and short-lived codes of a restored database. Run by `restore-postgres.sh --target`; by hand after a manual restore.                                                 |
| `manifest.sh`             | Generate/verify the authenticated recovery manifest. Called by the two scripts above; rarely invoked directly.                                                                               |
| `offsite-copy.sh`         | Copy verified backup artifacts to a second host over SSH/rsync, with retries. Never deletes the local copy.                                                                                  |
| `restore-drill.sh`        | Unattended orchestrator: pick the newest eligible backup, drill-restore it, append evidence. Cron/CI-capable. Structurally cannot target production — there is no `--target` anywhere in it. |

## Quick start — no encryption (offline/LAN profile, or any host with no secret-management story)

```bash
DATABASE_URL=<owner-role-url> BACKUP_DIR=/var/backups/awcms ./backup-postgres.sh
DATABASE_URL=<owner-role-url> ./restore-postgres.sh /var/backups/awcms/awcms_<db>_<ts>.dump
```

Unchanged from before ADR-0123: a plain `--format=custom` dump plus a
`.sha256` sidecar.

**This profile is refused where the plaintext would escape** (Issue #1999).
`backup-postgres.sh` will not write an unencrypted dump when `APP_ENV` is
`production`, or when `OFFSITE_SSH_TARGET` is set on the host — the second
because that is how the host says it copies the artifact away, and rsync over
SSH protects it in flight and not at rest on the far end. `offsite-copy.sh`
likewise refuses any `*.dump` argument. Both accept
`BACKUP_ALLOW_PLAINTEXT=1`, and nothing else: `true`, `yes` and `0` still
refuse. Set it in the unit file or the cron line, where a reviewer can see the
decision; the refusal exists because a silent default never shows one.

## Quick start — encrypted, authenticated, off-site

1. Generate the key material once, on a workstation you trust, not on the
   backup host itself:

   ```bash
   age-keygen -o age-identity.key           # keep this OFF the backup host
   grep '^# public key:' age-identity.key | sed 's/# public key: //' > age-recipients.txt
   openssl rand -out hmac.key 32
   ```

   Distribute `age-recipients.txt` (public, safe on the backup host) and
   `hmac.key` (secret, needed on BOTH backup and restore hosts, e.g. via
   Docker/Kubernetes secrets or your secret manager's file-materialization
   feature) to the backup host. Keep `age-identity.key` (the private
   identity) ONLY where restores/drills run — never on the host that
   produces backups. That asymmetry is the point: a compromised backup host
   cannot decrypt its own backups.

2. Back up, encrypted:

   ```bash
   DATABASE_URL=<owner-role-url> \
   BACKUP_DIR=/var/backups/awcms \
   BACKUP_AGE_RECIPIENTS_FILE=/etc/awcms-backup/age-recipients.txt \
   BACKUP_HMAC_KEY_FILE=/etc/awcms-backup/hmac.key \
   ./backup-postgres.sh
   ```

   Produces `<name>.dump.age` + `<name>.dump.age.sha256` +
   `<name>.dump.age.manifest.json` + `<name>.dump.age.manifest.json.hmac`.
   The plaintext dump is deleted once the encrypted artifact is verified on
   disk — nothing readable is ever left behind.

   Setting only one of `BACKUP_AGE_RECIPIENTS_FILE`/`BACKUP_HMAC_KEY_FILE`
   fails closed with a clear error instead of silently writing a plaintext
   dump. Setting NEITHER is refused too wherever the plaintext would escape —
   see the no-encryption quick start above.

3. Copy off-site:

   ```bash
   OFFSITE_SSH_TARGET=backup-user@second-host:/var/backups/awcms \
   OFFSITE_SSH_KEY_FILE=/etc/awcms-backup/offsite-ssh-key \
   ./offsite-copy.sh /var/backups/awcms/awcms_<db>_<ts>.dump.age \
     /var/backups/awcms/awcms_<db>_<ts>.dump.age.sha256 \
     /var/backups/awcms/awcms_<db>_<ts>.dump.age.manifest.json \
     /var/backups/awcms/awcms_<db>_<ts>.dump.age.manifest.json.hmac
   ```

4. Restore (drill, non-destructive, the default):

   ```bash
   DATABASE_URL=<owner-role-url> \
   RESTORE_AGE_IDENTITY_FILE=/etc/awcms-backup/age-identity.key \
   BACKUP_HMAC_KEY_FILE=/etc/awcms-backup/hmac.key \
   ./restore-postgres.sh /var/backups/awcms/awcms_<db>_<ts>.dump.age
   ```

   Or run the whole selection + drill + evidence flow unattended:

   ```bash
   DATABASE_URL=<owner-role-url> \
   BACKUP_DIR=/var/backups/awcms \
   RESTORE_AGE_IDENTITY_FILE=/etc/awcms-backup/age-identity.key \
   BACKUP_HMAC_KEY_FILE=/etc/awcms-backup/hmac.key \
   ./restore-drill.sh
   ```

5. Restore into a real target (destructive — read the confirmation prompt):

   ```bash
   DATABASE_URL=<owner-role-url> \
   RESTORE_AGE_IDENTITY_FILE=/etc/awcms-backup/age-identity.key \
   BACKUP_HMAC_KEY_FILE=/etc/awcms-backup/hmac.key \
   ./restore-postgres.sh /var/backups/awcms/awcms_<db>_<ts>.dump.age --target=<dbname> --yes
   ```

6. **After any restore into a live target, or a point-in-time recovery: both
   steps below, before the application serves traffic again.**

   The ABAC policy cache (`policy-cache.ts`, Issue #1482) trusts a per-tenant
   version written from `awcms_abac_policy_version_seq`. A restore rewinds that
   sequence, so the next policy write can reissue a version that a process
   still running from BEFORE the restore has cached against a different policy
   set — and that process keeps serving the old decisions (a stale allow) until
   the cache's five-minute age bound expires. Remove the collision instead of
   waiting for the bound:

   ```bash
   # a) Move the version sequence far past anything issued before the restore.
   psql "<owner-role-url>" -c \
     "SELECT setval('awcms_abac_policy_version_seq', (SELECT last_value FROM awcms_abac_policy_version_seq) + 1000000)"
   ```

   b) Restart **every** application process and replica (web and jobs), so no
   in-memory cache survives from before the restore. Either step alone closes
   the gap; do both. The same applies if anyone ever truncates
   `awcms_abac_policy_versions` by hand.

## What "authenticated" actually buys you

- **Tampering with the ciphertext** — `age`'s AEAD construction fails to
  decrypt (see `restore-postgres.sh`'s `decrypt_and_verify`).
- **Replacing the artifact with a different (also valid) encrypted file** —
  the manifest's `artifact_sha256`/`artifact_filename` won't match; caught
  BEFORE decryption is even attempted.
- **Tampering with the manifest itself** (e.g. changing which database it
  claims to be, to trick an operator into restoring the wrong evidence) —
  the HMAC over the manifest bytes won't verify.
- All three are proven in this PR's test run: a byte flipped in the
  ciphertext, and a field edited in the manifest, each independently caused
  `restore-postgres.sh` to refuse BEFORE any database mutation.

## Fail-closed configuration

Both directions require their two env vars together:

- Backup: `BACKUP_AGE_RECIPIENTS_FILE` + `BACKUP_HMAC_KEY_FILE`, or neither —
  and "neither" only where the dump stays on a host that is not production
  (Issue #1999), unless `BACKUP_ALLOW_PLAINTEXT=1` says otherwise.
- Restore: `RESTORE_AGE_IDENTITY_FILE` + `BACKUP_HMAC_KEY_FILE`, or neither
  (only reachable when restoring a `.dump.age` file at all — a plain
  `.dump` never needs them).

Setting exactly one is refused with a specific error naming which variable
is missing, never a silent fallback.

## Secrets — what goes where, and what never appears in a log

| Secret                          | Lives on                       | Never appears                                                                                                                                                                                                                                                                                     |
| ------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL` (incl. password) | env var only                   | Never on argv (parsed via `export_libpq_env_from_url` into `PGPASSWORD` etc.), never printed.                                                                                                                                                                                                     |
| `age` recipients file (public)  | backup host                    | N/A — not a secret.                                                                                                                                                                                                                                                                               |
| `age` identity file (private)   | restore/drill hosts ONLY       | Never on argv; read directly by `age -i <path>`.                                                                                                                                                                                                                                                  |
| HMAC key file                   | backup AND restore/drill hosts | Never on argv. Read by `manifest.sh` via a Perl one-liner that opens the key file directly (`Digest::SHA::hmac_sha256_hex`) — this is deliberate: `openssl dgst -hmac <key>` would put the raw key on the command line, visible to any user on the host via `ps` for as long as the process runs. |

Base images ship neither `age` nor a database client by default; add `age`
to whatever image runs these scripts (a single static binary — see
ADR-0123's Dockerfile note) and use a PostgreSQL client image version-matched
to the server for `pg_dump`/`pg_restore`, exactly as the existing scripts'
header comments already describe for the Coolify one-shot-container pattern.

## Key management (this repo's responsibility ends here)

Key rotation, storage, and access control for `age-identity.key`/
`age-recipients.txt`/`hmac.key` are host-level operational concerns, not
something this repo's tooling manages — they compose with whatever secret
manager can materialize a file (Docker/Kubernetes secret, Vault Agent
template, etc.). Never commit any of the three files to this or any
repository.

## Retention

`BACKUP_RETENTION_DAYS` (default 14, `0` disables) on `backup-postgres.sh`
prunes both plain and encrypted backups (and their sidecars/manifests)
locally. Off-site retention is whatever policy the destination in
`OFFSITE_SSH_TARGET` applies — `offsite-copy.sh` only copies, it never
prunes the destination.

## The list of executed erasures

A restore brings back what was erased after the backup. `export-erasures.sh`
writes the list of executed erasures (tenant ids, record ids, kinds, times and,
for a WhatsApp recipient, the keyed hashes of the number)
beside the backups, encrypted and authenticated as a dump is, and copies it to
`OFFSITE_SSH_TARGET` when that is set. Schedule it hourly, with the same
variables as the backup (`deploy/cron/awcms.crontab`):

```bash
./deploy/backup/export-erasures.sh
```

- Each file is the whole list, kept in the database for 400 days. Old files are
  pruned with the backups, and after 400 days even when `BACKUP_RETENTION_DAYS`
  is `0`; the newest is never removed. Keep no backup longer than 400 days.
- **The off-site destination must expire lists after 400 days.** `offsite-copy.sh`
  only copies.
- Exit code `3` means the list is written here but not copied off-site.
- `restore-drill.sh` fails when the newest list is missing, older than
  `DRILL_ERASURE_LIST_MAX_AGE_HOURS` (default `3`, `0` skips) or does not verify.
- It needs the role the backup uses. A role that row-level security filters fails.
- `restore-postgres.sh --target` exports the target's list first. When that
  fails it stops, unless `--erasure-list=<file>` names a list exported earlier.
- After a restore, stop the scheduled export, take the list named in the restore
  output or the newest one written before the restore, and repeat the erasures
  with `bun run erasures:replay` before serving anybody: a dry run first, then
  `--apply` (`docs/awcms/restore-drill.md`, section 5, step 7).
- The list also holds revoked role grants, business-scope assignments, machine
  credentials and delegated access grants, and the same command revokes them
  again (ADR-0208). It holds changed passwords and second factors too: the command
  takes the old ones away, and those people set them up again (ADR-0209).
- Opt-outs, deactivations and other revoked access also return with a restore and
  are not in the list: review them by hand (same section, step 8).

## Sessions, links and codes after a restore

A restore brings back sessions, password reset links, invitations, handoff codes,
MFA challenges, Telegram link codes and OMES enrollment challenges that were ended
or used after the backup.
`restore-postgres.sh --target` ends every usable one after `pg_restore`, in every
tenant (`end-restored-access.sql`, ADR-0207), so everybody signs in again and open
invitations are issued again. There is no option to keep them. Copy the SQL file
with the script; without it the restore stops before it changes anything.

After a physical restore or a manual `pg_restore`, run it yourself before the
application serves anybody:

```bash
psql --host=<host> --username=<owner role> --dbname=<database> \
  --set=ON_ERROR_STOP=1 --file=end-restored-access.sql
```

Give the password in `PGPASSWORD` or `~/.pgpass`, not in a URL on the command
line, where `ps` shows it.

It does not end MFA recovery codes: a used one works again. Nor does it repeat
revocations or deactivations made after the backup. `erasures:replay` repeats the
final revocations (ADR-0208) and takes away passwords and second factors that were
changed (ADR-0209); review the rest by hand (restore drill, section 5,
steps 7 and 8).

## The hold on outbound messages

`restore-postgres.sh --target` first sets the database setting
`awcms.outbound_hold`, with the time of the database server, so that the dispatch
jobs send nothing. Once `erasures:replay --apply` has written its mark, only a
password reset queued after the restore began leaves. Lift it with
`bun run outbound:release` (database owner) after the replay (ADR-0204, restore
drill runbook section 8).

The role must own the database. Where it is not a superuser, a superuser runs
once, in quiet times (`security:readiness` warns):

```sql
GRANT SET ON PARAMETER awcms.outbound_hold TO <database owner>;
```

Where nobody can, `--without-outbound-hold` restores without it: keep every
dispatch job stopped by hand until the replay is done, and write that in the drill
log. `outbound:release` does nothing without a hold, so what the backup had queued
is sent when the jobs start. After a physical restore or a manual `pg_restore`, set the
hold by hand before any job starts:

```sql
-- connected to the restored database
DO $do$ BEGIN EXECUTE format('ALTER DATABASE %I SET awcms.outbound_hold = %L',
  current_database(),
  to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'));
END $do$;
```

## RPO/RTO and retention as configurable policy, not one organization's numbers

This repo ships no hard-coded RPO/RTO target or retention policy — those are
organizational decisions. What it gives you are the knobs and the evidence:

- **RPO** — governed by how often `backup-postgres.sh` runs (cron cadence)
  and `BACKUP_RETENTION_DAYS`. `restore-drill.sh` reports the actual age of
  the backup it drilled (`restoreRpoSeconds`) as evidence of what your RPO
  really is in practice, not just what the cron schedule intends.
- **RTO** — `restore-drill.sh` reports `restoreRtoSeconds`, the real
  wall-clock duration of a full verify→decrypt→restore→check cycle, as
  evidence for how long an actual recovery takes.
- **Evidence** — every drill run appends one line to
  `${BACKUP_DIR}/restore-drill-evidence.jsonl` (override with
  `DRILL_EVIDENCE_LOG`): timestamp, artifact name, pass/fail, RTO, RPO. No
  secrets, no PII, no database contents — safe to ship to log aggregation
  or attach to a change-management ticket as recovery evidence.
