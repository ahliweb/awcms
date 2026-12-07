-- Composite-key parents for the phase-2 tenant-scoped foreign keys of the
-- comments and blog_content modules (Issue #1640, step 1 of 3; sql/781 adds
-- the child keys, sql/782 validates them). Phase 1 is sql/540-542.
--
-- Additive and forward-only. Nine parent tables gain `UNIQUE (tenant_id, id)`
-- so a child key `(tenant_id, col) -> parent (tenant_id, id)` has something to
-- reference. `id` is already the primary key, so the new key can never be
-- violated by existing rows: building it cannot fail on data.
--
--   comments:  awcms_comments_comments, awcms_comments_threads
--   blog:      awcms_blog_ads, awcms_blog_institutions, awcms_blog_menu_items,
--              awcms_blog_menus, awcms_blog_pages, awcms_blog_posts,
--              awcms_blog_terms
--
-- ## Locks (read this before running on a live database)
--
-- The runner wraps each file in one transaction, so `CREATE INDEX CONCURRENTLY`
-- is unavailable (it cannot run inside a transaction block). Each parent is done
-- in two steps instead of a bare unique constraint, which would build the index
-- under ACCESS EXCLUSIVE and block reads for the whole build:
--
--   1. `CREATE UNIQUE INDEX`: SHARE lock. Reads keep working, writes to that
--      parent wait while the index builds (a scan of one table).
--   2. `ADD CONSTRAINT ... UNIQUE USING INDEX`: ACCESS EXCLUSIVE, but only for
--      the catalog change; no scan, no build.
--
-- Both locks are held to the end of the file's transaction, so the runner's
-- `lock_timeout` (5s) bounds how long we wait for each table and a timeout rolls
-- the whole file back, leaving nothing half-applied. Tables locked, in order:
-- the nine above. Run in a quiet window on a large production database; the
-- build time follows the row count of the largest, awcms_comments_comments or
-- awcms_blog_posts.
--
-- ## Rollback
--
-- Forward-only by repo rule (applied migrations are immutable). To undo this
-- step by hand, AFTER undoing sql/781 (a child key depends on these), drop the
-- constraint `<parent>_tenant_id_key` from each of the nine parents. It is a
-- pure addition; leaving it in place is harmless.
CREATE UNIQUE INDEX awcms_comments_comments_tenant_id_key
  ON awcms_comments_comments (tenant_id, id);

CREATE UNIQUE INDEX awcms_comments_threads_tenant_id_key
  ON awcms_comments_threads (tenant_id, id);

CREATE UNIQUE INDEX awcms_blog_ads_tenant_id_key
  ON awcms_blog_ads (tenant_id, id);

CREATE UNIQUE INDEX awcms_blog_institutions_tenant_id_key
  ON awcms_blog_institutions (tenant_id, id);

CREATE UNIQUE INDEX awcms_blog_menu_items_tenant_id_key
  ON awcms_blog_menu_items (tenant_id, id);

CREATE UNIQUE INDEX awcms_blog_menus_tenant_id_key
  ON awcms_blog_menus (tenant_id, id);

CREATE UNIQUE INDEX awcms_blog_pages_tenant_id_key
  ON awcms_blog_pages (tenant_id, id);

CREATE UNIQUE INDEX awcms_blog_posts_tenant_id_key
  ON awcms_blog_posts (tenant_id, id);

CREATE UNIQUE INDEX awcms_blog_terms_tenant_id_key
  ON awcms_blog_terms (tenant_id, id);

ALTER TABLE awcms_comments_comments
  ADD CONSTRAINT awcms_comments_comments_tenant_id_key
  UNIQUE USING INDEX awcms_comments_comments_tenant_id_key;

ALTER TABLE awcms_comments_threads
  ADD CONSTRAINT awcms_comments_threads_tenant_id_key
  UNIQUE USING INDEX awcms_comments_threads_tenant_id_key;

ALTER TABLE awcms_blog_ads
  ADD CONSTRAINT awcms_blog_ads_tenant_id_key
  UNIQUE USING INDEX awcms_blog_ads_tenant_id_key;

ALTER TABLE awcms_blog_institutions
  ADD CONSTRAINT awcms_blog_institutions_tenant_id_key
  UNIQUE USING INDEX awcms_blog_institutions_tenant_id_key;

ALTER TABLE awcms_blog_menu_items
  ADD CONSTRAINT awcms_blog_menu_items_tenant_id_key
  UNIQUE USING INDEX awcms_blog_menu_items_tenant_id_key;

ALTER TABLE awcms_blog_menus
  ADD CONSTRAINT awcms_blog_menus_tenant_id_key
  UNIQUE USING INDEX awcms_blog_menus_tenant_id_key;

ALTER TABLE awcms_blog_pages
  ADD CONSTRAINT awcms_blog_pages_tenant_id_key
  UNIQUE USING INDEX awcms_blog_pages_tenant_id_key;

ALTER TABLE awcms_blog_posts
  ADD CONSTRAINT awcms_blog_posts_tenant_id_key
  UNIQUE USING INDEX awcms_blog_posts_tenant_id_key;

ALTER TABLE awcms_blog_terms
  ADD CONSTRAINT awcms_blog_terms_tenant_id_key
  UNIQUE USING INDEX awcms_blog_terms_tenant_id_key;
