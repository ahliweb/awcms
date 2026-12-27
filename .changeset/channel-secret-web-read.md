---
"awcms": minor
---

feat(channel-accounts): the web process reads webhook signing secrets through one database function (`sql/1085`), and `channel-accounts:secrets:rekey` logs in as its own role (`sql/1086`). Run the migrations before the new code starts, as always: until `sql/1085` is there, the new code reads webhook secrets the old way and logs one warning per process. Nothing else changes for normal running. Before the next key rotation, give the role `awcms_channel_secret_rekey` a login and put `CHANNEL_SECRETS_REKEY_DATABASE_URL` in the secret file of that job; the job no longer runs on `DATABASE_URL`. Its last line now reports `total`, `rekeyed`, `alreadyActive`, `undecryptable` and `remaining`. A later release takes the web role's direct read of channel ciphertext away.
