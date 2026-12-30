import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import { fail, ok } from "../../../../modules/_shared/api-response";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../lib/security/request-body-limit";
import { validateDeleteReasonRequestBody } from "../../../../modules/profile-identity/domain/lifecycle-validation";
import {
  fetchPartyById,
  softDeleteParty,
  updateParty
} from "../../../../modules/profile-identity/application/party-directory";
import { toPartyMaskedAdminDTO } from "../../../../modules/profile-identity/domain/projection";
import { validateUpdatePartyInput } from "../../../../modules/profile-identity/domain/party-validation";

const READ_GUARD = {
  moduleKey: "profile_identity",
  activityCode: "profile_management",
  action: "read" as const
};
const UPDATE_GUARD = {
  moduleKey: "profile_identity",
  activityCode: "profile_management",
  action: "update" as const
};
const DELETE_GUARD = {
  moduleKey: "profile_identity",
  activityCode: "profile_management",
  action: "delete" as const
};

export const GET = defineTenantRoute<{ profileId: string }>({
  workClass: "interactive",
  authorize: READ_GUARD,
  prepare: ({ params }) => {
    const profileId = params.id;
    if (!profileId)
      return fail(400, "VALIDATION_ERROR", "Profile id is required.");

    return { profileId };
  },
  handler: async ({ tx, tenantId, prepared }) => {
    const { profileId } = prepared;

    const record = await fetchPartyById(tx, tenantId, profileId);
    if (!record) return fail(404, "RESOURCE_NOT_FOUND", "Profile not found.");

    return ok(toPartyMaskedAdminDTO(record));
  }
});

type UpdatePrepared = {
  profileId: string;
  validation: ReturnType<typeof validateUpdatePartyInput>;
};

export const PATCH = defineTenantRoute<UpdatePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: UPDATE_GUARD,
  prepare: async ({ request, params }) => {
    const profileId = params.id;
    if (!profileId)
      return fail(400, "VALIDATION_ERROR", "Profile id is required.");

    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return { profileId, validation: validateUpdatePartyInput(bodyRead.value) };
  },
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { profileId, validation } = prepared;
    const correlationId = locals.correlationId;

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Profile update input is invalid.",
        {},
        validation.errors
      );
    }

    const record = await updateParty(
      tx,
      tenantId,
      auth.context.tenantUserId,
      profileId,
      validation.value,
      correlationId
    );
    if (!record) return fail(404, "RESOURCE_NOT_FOUND", "Profile not found.");

    return ok(toPartyMaskedAdminDTO(record));
  }
});

type DeletePrepared = {
  profileId: string;
  validation: ReturnType<typeof validateDeleteReasonRequestBody>;
};

export const DELETE = defineTenantRoute<DeletePrepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: DELETE_GUARD,
  prepare: async ({ request, params }) => {
    const profileId = params.id;
    if (!profileId)
      return fail(400, "VALIDATION_ERROR", "Profile id is required.");

    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return {
      profileId,
      validation: validateDeleteReasonRequestBody(bodyRead.value)
    };
  },
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { profileId, validation } = prepared;
    const correlationId = locals.correlationId;

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Delete reason input is invalid.",
        {},
        validation.errors
      );
    }

    const deleted = await softDeleteParty(
      tx,
      tenantId,
      auth.context.tenantUserId,
      profileId,
      validation.value.reason,
      correlationId
    );
    if (!deleted) return fail(404, "RESOURCE_NOT_FOUND", "Profile not found.");

    return ok({ id: profileId, status: "deleted" });
  }
});
