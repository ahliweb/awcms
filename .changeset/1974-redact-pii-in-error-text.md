---
"awcms": patch
---

fix(logging,reporting): error text that is logged or stored no longer carries personal data or server paths (Issue #1974). `redactSecretsInText` now also replaces e-mail addresses, Indonesian phone numbers, NIK (16 digits), NPWP (15 digits and the formatted form) and IPv4 / full IPv6 addresses with `[REDACTED_*]` markers, so every log line and persisted `last_error*` built through `sanitizeErrorForLog` is covered. A new `toPersistedErrorText` (redaction, absolute paths shown as `<path>`, 500-character bound) is used for the report export run `error_message` and the projection rebuild / incremental failure columns, which stored the raw `error.message`. Historical rows are not rewritten.
