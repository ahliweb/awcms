---
"awcms": minor
---

A restore with `restore-postgres.sh --target` now holds outbound messages: dispatch jobs send only password resets queued after the restore began, until `bun run outbound:release` cancels the restored queue and lifts the hold. A database owner that is not a superuser needs `GRANT SET ON PARAMETER awcms.outbound_hold` once, or restores with `--without-outbound-hold`.
