---
"awcms": minor
---

A restore with `restore-postgres.sh --target` now ends every session, password reset link, invitation, handoff code, MFA challenge and Telegram link code that the restored database still holds as usable, so everybody signs in again. Copy `end-restored-access.sql` with the restore script, and run it by hand after a physical restore or a manual `pg_restore`.
