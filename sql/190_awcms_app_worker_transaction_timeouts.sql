-- db roles -- bound a hanging transaction of the two primary runtime roles at
-- the database, not only per statement (Issue #1975).
--
-- ## The gap
--
-- `statement_timeout` ends one STATEMENT. It says nothing about a transaction
-- that opened, ran a fast statement, and then sat there: waiting on external
-- I/O inside the transaction, or simply abandoned after the client went away.
-- Such a transaction keeps a pool slot, the row locks it took and its
-- work-class slot for as long as the process lives.
--
-- Three roles already carry their own bound -- `awcms_social_dispatch`
-- (sql/428), `awcms_telegram_engagement_dispatch` (sql/437) and
-- `awcms_social_token` (sql/479) -- because each can take `FOR UPDATE` on a row
-- an operator may need. `awcms_app` and `awcms_worker`, which take far more
-- locks than any of them, carried none: `rolconfig` held only
-- `app.current_tenant_id` (sql/019, sql/022).
--
-- ## The values, and why they are not the per-statement budget
--
-- `transaction_timeout` here is a BACKSTOP against a transaction that will
-- never finish, not a latency target. Latency is controlled per statement by
-- the client (`DATABASE_STATEMENT_TIMEOUT_MS`, 15s by default, applied as a
-- startup parameter on every pooled connection, which takes precedence over
-- the role-wide default below). So the bound is set comfortably above every
-- legitimate transaction rather than close to the expected one: a backstop that
-- trips on healthy work is a new outage, not a fix.
--
--   * `awcms_app`: idle 30s, transaction 120s, statement 60s. A web request
--     runs several statements; 120s is far longer than any of them and far
--     shorter than forever.
--   * `awcms_worker`: idle 30s, transaction 600s, statement 300s. Batch jobs
--     legitimately run long single statements (retention sweeps, rekey
--     batches), so both bounds are wider.
--
-- The `statement_timeout` lines are a FLOOR for sessions that do not set their
-- own -- an operator's `psql` as the role, or a path that connects without the
-- client's startup parameter. They do not change the app's effective 15s,
-- which the startup packet still wins (Issue #1975 leaves the per-statement
-- budget alone by design).
--
-- ## PostgreSQL version
--
-- `transaction_timeout` is PostgreSQL 17+. No fallback is built here, and none
-- is owed: sql/428 has set this same parameter unguarded since it was applied,
-- so a server without it could never have reached this migration. CI runs
-- `postgres:18.7`.
--
-- `ALTER ROLE ... SET` is read when a session LOGS IN as the role, not on
-- `SET ROLE`. Both roles are shipped NOLOGIN and are given LOGIN by the
-- operator (sql/019, sql/022), and the runtime connects as the role itself, so
-- the settings apply to exactly the sessions meant.
--
-- `security:readiness` pins all six values and refuses a per-database override
-- that relaxes any of them.
--
-- No explicit BEGIN/COMMIT: the migration runner wraps each file.

ALTER ROLE awcms_app SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE awcms_app SET transaction_timeout = '120s';
ALTER ROLE awcms_app SET statement_timeout = '60s';

ALTER ROLE awcms_worker SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE awcms_worker SET transaction_timeout = '600s';
ALTER ROLE awcms_worker SET statement_timeout = '300s';
