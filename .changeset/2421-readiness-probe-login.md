---
"awcms": minor
---

`security:readiness` accepts an optional `SECURITY_READINESS_PROBE_DATABASE_URL`, a privileged login used only for the rolled-back behavioural probes (#2421).

- The command keeps running as the application login. With the variable set, a production run no longer fails only because that login cannot run the probes.
- The login must reach the same database as `DATABASE_URL`. Its URL and password are removed from the report. Never set it for the application or a job.
- Without the variable nothing changes.
