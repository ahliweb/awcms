/**
 * `WebsiteSourcePort` adapter (Issue #1943, capability `website_source` 1.0.0):
 * `website_engagement`'s answer to "does this source exist for this tenant?",
 * asked by `crm_leads` before it stores an intake rule that names the source.
 *
 * A plain read of the module's own table inside the caller's transaction: the
 * tenant filter is explicit AND the RLS policy applies, so another tenant's
 * source is invisible twice over. It reads no secret column (no token hash) and
 * returns one boolean.
 */
import type { WebsiteSourcePort } from "../../_shared/ports/website-source-port";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const websiteSourcePortAdapter: WebsiteSourcePort = {
  async websiteSourceExists(
    tx: Bun.SQL,
    input: { tenantId: string; sourceId: string }
  ): Promise<boolean> {
    if (!UUID_PATTERN.test(input.sourceId)) return false;

    const rows = (await tx`
      SELECT 1 AS present
      FROM awcms_engagement_sources
      WHERE tenant_id = ${input.tenantId} AND id = ${input.sourceId}
        AND deleted_at IS NULL AND status <> 'revoked'
      LIMIT 1
    `) as { present: number }[];

    return rows.length > 0;
  }
};
