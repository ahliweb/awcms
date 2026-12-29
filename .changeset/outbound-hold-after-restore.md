---
"awcms": minor
---

A restore with `restore-postgres.sh --target` now holds outbound messages: dispatch jobs send nothing until `bun run outbound:release` cancels the restored queue and lifts the hold, except a password reset queued after the restore began once the erasure replay has run. Booking reminders, the automatic profile erasure with its notices, and the OMES worker poll pause, and an article that was due before the restore gets no automatic social post. A database owner that is not a superuser needs `GRANT SET ON PARAMETER awcms.outbound_hold` once, or restores with `--without-outbound-hold`. A notice before an automatic erasure whose queued mail the release cancels is forgotten, so the person is told again and the erasure waits its 72 hours again.
