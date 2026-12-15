import { ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { listStoredVerdicts } from "../../../../../../modules/inventory/application/inventory-reconciliation-verdicts";
import { INVENTORY_GUARDS } from "../../../../../../modules/inventory/domain/inventory-permissions";

/**
 * `GET /api/v1/inventory/balances/reconciliation/verdicts` — the LATEST STORED
 * result of the scheduled, sliced reconciliation (`inventory:balances:reconcile`,
 * Issue #2098), one entry per stock location, stalest first. Read-only, and
 * gated by the same permission as the live reconciliation.
 *
 * A verdict is "as of the last run", not "now": every entry carries `checkedAt`
 * and `ageSeconds` (database clock), and a location the job has not reached yet
 * is `never_verified`, never `consistent`. The cheap, always-current alternative
 * for one location is `GET .../balances/reconciliation?locationId=`.
 */
export const GET = defineTenantRoute({
  workClass: "reporting",
  authorize: INVENTORY_GUARDS.balances.reconcile,
  handler: async ({ tx, tenantId }) =>
    ok(await listStoredVerdicts(tx, tenantId))
});
