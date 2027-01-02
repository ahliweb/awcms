---
"awcms": minor
---

After a restore, `erasures:replay` now also repeats removed or moved push
subscriptions, CRM follow-up stops and revoked Telegram bot endpoints made after
the backup (#2437, ADR-0210 section 9). It only stops: nothing is subscribed,
restarted or registered again. Migrations `sql/2200` and `sql/2201` record them
in the ledger by record id, with no address, token or hash; apply them before the
next `export-erasures.sh` and before `erasures:replay`.
