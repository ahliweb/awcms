import { defineTenantRoute } from "../../../../modules/_shared/tenant-route";
import { fail, ok } from "../../../../modules/_shared/api-response";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../lib/security/request-body-limit";
import {
  createParty,
  listParties,
  type ListPartiesOptions
} from "../../../../modules/profile-identity/application/party-directory";
import { toPartyMaskedAdminDTO } from "../../../../modules/profile-identity/domain/projection";
import {
  validateCreatePartyInput,
  type PartyType
} from "../../../../modules/profile-identity/domain/party-validation";

const READ_GUARD = {
  moduleKey: "profile_identity",
  activityCode: "profile_management",
  action: "read" as const
};
const CREATE_GUARD = {
  moduleKey: "profile_identity",
  activityCode: "profile_management",
  action: "create" as const
};
const PARTY_TYPES: readonly PartyType[] = ["person", "organization"];

type ListPrepared = { options: ListPartiesOptions };
type CreatePrepared = {
  validation: ReturnType<typeof validateCreatePartyInput>;
};

export const GET = defineTenantRoute<ListPrepared>({
  workClass: "interactive",
  authorize: READ_GUARD,
  prepare: ({ url }) => {
    const typeParam = url.searchParams.get("type");
    if (typeParam !== null && !PARTY_TYPES.includes(typeParam as PartyType)) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "type must be one of: person, organization."
      );
    }

    const limitParam = url.searchParams.get("limit");
    const limit = limitParam ? Number(limitParam) : undefined;
    if (
      limitParam !== null &&
      (!Number.isFinite(limit) || (limit as number) < 1)
    ) {
      return fail(400, "VALIDATION_ERROR", "limit must be a positive number.");
    }

    const options: ListPartiesOptions = {
      profileType: (typeParam as PartyType) ?? undefined,
      status: url.searchParams.get("status") ?? undefined,
      query: url.searchParams.get("q") ?? undefined,
      limit
    };

    return { options };
  },
  handler: async ({ tx, tenantId, prepared }) => {
    const result = await listParties(tx, tenantId, prepared.options);
    return ok({ items: result.items.map(toPartyMaskedAdminDTO) });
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

    return { validation: validateCreatePartyInput(bodyRead.value) };
  },
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { validation } = prepared;
    const correlationId = locals.correlationId;

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Profile creation input is invalid.",
        {},
        validation.errors
      );
    }

    const record = await createParty(
      tx,
      tenantId,
      auth.context.tenantUserId,
      validation.value,
      correlationId
    );
    return ok(toPartyMaskedAdminDTO(record));
  }
});
