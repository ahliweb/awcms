import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { fail, ok } from "../../../../../modules/_shared/api-response";
import {
  DuplicateOfficeCodeError,
  restoreOffice
} from "../../../../../modules/tenant-admin/application/office-directory";

/**
 * Restore reuses the `office_management.update` permission rather than a
 * dedicated `restore` action: the activity has no `restore` permission to gate
 * on, and un-deleting is an edit of a record's lifecycle state — the same
 * authority that may change an office may bring one back. The endpoint guard is
 * the authority; the admin page mirrors this by gating its restore control on
 * `.update`.
 */
const RESTORE_GUARD = {
  moduleKey: "tenant_admin",
  activityCode: "office_management",
  action: "update" as const
};

/**
 * `POST /api/v1/offices/{id}/restore` — un-soft-deletes an office. 404 when the
 * id is not currently soft-deleted (idempotent-safe: a repeat restore is a 404,
 * never a duplicate). 409 when a live office has since taken the same code — the
 * partial unique index blocks the restore and the caller must resolve the clash.
 */
export const POST = defineTenantRoute<{ officeId: string }>({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: RESTORE_GUARD,
  prepare: ({ params }) => {
    const officeId = params.id;
    if (!officeId)
      return fail(400, "VALIDATION_ERROR", "Office id is required.");

    return { officeId };
  },
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { officeId } = prepared;
    const correlationId = locals.correlationId;

    try {
      const office = await restoreOffice(
        tx,
        tenantId,
        auth.context.tenantUserId,
        officeId,
        correlationId
      );

      if (!office) {
        return fail(
          404,
          "RESOURCE_NOT_FOUND",
          "Office not found or not currently soft-deleted."
        );
      }

      return ok(office);
    } catch (error) {
      // tx-swallow-ok: The savepoint-guarded write (Issue #1099) rolled the
      // failed statement back to its savepoint, so the transaction is valid
      // and the commit succeeds.
      // A `DuplicateOfficeCodeError` follows a unique violation that
      // `restoreOffice` ran in a savepoint, so the transaction is still valid
      // and the commit succeeds. Caught inside the tenant transaction so the
      // burst does not count toward the shared circuit breaker (same reasoning
      // as the create route).
      if (error instanceof DuplicateOfficeCodeError) {
        return fail(409, "OFFICE_CODE_ALREADY_EXISTS", error.message);
      }

      throw error;
    }
  }
});
