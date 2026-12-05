---
"awcms": patch
---

chore(deps): PostgreSQL `18.6` -> `18.7` for the CI, release and booking-soak service containers, the backup/restore and cron images, the ephemeral load-test compose file, and the family-compatibility manifest (docs follow). 18.7 (2026-11-12) is a security release that also fixes index-corruption bugs (https://www.postgresql.org/docs/release/18.7/). No dump/restore is needed from 18.x; after upgrading a server that holds data, REINDEX btree indexes on unconstrained `bpchar` columns (not `char(n)`) and GIN indexes if corruption is suspected, and take a new full backup if incremental backups are used. No application code change.
