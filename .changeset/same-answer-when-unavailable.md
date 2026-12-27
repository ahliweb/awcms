---
"awcms": patch
---

fix(auth, ui, database): steadier answers when a tenant is unknown or the database cannot do the work.

- On the invitation, password recovery and registration routes, a tenant id that does not exist gets the same status and body as a known tenant with an unknown token or address. The event is logged, because there is no tenant to audit it under.
- `POST /api/v1/auth/register` and `POST /api/v1/newsletter/subscribe` answer at a fixed step of 500 ms, outside the transaction.
- `/admin/*` answers 503 with `Retry-After` when the database is unavailable for the session lookup, instead of redirecting to `/login`. An absent or expired session still goes to `/login`.
- A statement timeout, serialization failure, deadlock or lock timeout (SQLSTATE 57014, 40001, 40P01, 55P03) on a request is answered with `503 DATABASE_BUSY` and `Retry-After`. It still does not count in the circuit breaker, and for 57014 the wait is at least the statement timeout.
- A session cookie is written only after the transaction committed, and a sign-in that is rolled back is still audited as `login_failed`.
- A manual report export whose file is already written no longer answers "try again" when a later step fails.
- Signing out clears both session cookies whatever the database answers; a 503 or 500 still says that the session was not ended on the server.

Refs #2395
