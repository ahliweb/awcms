import { fail, ok } from "../../../../../../../modules/_shared/api-response";
import { decodeKeysetCursor } from "../../../../../../../modules/_shared/keyset-pagination";
import { defineTenantRoute } from "../../../../../../../modules/_shared/tenant-route";
import {
  draftPayRuleVersion,
  listPayRuleVersions
} from "../../../../../../../modules/hr-payroll/application/hr-payroll-pay-rule-store";
import {
  asUuid,
  badId,
  payRuleRefusal,
  readIdempotencyKey,
  readValidatedBody,
  runIdempotent
} from "../../../../../../../modules/hr-payroll/application/hr-payroll-route-support";
import { refuseScopeConfinedCaller } from "../../../../../../../modules/hr-payroll/application/hr-payroll-tenant-wide-caller";
import { HR_PAYROLL_GUARDS } from "../../../../../../../modules/hr-payroll/domain/hr-payroll-permissions";
import {
  validatePayRuleDraft,
  type PayRuleDraftInput
} from "../../../../../../../modules/hr-payroll/domain/hr-payroll-pay-rule-validation";

/**
 * `GET /api/v1/hr-payroll/pay-rule-sets/{id}/versions` — the versions of a set,
 * newest first, drafts included, keyset paginated (`?cursor=`). Without their
 * parameters: read one version for those.
 */
export const GET = defineTenantRoute<{
  id: string;
  cursor: ReturnType<typeof decodeKeysetCursor>;
}>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: ({ params, url }) => {
    const id = asUuid(params.id);
    const text = url.searchParams.get("cursor");
    const cursor = text ? decodeKeysetCursor(text) : null;

    if (!id) return badId();

    return text && !cursor
      ? fail(400, "VALIDATION_ERROR", "cursor is not valid.")
      : { id, cursor };
  },
  authorize: HR_PAYROLL_GUARDS.rules.read,
  handler: async ({ tx, tenantId, prepared, auth, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.rules.read
    );

    if (refused) return refused;

    const page = await listPayRuleVersions(
      tx,
      tenantId,
      prepared.id,
      prepared.cursor ?? undefined
    );

    return page ? ok(page) : payRuleRefusal({ outcome: "not_found" });
  }
});

/**
 * `POST /api/v1/hr-payroll/pay-rule-sets/{id}/versions` — draft a version with the
 * terms the tenant wrote and the citation it relies on. It is in force only once
 * somebody else publishes it. A set has at most 500 versions, and a draft cannot be
 * discarded. `Idempotency-Key` required. Audited without the terms.
 */
export const POST = defineTenantRoute<{
  id: string;
  idempotencyKey: string;
  draft: PayRuleDraftInput;
}>({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const id = asUuid(params.id);

    if (!id) return badId();

    const idempotencyKey = readIdempotencyKey(request);

    if (idempotencyKey instanceof Response) {
      return idempotencyKey;
    }

    const draft = await readValidatedBody(request, validatePayRuleDraft);

    return draft instanceof Response ? draft : { id, idempotencyKey, draft };
  },
  authorize: HR_PAYROLL_GUARDS.rules.create,
  handler: async ({ tx, tenantId, auth, prepared, locals, tokenHash, now }) => {
    const refused = await refuseScopeConfinedCaller(
      tx,
      { tenantId, tenantUserId: auth.context.tenantUserId, tokenHash, now },
      HR_PAYROLL_GUARDS.rules.create
    );

    if (refused) return refused;

    return runIdempotent(
      tx,
      tenantId,
      "hr_payroll_pay_rule_version_draft",
      prepared.idempotencyKey,
      auth.context.tenantUserId,
      { id: prepared.id, draft: prepared.draft },
      async () => {
        const result = await draftPayRuleVersion(
          tx,
          tenantId,
          {
            actorTenantUserId: auth.context.tenantUserId,
            correlationId: locals.correlationId
          },
          prepared.id,
          prepared.draft
        );

        return result.outcome === "ok"
          ? { status: 201, body: result.version }
          : payRuleRefusal(result);
      }
    );
  }
});
