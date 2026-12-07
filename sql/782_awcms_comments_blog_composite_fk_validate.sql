-- Validate the phase-2 composite tenant-scoped foreign keys of the comments and
-- blog_content modules (Issue #1640, step 3 of 3; keys added NOT VALID by
-- sql/781).
--
-- A key added NOT VALID already checks every new and updated child row; this
-- step checks the rows that existed before it. It is a separate file on purpose:
-- the runner holds a file's locks to the end of its transaction, and VALIDATE
-- takes only SHARE UPDATE EXCLUSIVE on the child and ROW SHARE on the parent.
-- Neither blocks reads or writes, so on a live table the slow scan does not stop
-- traffic, as it would if it ran inside sql/781's stronger locks.
--
-- ## If a validation fails
--
-- The statement names the constraint and the failing row. The key stays NOT
-- VALID (still enforcing new writes) and this file rolls back; nothing else is
-- changed. A failure means some child row names a parent of ANOTHER tenant:
-- exactly the corruption the key exists to forbid. Find the rows as the table
-- owner (RLS hides them from the application role): select the child rows whose
-- reference column is not null and for which no parent row has the same id AND
-- the same tenant_id. Decide per row (repair, null the reference where the
-- column is nullable, or remove), then rerun `bun run db:migrate`. Do not drop
-- the key to get past it.
--
-- A `statement_timeout` (15 min, runner default) on a very large table
-- (awcms_comments_comments, awcms_blog_post_terms) is not a data problem: run
-- the failing VALIDATE by hand without the limit, then rerun the migration (the
-- statement is a no-op on an already validated key).
--
-- ## Rollback
--
-- Forward-only by repo rule. VALIDATE has no inverse and needs none: dropping
-- the key (see sql/781) is the rollback of the whole phase.
ALTER TABLE awcms_comments_comments
  VALIDATE CONSTRAINT awcms_comments_comments_parent_tenant_fk;

ALTER TABLE awcms_comments_comments
  VALIDATE CONSTRAINT awcms_comments_comments_thread_tenant_fk;

ALTER TABLE awcms_comments_moderation_events
  VALIDATE CONSTRAINT awcms_comments_moderation_events_comment_tenant_fk;

ALTER TABLE awcms_comments_reply_subscriptions
  VALIDATE CONSTRAINT awcms_comments_reply_subscriptions_comment_tenant_fk;

ALTER TABLE awcms_comments_reply_subscriptions
  VALIDATE CONSTRAINT awcms_comments_reply_subscriptions_thread_tenant_fk;

ALTER TABLE awcms_comments_reports
  VALIDATE CONSTRAINT awcms_comments_reports_comment_tenant_fk;

ALTER TABLE awcms_blog_ad_placements
  VALIDATE CONSTRAINT awcms_blog_ad_placements_ad_tenant_fk;

ALTER TABLE awcms_blog_menu_items
  VALIDATE CONSTRAINT awcms_blog_menu_items_menu_tenant_fk;

ALTER TABLE awcms_blog_menu_items
  VALIDATE CONSTRAINT awcms_blog_menu_items_parent_tenant_fk;

ALTER TABLE awcms_blog_pages
  VALIDATE CONSTRAINT awcms_blog_pages_parent_tenant_fk;

ALTER TABLE awcms_blog_post_institutions
  VALIDATE CONSTRAINT awcms_blog_post_institutions_institution_tenant_fk;

ALTER TABLE awcms_blog_post_institutions
  VALIDATE CONSTRAINT awcms_blog_post_institutions_post_tenant_fk;

ALTER TABLE awcms_blog_post_terms
  VALIDATE CONSTRAINT awcms_blog_post_terms_post_tenant_fk;

ALTER TABLE awcms_blog_post_terms
  VALIDATE CONSTRAINT awcms_blog_post_terms_term_tenant_fk;

ALTER TABLE awcms_blog_terms
  VALIDATE CONSTRAINT awcms_blog_terms_parent_tenant_fk;
