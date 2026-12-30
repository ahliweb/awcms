---
"awcms": patch
---

After a restore, `erasures:replay` also revokes again the role grants, business-scope assignments, machine credentials and delegated access grants that were revoked after the backup was made (ADR-0208, Refs #2437). A scope assignment that is a person's last scope limit is left in place and reported. Migration `sql/1330` records these revocations in the ledger of executed erasures and `sql/1331` adds the ones already revoked. Run `db:migrate` on a restored database before the replay.
