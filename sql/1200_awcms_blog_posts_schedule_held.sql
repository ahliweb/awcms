-- Issue #2428 — remember that a scheduled article was held back, and why.
--
-- `blog:publish:scheduled` leaves an article that the content quality checklist
-- refuses as `scheduled`. Nothing recorded the refusal, so every run took the
-- same oldest articles first: a full batch of them stopped every later article,
-- and each run wrote their audit entries again.
--
-- A refusal belongs to ONE version of the article. `schedule_held_version` is
-- the `version` that was judged, so a refusal ends by itself when the article is
-- edited, published or scheduled again, and no other write has to clear it. The
-- job never changes `version` or `updated_at` when it records a refusal: an
-- editor who has the article open can still save.
--
-- `schedule_held_rules` takes rule codes only. The check keeps text of the
-- article out of it.
--
-- No index: the job reads these columns for rows it already finds through
-- `awcms_blog_posts_scheduled_due_idx` (sql/035). No grant: `awcms_worker` holds
-- SELECT and UPDATE on the whole table (sql/035).
--
-- Lock: the runner applies a file in one transaction, so the table is locked
-- for readers and writers until the check has read every row once. No row holds
-- a value yet. `NOT VALID` with `VALIDATE` in the same file would keep the same
-- lock. The runner gives up when it has waited 5 seconds for the lock; run it
-- again then.
--
-- Order of a deployment: code older than this migration ignores the columns.
-- Newer code that runs before it publishes nothing on schedule, because the
-- query of the job fails; the next run after the migration publishes what is
-- due. Withdrawing articles on schedule is a separate step and goes on.

ALTER TABLE awcms_blog_posts
  ADD COLUMN IF NOT EXISTS schedule_held_at timestamptz,
  ADD COLUMN IF NOT EXISTS schedule_held_version integer,
  ADD COLUMN IF NOT EXISTS schedule_held_rules text[];

ALTER TABLE awcms_blog_posts
  DROP CONSTRAINT IF EXISTS awcms_blog_posts_schedule_held_check;

ALTER TABLE awcms_blog_posts
  ADD CONSTRAINT awcms_blog_posts_schedule_held_check
    CHECK (
      num_nonnulls(schedule_held_at, schedule_held_version, schedule_held_rules) = 0
      OR (
        num_nonnulls(schedule_held_at, schedule_held_version, schedule_held_rules) = 3
        AND array_to_string(schedule_held_rules, ',', '?')
          ~ '^[a-z0-9_]{1,64}(,[a-z0-9_]{1,64}){0,31}$'
      )
    );

COMMENT ON COLUMN awcms_blog_posts.schedule_held_at IS
  'Issue #2428 — when blog:publish:scheduled last refused this article. The oldest is checked again first.';
COMMENT ON COLUMN awcms_blog_posts.schedule_held_version IS
  'Issue #2428 — the version that was refused. The refusal counts only while it equals version.';
COMMENT ON COLUMN awcms_blog_posts.schedule_held_rules IS
  'Issue #2428 — codes of the checklist rules that refused it. Codes only, never text of the article.';
