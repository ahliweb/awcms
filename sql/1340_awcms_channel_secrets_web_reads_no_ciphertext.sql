-- 1340: the web role no longer reads a channel ciphertext from the table
-- (Issue #2352, ADR-0148 section 5). Second of two releases: sql/1085 added the
-- narrow read of a webhook secret and sql/1086 gave key rotation its own role.
--
-- `awcms_app` held SELECT on `awcms_channel_secrets` at table level (sql/019),
-- bounded by the tenant policy only. It keeps SELECT on every column but
-- `ciphertext`: it still stores, replaces and erases credentials (INSERT,
-- UPDATE and DELETE are untouched; a WHERE clause and `RETURNING version` name
-- granted columns).
--
-- A column added to this table later is NOT readable by `awcms_app` until a
-- migration grants it and `security:readiness` pins it
-- (`CHANNEL_SECRET_APP_SELECT_COLUMNS`).
--
-- The jobs that decrypt log in as their own role. A job on the worker client
-- falls back to `DATABASE_URL` when `WORKER_DATABASE_URL` is empty; with
-- `awcms_app` behind it, `email:dispatch`, `whatsapp:dispatch` and
-- `whatsapp:media:fetch` can no longer open a tenant's channel credential.
--
-- Rollback is a forward migration that grants the table SELECT back.

REVOKE SELECT ON awcms_channel_secrets FROM awcms_app;

GRANT SELECT (
  id, tenant_id, purpose, key_id, version, rotated_at, created_by, created_at,
  updated_at
) ON awcms_channel_secrets TO awcms_app;
