---
"awcms": patch
---

chore(release): ten tags from before the rebuild are gone, and `version:check` no longer exempts four of them

- `LEGACY_UNPREFIXED_TAGS` now holds only `2.9.9` and `2.12.0`.
- A clone from before 24 December 2026 still has the removed tags. There, `version:check` fails for `3.0.0`, `3.1.0`, `4.3.1` and `4.5.0` until they are removed with `git tag -d`.
