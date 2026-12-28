---
"awcms": minor
---

`bun run erasures:replay` repeats the list of executed erasures on a restored database before it serves anybody (#2404). It is a dry run unless `--apply` is given, verifies the list before it reads it, runs the normal erasers as `awcms_app` so that a legal hold still wins, and prints counts only. The restore drill gains the required check `erasure_replay`.

**Operators:** after a restore, follow step 7 of `docs/awcms/restore-drill.md`: name one `--actor` per tenant and set `ERASURE_REPLAY_OWNER_DATABASE_URL` for `--apply`. Step 8 lists what else a restore brings back and has to be reviewed by hand (#2437).
