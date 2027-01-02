import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import {
  createTenantDomain,
  isHostnameConflict,
  listTenantDomains
} from "../../../../../modules/tenant-domain/application/tenant-domain-directory";
import { validateCreateTenantDomainInput } from "../../../../../modules/tenant-domain/domain/tenant-domain-validation";
import { decodeKeysetCursor } from "../../../../../modules/_shared/keyset-pagination";

const READ_GUARD = {
  moduleKey: "tenant_domain",
  activityCode: "domains",
  action: "read" as const
};

const CREATE_GUARD = {
  moduleKey: "tenant_domain",
  activityCode: "domains",
  action: "create" as const
};

/** `GET /api/v1/tenant/domains` — this tenant's non-deleted domain/subdomain mappings, keyset-paginated newest first (limit 100). */
export const GET = defineTenantRoute({
  workClass: "interactive",
  prepare: ({ url }) => {
    const cursorParam = url.searchParams.get("cursor");
    const cursor = cursorParam ? decodeKeysetCursor(cursorParam) : null;

    if (cursorParam && !cursor) {
      return fail(400, "VALIDATION_ERROR", "cursor is malformed.");
    }

    return { cursor };
  },
  authorize: READ_GUARD,
  handler: async ({ tx, tenantId, prepared }) => {
    const { cursor } = prepared;

    const { domains, nextCursor } = await listTenantDomains(
      tx,
      tenantId,
      cursor ?? undefined
    );

    return ok({ domains, nextCursor });
  }
});

/**
 * `POST /api/v1/tenant/domains` — add a domain/subdomain mapping. A second live
 * row for a hostname THIS tenant already has answers 409. A hostname another
 * tenant uses is accepted as an unproven claim, with the same answer as any
 * other: nothing here tells whether somebody else has it (`sql/1040`).
 */
export const POST = defineTenantRoute({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    return { validation: validateCreateTenantDomainInput(bodyRead.value) };
  },
  authorize: CREATE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { validation } = prepared;
    const correlationId = locals.correlationId;

    if (!validation.valid) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Tenant domain is invalid.",
        {},
        validation.errors
      );
    }

    const input = validation.value;

    let domain;

    try {
      domain = await tx.savepoint((sp) =>
        createTenantDomain(sp, tenantId, auth.context.tenantUserId, input)
      );
    } catch (error) {
      if (isHostnameConflict(error)) {
        return fail(
          409,
          "HOSTNAME_CONFLICT",
          "This tenant already has a mapping for this hostname."
        );
      }

      throw error;
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "tenant_domain",
      action: "tenant_domain.domain.created",
      resourceType: "tenant_domain",
      resourceId: domain.id,
      severity: "info",
      message: `Tenant domain mapping created: ${domain.normalizedHostname}.`,
      correlationId
    });

    return ok(domain);
  }
});
