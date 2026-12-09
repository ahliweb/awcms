---
"awcms": patch
---

hardening(identity-access): one display-name normaliser for every writer of a person's name (Issue #1922). The administrative `PATCH`/`POST /api/v1/profiles` and the invitation `displayName` (create and accept) now use the shared rule (invisible and bidirectional characters removed, a letter or digit required, `@` and lookalikes refused, `400 VALIDATION_ERROR` that never echoes the value). The public byline (ADR-0109) drops bidirectional and invisible characters and refuses email-shaped values (`name@domain.tld`, including fullwidth lookalikes) while still allowing a handle such as `@budi`; `null`/empty still clears it. Existing profile or invitation names containing `@` are untouched until edited. The pure rule moved to `src/modules/_shared/display-name-normalizer.ts`, with the old exports kept.
