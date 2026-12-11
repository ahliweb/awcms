---
"awcms": patch
---

fix(visitor-analytics): `sanitizePath` now keeps only an allow-list of query parameters (`page`, `lang`, `utm_*`; values up to 100 characters) instead of dropping a deny-list of 11 names, and `isTrackablePath` refuses authentication pages (`/login`, `/register`, `/forgot-password`, `/reset-password`, `/accept-invitation`, with or without a locale prefix). Documented in `docs/awcms/visitor-analytics.md` and `.id.md`.
