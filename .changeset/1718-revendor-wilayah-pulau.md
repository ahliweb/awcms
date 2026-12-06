---
"awcms": patch
---

chore(idn_admin_regions): the vendored `db/wilayah_pulau.sql` is refreshed to upstream `cahyadsn/wilayah` commit `a84e332c9c` (Kepmendagri 300.2.2-2430/2025 island revision, Issue #1718). `manifest.json` and `checksums.sha256` are updated; `db/wilayah.sql` (the only imported file), `wilayah_penduduk.sql` and `wilayah_luas.sql` are unchanged and byte-identical at that commit. No runtime change (`importedBy: null`).
