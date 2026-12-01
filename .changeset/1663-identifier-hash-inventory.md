---
"awcms": patch
---

docs(profile_identity): ADR-0179 (Proposed) inventories the 9 tables and 10 columns that hash an email or contact identifier with an unkeyed SHA-256, weighs a keyed hash ring per dataset (dual-read, upgrade on touch) against keeping the hash where the row also holds the raw value, and records a recommendation per table and five owner questions (Refs #1663). Documents only: no code, schema or data changes.
