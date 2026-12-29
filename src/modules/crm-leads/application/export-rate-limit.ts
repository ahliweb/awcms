/**
 * The per-principal request budget of the lead CSV export
 * (`GET /api/v1/crm-leads/leads/export`, Issue #1675), `429` with
 * `Retry-After`.
 *
 * One export carries up to 5,000 leads, and repeating it with different filters
 * reaches further, so the row cap alone does not bound how fast a contact list
 * can be copied out. The budget does; the audit row stays the record of what
 * left. It is a constant, not an environment variable, like
 * `LOOKUP_RATE_LIMIT`: widening it is a reviewed change. It is enforced here and
 * does not depend on `ROUTE_RATE_LIMIT_MODE` (ADR-0193), whose default only
 * reports and does not limit reads.
 *
 * The key is the AUTHENTICATED principal and tenant (both from `auth.context`),
 * never the `x-awcms-tenant-id` header. Charged after authorization, so a denied
 * caller spends nothing, and before the leads are read. A Redis outage falls
 * back to the in-process counter rather than to "no limit"
 * (`onBackendError: "local"`).
 */
import { checkSharedRateLimit } from "../../../lib/security/rate-limit";
import { fail } from "../../_shared/api-response";

export const EXPORT_RATE_LIMIT = {
  maxAttempts: 5,
  windowMs: 60_000
} as const;

/** `null` while the principal has budget left, otherwise the `429` to send. */
export async function exportRateLimit(
  tenantId: string,
  tenantUserId: string
): Promise<Response | null> {
  const budget = await checkSharedRateLimit(
    `crm_leads:export:${tenantId}:${tenantUserId}`,
    { ...EXPORT_RATE_LIMIT },
    Date.now(),
    { onBackendError: "local" }
  );

  return budget.allowed
    ? null
    : fail(
        429,
        "RATE_LIMITED",
        "Too many exports; retry later.",
        {},
        undefined,
        { "retry-after": String(budget.retryAfterSec) }
      );
}
