---
"awcms": patch
---

security(backup): production and off-site hosts refuse an unencrypted dump

`backup-postgres.sh` already failed closed on a HALF-configured encryption, but
a host that configured NEITHER `BACKUP_AGE_RECIPIENTS_FILE` nor
`BACKUP_HMAC_KEY_FILE` wrote a plain `--format=custom` dump — the whole
database, every S2/S3 row of it, in one readable file — with no complaint, and
`offsite-copy.sh` would rsync it off the host just as happily. Neither script
read `APP_ENV`.

Both now refuse. `backup-postgres.sh` refuses when `APP_ENV=production`, or
when `OFFSITE_SSH_TARGET` is set (which is how a host declares it ships the
artifact elsewhere; rsync over SSH protects it in flight and not at rest on the
far end). `offsite-copy.sh` refuses any argument ending in `.dump`, by name,
before the first transfer and before `rsync` is even required.

`BACKUP_ALLOW_PLAINTEXT=1` accepts it in both, and nothing else does: `true`,
`yes` and `0` still refuse. The offline/LAN profile is unchanged on a host that
is neither production nor configured for off-site copies.
