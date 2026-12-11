---
"awcms": patch
---

fix(database): the shared database circuit breaker now counts only infrastructure failures (Issue #1967). A tenant transaction failure counts toward opening the breaker only when it is a `Bun.SQL.PostgresError` with a SQLSTATE of class `08`, `53`, `57P01`-`57P03` or `58`, or a Bun-raised connection error (`ERR_POSTGRES_CONNECTION*`, idle/lifetime timeout, TLS, authentication). Query timeouts (`57014`), deadlocks and serialization failures (`40*`), lock timeouts (`55P03`) and exceptions thrown by a handler no longer count, so repeated slow queries or a handler bug on one tenant cannot make the whole instance answer `503 DATABASE_BUSY` to other tenants. Excluded failures are logged as `database.non_infrastructure_error_excluded`. The threshold and open duration are unchanged.
