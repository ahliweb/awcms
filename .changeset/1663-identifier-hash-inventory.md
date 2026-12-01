---
"awcms": patch
---

docs(profile_identity): ADR-0179 (Accepted 2026-12-02) inventories the 9 tables and 10 columns that hash an email or contact identifier with an unkeyed SHA-256, weighs a keyed hash ring per dataset (dual-read, upgrade on touch) against keeping the hash where the row also holds the raw value, and records a decision per table (the owner accepted all five recommended options; plaintext identifiers go to #1704) (Refs #1663). Documents only: no code, schema or data changes.
