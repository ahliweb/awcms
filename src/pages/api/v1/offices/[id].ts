import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import { fail, ok } from "../../../../modules/_shared/api-response";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../lib/security/request-body-limit";
import {
  fetchOfficeById,
  softDeleteOffice,
  updateOffice
} from "../../../../modules/tenant-admin/application/office-directory";
import {
  validateDeleteOfficeInput,
  validateUpdateOfficeInput
} from "../../../../modules/tenant-admin/domain/office-validation";

const READ_GUARD = {
  moduleKey: "tenant_admin",
  activityCode: "office_management",
  action: "read" as const
};
const UPDATE_GUARD = {
  moduleKey: "tenant_admin",
  activityCode: "office_management",
  action: "update" as const
};
const DELETE_GUARD = {
  moduleKey: "tenant_admin",
  activityCode: "office_management",
  action: "delete" as const
};

export const GET = defineTenantRoute<{ officeId: string }>({
  workClass: "interactive",
  authorize: READ_GUARD,
  prepare: ({ params }) => {
    const officeId = params.id;
    if (!officeId)
      return fail(400, "VALIDATION_ERROR", "Office id is required.");

    return { officeId };
  },
  handler: async ({ tx, tenantId, prepared }) => {
    const { officeId } = prepared;

    const office = await fetchOfficeById(tx, tenantId, officeId);
    if (!office) return fail(404, "RESOURCE_NOT_FOUND", "Office not found.");

    return ok(office);
  }
});

type UpdatePrepared = {
  officeId: string;
  validation: ReturnType<typeof validateUpdateOfficeInput>;
};

export const PATCH = defineTenantRoute<UpdatePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: UPDATE_GUARD,
  prepare: async ({ request, params }) => {
    const officeId = params.id;
    if (!officeId)
      return fail(400, "VALIDATION_ERROR", "Office id is required.");

    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return { officeId, validation: validateUpdateOfficeInput(bodyRead.value) };
  },
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { officeId, validation } = prepared;
    const correlationId = locals.correlationId;

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Office update input is invalid.",
        {},
        validation.errors
      );
    }

    const office = await updateOffice(
      tx,
      tenantId,
      auth.context.tenantUserId,
      officeId,
      validation.value,
      correlationId
    );
    if (!office) return fail(404, "RESOURCE_NOT_FOUND", "Office not found.");

    return ok(office);
  }
});

type DeletePrepared = { officeId: string; reason: string | null };

export const DELETE = defineTenantRoute<DeletePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: DELETE_GUARD,
  prepare: async ({ request, params }) => {
    const officeId = params.id;
    if (!officeId)
      return fail(400, "VALIDATION_ERROR", "Office id is required.");

    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    // Bodyless DELETE is allowed (reason → null); a present-but-blank reason is
    // rejected here rather than stored as "".
    const validation = validateDeleteOfficeInput(bodyRead.value);
    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Office delete input is invalid.",
        {},
        validation.errors
      );
    }

    return { officeId, reason: validation.value.reason };
  },
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { officeId } = prepared;
    const correlationId = locals.correlationId;

    const deleted = await softDeleteOffice(
      tx,
      tenantId,
      auth.context.tenantUserId,
      officeId,
      prepared.reason,
      correlationId
    );
    if (!deleted) return fail(404, "RESOURCE_NOT_FOUND", "Office not found.");

    return ok({ id: officeId, status: "deleted" });
  }
});
