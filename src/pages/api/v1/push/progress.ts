import { ok } from "../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import {
  PUSH_PROGRESS_GUARD,
  readPushProgressSnapshot
} from "../../../../modules/push-delivery/application/push-delivery-progress";

/**
 * `GET /api/v1/push/progress` (Issue #1597, ADR-0178) — the REST snapshot of the
 * tenant's push delivery progress: counts per status over the last seven days,
 * the 20 most recently changed messages (id, status, when) and the cursor a
 * stream resumes from.
 *
 * It is the page's state with no stream at all, the polling fallback, and what
 * a client re-fetches on `snapshot-required` (ADR-0154 section 1.3, R11). The
 * stream (`./progress/stream`) carries the same projection under the same
 * permission, so a frame never shows anything this read would not (R6).
 *
 * Requires `push_delivery.progress.read`. Nothing identifying is returned: no
 * subscription, endpoint or token, no recipient, no title, body, target path,
 * provider name or error text.
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: PUSH_PROGRESS_GUARD,
  handler: async (context) =>
    ok(
      await readPushProgressSnapshot(
        {
          tx: context.tx,
          tenantId: context.tenantId,
          auth: context.auth,
          tokenHash: context.tokenHash,
          request: context.request,
          clientAddress: context.clientAddress,
          now: context.now
        },
        20
      )
    )
});
