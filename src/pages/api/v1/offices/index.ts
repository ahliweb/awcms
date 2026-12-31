import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import { created, fail, ok } from "../../../../modules/_shared/api-response";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../lib/security/request-body-limit";
import {
  createOffice,
  DuplicateOfficeCodeError,
  listOffices,
  ParentOfficeNotFoundError
} from "../../../../modules/tenant-admin/application/office-directory";
import { validateCreateOfficeInput } from "../../../../modules/tenant-admin/domain/office-validation";
import { decodeKeysetCursor } from "../../../../modules/_shared/keyset-pagination";

const READ_GUARD = {
  moduleKey: "tenant_admin",
  activityCode: "office_management",
  action: "read" as const
};
const CREATE_GUARD = {
  moduleKey: "tenant_admin",
  activityCode: "office_management",
  action: "create" as const
};

type ListPrepared = { cursor: ReturnType<typeof decodeKeysetCursor> };
type CreatePrepared = {
  validation: ReturnType<typeof validateCreateOfficeInput>;
};

export const GET = defineTenantRoute<ListPrepared>({
  workClass: "interactive",
  authorize: READ_GUARD,
  // A malformed cursor is rejected rather than treated as "no cursor": silently
  // serving page 1 for a corrupt cursor is how paging bugs hide.
  prepare: ({ url }) => {
    const cursorParam = url.searchParams.get("cursor");
    const cursor = cursorParam ? decodeKeysetCursor(cursorParam) : null;

    if (cursorParam && !cursor) {
      return fail(400, "VALIDATION_ERROR", "cursor is malformed.");
    }

    return { cursor };
  },
  handler: async ({ tx, tenantId, prepared }) => {
    const page = await listOffices(tx, tenantId, prepared.cursor);
    return ok({ items: page.items, nextCursor: page.nextCursor });
  }
});

export const POST = defineTenantRoute<CreatePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: CREATE_GUARD,
  // Read and validated before the transaction opens, so a slow client holds no
  // connection. The factory holds a refusal until after the permission answer.
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return { validation: validateCreateOfficeInput(bodyRead.value) };
  },
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { validation } = prepared;
    const correlationId = locals.correlationId;

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Office creation input is invalid.",
        {},
        validation.errors
      );
    }

    try {
      const office = await createOffice(
        tx,
        tenantId,
        auth.context.tenantUserId,
        validation.value,
        correlationId
      );
      return created(office);
    } catch (error) {
      // tx-swallow-ok: The savepoint-guarded write (Issue #1099) rolled the
      // failed statement back to its savepoint, so the transaction is valid
      // and the commit succeeds.
      // Both branches are caught INSIDE the tenant transaction on purpose: neither error
      // is a `Bun.SQL.PostgresError` by the time it gets here, so
      // `tenant-context.ts`'s client-input carve-out (which keys off exactly
      // that instanceof) would not recognise them, and a burst of duplicate
      // submits would count toward the shared database circuit breaker and
      // trip it for everyone.
      //
      // Returning 4xx from in here is only safe because of what has NOT been
      // written. `ParentOfficeNotFoundError` is raised before `createOffice`
      // touches anything, so the commit that the factory performs on this
      // normal return commits nothing. `DuplicateOfficeCodeError` follows a
      // unique violation that `createOffice` ran in a savepoint, so the
      // transaction is still valid and the commit succeeds (Issue #1099).
      if (error instanceof ParentOfficeNotFoundError) {
        return fail(
          400,
          "VALIDATION_ERROR",
          "Office creation input is invalid.",
          {},
          [{ field: "parentOfficeId", message: error.message }]
        );
      }

      if (error instanceof DuplicateOfficeCodeError) {
        return fail(409, "OFFICE_CODE_ALREADY_EXISTS", error.message);
      }

      throw error;
    }
  }
});
