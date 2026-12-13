---
"awcms": patch
---

fix(logging): validate the client-supplied `X-Correlation-ID` (Issue #1959). Only a value matching `^[A-Za-z0-9._:-]{8,64}$` (a UUID qualifies) is accepted and echoed unchanged; anything else (empty, too short or long, control characters such as CR/LF) is replaced by a fresh UUID and never reflected. `recordAuditEvents` also bounds `correlation_id` to 64 characters as a second layer. No migration.
