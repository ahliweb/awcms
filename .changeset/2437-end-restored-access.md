---
"awcms": minor
---

A restore with `restore-postgres.sh --target` now ends the sessions, password reset links, invitations, handoff codes, MFA challenges, Telegram link codes and OMES enrollment challenges that the restored database still holds as usable, so everybody signs in again. Copy `end-restored-access.sql` with the restore script, and run it by hand after a physical restore or a manual `pg_restore`.
