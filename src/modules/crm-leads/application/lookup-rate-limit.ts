/**
 * The per-principal request budget of the contact lookup
 * (`POST /api/v1/crm-leads/leads/lookup`), `429` with `Retry-After`.
 *
 * A lookup answers "does this contact value belong to a lead of this tenant",
 * so the budget bounds how many values one credential can test per minute; the
 * audit row stays the record of what was asked. It is a constant, not an
 * environment variable, like `MACHINE_INTAKE_RATE_LIMIT`: widening it is a
 * reviewed change.
 *
 * The key is the AUTHENTICATED principal and tenant (both from `auth.context`),
 * never the `x-awcms-tenant-id` header, which is a value the caller chooses and
 * would let one reader pick a fresh bucket per request. Counted after
 * authorization and before any database work, so a refusal costs one limiter
 * call; a Redis outage falls back to the in-process counter rather than to "no
 * limit" (`onBackendError: "local"`).
 */
import { checkSharedRateLimit } from "../../../lib/security/rate-limit";
import { fail } from "../../_shared/api-response";

export const LOOKUP_RATE_LIMIT = {
  maxAttempts: 60,
  windowMs: 60_000
} as const;

/** `null` while the principal has budget left, otherwise the `429` to send. */
export async function lookupRateLimit(
  tenantId: string,
  tenantUserId: string
): Promise<Response | null> {
  const budget = await checkSharedRateLimit(
    `crm_leads:lookup:${tenantId}:${tenantUserId}`,
    { ...LOOKUP_RATE_LIMIT },
    Date.now(),
    { onBackendError: "local" }
  );

  return budget.allowed
    ? null
    : fail(
        429,
        "RATE_LIMITED",
        "Too many lookups; retry later.",
        {},
        undefined,
        { "retry-after": String(budget.retryAfterSec) }
      );
}
