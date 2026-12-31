import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { fail, ok } from "../../../../../modules/_shared/api-response";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import {
  addIdentifierToProfile,
  DuplicateIdentifierError,
  IdentifierProtectionUnconfiguredError
} from "../../../../../modules/profile-identity/application/identifier-directory";
import { validateAddIdentifierInput } from "../../../../../modules/profile-identity/domain/identifier-validation";

const CREATE_GUARD = {
  moduleKey: "profile_identity",
  activityCode: "profile_management",
  action: "create" as const
};

type Prepared = {
  profileId: string;
  validation: ReturnType<typeof validateAddIdentifierInput>;
};

export const POST = defineTenantRoute<Prepared>({
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: CREATE_GUARD,
  prepare: async ({ request, params }) => {
    const profileId = params.id;
    if (!profileId)
      return fail(400, "VALIDATION_ERROR", "Profile id is required.");

    const bodyRead = await readJsonBody(request);
    if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

    return {
      profileId,
      validation: validateAddIdentifierInput(bodyRead.value)
    };
  },
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { profileId, validation } = prepared;
    const correlationId = locals.correlationId;

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Identifier input is invalid.",
        {},
        validation.errors
      );
    }

    try {
      const record = await addIdentifierToProfile(
        tx,
        tenantId,
        auth.context.tenantUserId,
        profileId,
        validation.value,
        correlationId
      );
      if (!record) return fail(404, "RESOURCE_NOT_FOUND", "Profile not found.");

      return ok(record);
    } catch (error) {
      // Caught inside the tenant transaction, deliberately: a
      // `DuplicateIdentifierError` escaping the callback is not a
      // `Bun.SQL.PostgresError`, so `tenant-context.ts`'s client-input
      // carve-out would not recognize it and a burst of duplicate submits would
      // count against the shared database circuit breaker. tx-swallow-ok: `addIdentifierToProfile` runs its INSERT
      // in a savepoint, so the unique violation was rolled back to it and this
      // transaction is still valid (Issue #1099); we only translate and return.
      if (error instanceof DuplicateIdentifierError) {
        return fail(409, "IDENTIFIER_ALREADY_EXISTS", error.message);
      }

      // ADR-0182: a NIK or NPWP is refused, never stored in clear, when the
      // protection key rings are not configured. Thrown before any statement,
      // so the transaction is still valid. One uniform body, no ring or type.
      if (error instanceof IdentifierProtectionUnconfiguredError) {
        return fail(503, "IDENTIFIER_PROTECTION_UNCONFIGURED", error.message);
      }

      throw error;
    }
  }
});
