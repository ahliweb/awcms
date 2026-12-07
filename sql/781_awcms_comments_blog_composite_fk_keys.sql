-- Composite tenant-scoped foreign keys, phase 2: comments and blog_content
-- (Issue #1640, step 2 of 3; needs sql/780, validated by sql/782).
--
-- Fifteen keys between tenant-scoped tables of ONE module each. Each gains a
-- twin `(tenant_id, col) -> parent (tenant_id, id)` so the database, not only
-- the application, refuses a row that names another tenant's parent.
--
--   child.col -> parent
--   awcms_comments_comments.parent_id -> awcms_comments_comments
--   awcms_comments_comments.thread_id -> awcms_comments_threads
--   awcms_comments_moderation_events.comment_id -> awcms_comments_comments
--   awcms_comments_reply_subscriptions.comment_id -> awcms_comments_comments
--   awcms_comments_reply_subscriptions.thread_id -> awcms_comments_threads
--   awcms_comments_reports.comment_id -> awcms_comments_comments
--   awcms_blog_ad_placements.ad_id -> awcms_blog_ads
--   awcms_blog_menu_items.menu_id -> awcms_blog_menus
--   awcms_blog_menu_items.parent_item_id -> awcms_blog_menu_items
--   awcms_blog_pages.parent_page_id -> awcms_blog_pages
--   awcms_blog_post_institutions.institution_id -> awcms_blog_institutions
--   awcms_blog_post_institutions.post_id -> awcms_blog_posts
--   awcms_blog_post_terms.post_id -> awcms_blog_posts
--   awcms_blog_post_terms.term_id -> awcms_blog_terms
--   awcms_blog_terms.parent_id -> awcms_blog_terms
--
-- The ON DELETE action of every existing single-column key is NO ACTION (none
-- of them cascades or nulls), and the new keys copy it. A NULL reference column
-- is not checked (MATCH SIMPLE), so the nullable ones (the four self-references and
-- awcms_comments_reply_subscriptions.comment_id) keep their "no parent" meaning.
-- Four keys are self-references (a row and its parent live in one table:
-- the four parent_* columns); they reference the `UNIQUE (tenant_id, id)` of the
-- same table that sql/780 adds.
--
-- The single-column keys are NOT dropped here. They stay for one release as the
-- fallback (Issue #1640 plan); dropping them is a follow-up migration after
-- this one has shipped.
--
-- ## Supporting indexes
--
-- No new index is added: every child column already has an index that leads
-- with the column or with `(tenant_id, column)` (verified against the migrated
-- catalog; `tests/integration/tenant-scoped-composite-fk-phase2.integration.test.ts`
-- pins it). That is the lookup PostgreSQL runs when a parent row is deleted or
-- re-keyed, so a second index per key would only add write cost.
--
-- ## Locks
--
-- Every key is added NOT VALID, so there is no table scan: each takes SHARE ROW
-- EXCLUSIVE on the child and the parent for a catalog change only, and from this
-- point new and updated child rows are checked. The locks are held until the end
-- of this file's transaction (the runner wraps the file), bounded by the
-- runner's `lock_timeout` (5s); a timeout rolls the whole file back. Tables
-- locked: the nine parents of sql/780 plus the six children that are not
-- parents (awcms_comments_moderation_events, awcms_comments_reply_subscriptions,
-- awcms_comments_reports, awcms_blog_ad_placements, awcms_blog_post_institutions
-- and awcms_blog_post_terms). The expensive part, checking existing rows, is
-- deliberately left to sql/782 so that its lighter lock is not stacked on these.
--
-- ## Rollback
--
-- Forward-only by repo rule. To undo this step by hand, drop the fifteen
-- constraints named below (the single-column keys are still in place, so
-- nothing is left unprotected against a missing parent). Do this BEFORE
-- dropping a sql/780 parent key.
ALTER TABLE awcms_comments_comments
  ADD CONSTRAINT awcms_comments_comments_parent_tenant_fk
  FOREIGN KEY (tenant_id, parent_id)
  REFERENCES awcms_comments_comments (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_comments_comments
  ADD CONSTRAINT awcms_comments_comments_thread_tenant_fk
  FOREIGN KEY (tenant_id, thread_id)
  REFERENCES awcms_comments_threads (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_comments_moderation_events
  ADD CONSTRAINT awcms_comments_moderation_events_comment_tenant_fk
  FOREIGN KEY (tenant_id, comment_id)
  REFERENCES awcms_comments_comments (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_comments_reply_subscriptions
  ADD CONSTRAINT awcms_comments_reply_subscriptions_comment_tenant_fk
  FOREIGN KEY (tenant_id, comment_id)
  REFERENCES awcms_comments_comments (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_comments_reply_subscriptions
  ADD CONSTRAINT awcms_comments_reply_subscriptions_thread_tenant_fk
  FOREIGN KEY (tenant_id, thread_id)
  REFERENCES awcms_comments_threads (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_comments_reports
  ADD CONSTRAINT awcms_comments_reports_comment_tenant_fk
  FOREIGN KEY (tenant_id, comment_id)
  REFERENCES awcms_comments_comments (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_blog_ad_placements
  ADD CONSTRAINT awcms_blog_ad_placements_ad_tenant_fk
  FOREIGN KEY (tenant_id, ad_id)
  REFERENCES awcms_blog_ads (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_blog_menu_items
  ADD CONSTRAINT awcms_blog_menu_items_menu_tenant_fk
  FOREIGN KEY (tenant_id, menu_id)
  REFERENCES awcms_blog_menus (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_blog_menu_items
  ADD CONSTRAINT awcms_blog_menu_items_parent_tenant_fk
  FOREIGN KEY (tenant_id, parent_item_id)
  REFERENCES awcms_blog_menu_items (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_blog_pages
  ADD CONSTRAINT awcms_blog_pages_parent_tenant_fk
  FOREIGN KEY (tenant_id, parent_page_id)
  REFERENCES awcms_blog_pages (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_blog_post_institutions
  ADD CONSTRAINT awcms_blog_post_institutions_institution_tenant_fk
  FOREIGN KEY (tenant_id, institution_id)
  REFERENCES awcms_blog_institutions (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_blog_post_institutions
  ADD CONSTRAINT awcms_blog_post_institutions_post_tenant_fk
  FOREIGN KEY (tenant_id, post_id)
  REFERENCES awcms_blog_posts (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_blog_post_terms
  ADD CONSTRAINT awcms_blog_post_terms_post_tenant_fk
  FOREIGN KEY (tenant_id, post_id)
  REFERENCES awcms_blog_posts (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_blog_post_terms
  ADD CONSTRAINT awcms_blog_post_terms_term_tenant_fk
  FOREIGN KEY (tenant_id, term_id)
  REFERENCES awcms_blog_terms (tenant_id, id)
  NOT VALID;

ALTER TABLE awcms_blog_terms
  ADD CONSTRAINT awcms_blog_terms_parent_tenant_fk
  FOREIGN KEY (tenant_id, parent_id)
  REFERENCES awcms_blog_terms (tenant_id, id)
  NOT VALID;
