import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import { fail, ok } from "../../../../modules/_shared/api-response";
import { resolveProfileByIdentifier } from "../../../../modules/profile-identity/application/identifier-directory";
import { validateResolveProfileQuery } from "../../../../modules/profile-identity/domain/identifier-validation";

const READ_GUARD = {
  moduleKey: "profile_identity",
  activityCode: "profile_management",
  action: "read" as const
};

type ValidQuery = Extract<
  ReturnType<typeof validateResolveProfileQuery>,
  { valid: true }
>["value"];

export const GET = defineTenantRoute<{ query: ValidQuery }>({
  workClass: "interactive",
  authorize: READ_GUARD,
  prepare: ({ url }) => {
    const validation = validateResolveProfileQuery({
      type: url.searchParams.get("type"),
      value: url.searchParams.get("value")
    });

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Resolve query is invalid.",
        {},
        validation.errors
      );
    }

    return { query: validation.value };
  },
  handler: async ({ tx, tenantId, prepared }) => {
    const profile = await resolveProfileByIdentifier(
      tx,
      tenantId,
      prepared.query
    );
    return ok({ profile });
  }
});
