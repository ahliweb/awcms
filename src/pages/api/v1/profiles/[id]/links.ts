import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { fail, ok } from "../../../../../modules/_shared/api-response";
import { fetchPartyById } from "../../../../../modules/profile-identity/application/party-directory";
import { listProfileEntityLinks } from "../../../../../modules/profile-identity/application/identifier-directory";

const READ_GUARD = {
  moduleKey: "profile_identity",
  activityCode: "profile_management",
  action: "read" as const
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

    const profile = await fetchPartyById(tx, tenantId, profileId);
    if (!profile) return fail(404, "RESOURCE_NOT_FOUND", "Profile not found.");

    const items = await listProfileEntityLinks(tx, tenantId, profileId);
    return ok({ items });
  }
});
