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

/**
 * How long the BYTES of a purged registry row are protected from the R2 step of
 * `news-media:reconcile` (Issue #1819, audit HIGH-1). The orphan-in-R2 rule ages
 * an object by its own `lastModified`, and the object of a row purged after 180
 * days is always older than any grace, so without this the bytes would be
 * deleted in the same run. A tombstone records the purge instant; the R2 step
 * refuses a key purged less than this many days ago. Also the floor `sql/870`
 * enforces on `awcms_worker` deleting a tombstone, and the descriptor's window.
 */
export const MEDIA_PURGED_BYTES_GRACE_DAYS = 30;

/** Tombstones swept per statement. */
export const MEDIA_TOMBSTONE_SWEEP_BATCH_LIMIT = 500;

/**
 * The purge step's OWN time budget (audit MEDIUM-2): when it is spent, the step
 * ends `partial` and the R2 reconciliation still runs, so a large tenant base
 * cannot starve the step that deletes bytes. The next run continues.
 */
export const MEDIA_REGISTRY_PURGE_TIME_BUDGET_MS = 5 * 60 * 1000;

/** Per-statement ceilings inside the purge (set with `SET LOCAL`): the document scan, and one delete pass. */
export const MEDIA_REGISTRY_SCAN_STATEMENT_TIMEOUT_MS = 120_000;
export const MEDIA_REGISTRY_PASS_STATEMENT_TIMEOUT_MS = 30_000;

/** Object keys listed in the audit event of one batch (bounded; a key carries a tenant id and a uuid, no person). */
export const MEDIA_REGISTRY_AUDIT_KEY_LIMIT = 50;
