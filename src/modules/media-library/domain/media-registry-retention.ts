/**
 * Retention of SOFT-DELETED media registry rows (Issue #1819, from the finding
 * of #1691; owner decision of 7 December 2026, "Purge otomatis 180 hari").
 *
 * A row of `awcms_news_media_objects` that was soft-deleted (`media.delete`) and
 * is no longer referenced is hard-deleted this many days after `deleted_at`.
 * Rows that were never deleted have no clock: the registry row follows its
 * object (#1691).
 *
 * This is also the floor `sql/870` enforces on `awcms_worker`
 * (`deleted_at < now() - interval '180 days'`, the DATABASE clock). It is a
 * constant on purpose, not a setting: a tenant or an operator who could shorten
 * it would be shortening a window the database refuses to go below, and a longer
 * window is a different owner decision. Changing it is a migration AND an edit
 * here, which `tests/media-registry-retention.test.ts` pins.
 */
export const MEDIA_REGISTRY_RETENTION_DAYS = 180;

/** Rows hard-deleted per statement (one bounded pass per tenant per loop). */
export const MEDIA_REGISTRY_PURGE_BATCH_LIMIT = 200;
