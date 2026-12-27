---
"awcms": patch
---

fix(auth, ui, database): steadier answers when a tenant is unknown or the database cannot do the work.

- On the invitation, password recovery and registration routes, a tenant id that does not exist gets the same answer as a known tenant with an unknown token or address (was 500). The event is logged, because there is no tenant to audit it under.
- `POST /api/v1/auth/register` and `POST /api/v1/newsletter/subscribe` answer at a fixed step of 500 ms, outside the transaction.
- `/admin/*` answers 503 with `Retry-After` when the session cannot be looked up, instead of redirecting to `/login`. An absent or expired session still goes to `/login`.
- A statement timeout, serialization failure, deadlock or lock timeout (SQLSTATE 57014, 40001, 40P01, 55P03) on a request is answered with `503 DATABASE_BUSY` and `Retry-After` (was 500). It still does not count in the circuit breaker.
