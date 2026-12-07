/**
 * The 30 days of a purged registry row's bytes (Issue #1819, audit HIGH-1).
 * See `sql/870` section 6 and `media-registry-retention.ts`.
 */
import { MEDIA_PURGED_BYTES_GRACE_DAYS } from "../domain/media-registry-retention";

/**
 * `true` when the registry row of this key was purged less than the grace ago.
 * The R2 step asks this immediately before deleting an orphan-in-R2, in the same
 * point lookup it already makes for "is the key tracked". The comparison is on
 * the DATABASE clock.
 */
export async function isObjectKeyPurgedWithinGrace(
  tx: Bun.SQL,
  tenantId: string,
  objectKey: string
): Promise<boolean> {
  const rows = (await tx`
    SELECT 1 AS held
    FROM awcms_news_media_purge_tombstones
    WHERE tenant_id = ${tenantId}
      AND object_key = ${objectKey}
      AND purged_at > now() - make_interval(days => ${MEDIA_PURGED_BYTES_GRACE_DAYS})
    LIMIT 1
  `) as { held: number }[];

  return rows.length > 0;
}
