---
"awcms": patch
---

ci(keamanan): a Betterleaks pilot runs next to gitleaks in `keamanan.yml` as a separate, non-required, informational job (`keamanan / pilot-betterleaks`). Betterleaks `v1.10.1` (stable, MIT) is downloaded from the official release and its archive and binary SHA256 are verified before execution; active validation is switched off explicitly, values are redacted, and the job summary carries only counts and `file:line`. gitleaks stays the gate; the pilot never blocks a merge. No runtime or product change. Internal cross-portfolio standard DL-122.
