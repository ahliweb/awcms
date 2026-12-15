import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  resolveReconciliationScope,
  type ReconciliationScope
} from "../../../../../modules/procurement/application/procurement-reconciliation-range";
import { reconcileDocuments } from "../../../../../modules/procurement/application/procurement-reporting";
import {
  asUuid,
  readDateRange
} from "../../../../../modules/procurement/application/procurement-route-support";
import { PROCUREMENT_GUARDS } from "../../../../../modules/procurement/domain/procurement-permissions";

/**
 * `GET /api/v1/procurement/documents/reconciliation` — read-only proof that
 * every finalised (and reversed) document agrees with the inventory ledger: the
 * right movements, of the right type, at the right location, in the right
 * quantity, under the document's identity — and that no ledger row carries a
 * procurement identity without a document line behind it.
 *
 * Bounded by finalisation date (Issue #1989): `?from=&to=` (YYYY-MM-DD, UTC,
 * inclusive), defaulting to the last 31 days, at most 92 days wide (400
 * otherwise). `?documentId=` scopes it to one document and, without a range,
 * is not bounded by date. Writes nothing.
 */
export const GET = defineTenantRoute<ReconciliationScope>({
  workClass: "reporting",
  prepare: ({ url }) => {
    const raw = url.searchParams.get("documentId");
    let documentId: string | null = null;

    if (raw !== null) {
      const parsed = asUuid(raw);

      if (parsed === null) {
        return fail(400, "VALIDATION_ERROR", "documentId must be a UUID.");
      }

      documentId = parsed;
    }

    const range = readDateRange(url);

    if (range instanceof Response) {
      return range;
    }

    const resolved = resolveReconciliationScope(
      { documentId, from: range.from, to: range.to },
      new Date()
    );

    return resolved.ok
      ? resolved.scope
      : fail(400, "VALIDATION_ERROR", `${resolved.field}: ${resolved.message}`);
  },
  authorize: PROCUREMENT_GUARDS.documents.reconcile,
  handler: async ({ tx, tenantId, prepared }) =>
    ok(await reconcileDocuments(tx, tenantId, prepared))
});
