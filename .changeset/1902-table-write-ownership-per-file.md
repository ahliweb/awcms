---
"awcms": patch
---

test(table-write-ownership): tooling exceptions of `modules:table-writes:check` are per FILE, not per table (Issue #1902, F4 of #1837). Each of the 89 tooling entries now names the one exact script that may write the table (no glob or directory) plus its reason; a new script writing `awcms_sessions` or any other table with a tooling exception turns the gate red. An entry whose file is missing, no longer writes the table, is not an exact path or is not needed (no module writes the table) is red as well. Three unneeded entries (`awcms_passkey_challenges`, `awcms_abac_policy_versions`, `awcms_profile_entity_links`) were removed. Gate and tests only; no runtime change.
