---
"awcms": patch
---

fix(email): the Mailketing v1 adapter sends through `ssrfSafeFetch` (Issue #1987, D-SEC-01) instead of a bare `fetch`. A redirect is refused rather than followed (the form body carries the API token), a response over 64 KiB is refused, `EMAIL_SEND_TIMEOUT_MS` aborts the connection (the former `Promise.race` left it open), and a private, loopback or link-local `EMAIL_MAILKETING_API_BASE_URL` is refused. The health check shares the same path. A deployment that points the base URL at a local fake server for tests or development lists that host in `AUTH_SSO_ALLOW_INSECURE_HOSTS`, as for the other guarded adapters. New `tests/outbound-fetch-gate.test.ts` fails on a new bare `fetch(` under `src/modules/**` and `scripts/**`; the existing calls are registered with a date and reason.
