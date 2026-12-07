import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { updateExtensionField } from "../../../../../modules/crm-leads/application/extension-directory";
import {
  asUuid,
  auditCrmLeads,
  badId,
  mutationRefusal,
  notFound,
  prepareMutation,
  runIdempotent,
  versionConflict
} from "../../../../../modules/crm-leads/application/route-support";
import { CRM_LEADS_GUARDS } from "../../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  validateUpdateExtensionField,
  type UpdateExtensionFieldInput
} from "../../../../../modules/crm-leads/domain/crm-leads-validation";

/**
 * `PATCH /api/v1/crm-leads/extension-fields/{id}` (Issue #1679) — relabel a
 * declaration, or archive and reactivate it. The key, type, cap, enum values and
 * `pii` flag are not fields of the request (refused, not ignored) and the
 * database fixes them for every role, because the values already stored were
 * validated against them; a field is archived, never deleted. Needs
 * `expectedVersion` (`409 VERSION_CONFLICT`) and an `Idempotency-Key`; high-risk
 * (`extensions.configure`), audited at `warning` with the names of the fields
 * that changed. A request that changes nothing writes nothing and audits nothing.
 */
export const PATCH = defineTenantRoute<{
  idempotencyKey: string;
  input: UpdateExtensionFieldInput;
}>({
  workClass: "interactive",
  prepare: ({ request }) =>
    prepareMutation(request, validateUpdateExtensionField),
  authorize: CRM_LEADS_GUARDS.configureExtensions,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    const id = asUuid(context.params.id);

    if (!id) return badId();

    const { tx, tenantId, auth, prepared } = context;
    const actor = auth.context.tenantUserId;

    return runIdempotent(
      tx,
      tenantId,
      "crm_leads_extension_field_update",
      prepared.idempotencyKey,
      actor,
      { id, ...prepared.input },
      async () => {
        const result = await updateExtensionField(
          tx,
          tenantId,
          actor,
          id,
          prepared.input
        );

        if (result.outcome === "not_found") return notFound("Extension field");
        if (result.outcome === "version_conflict") {
          return versionConflict(result.currentVersion);
        }

        if (result.changed.length > 0) {
          await auditCrmLeads(context, {
            action: "crm_leads.extension_field.update",
            resourceType: "crm_leads_extension_field",
            resourceId: id,
            severity: "warning",
            message: "Typed extension field changed.",
            attributes: {
              key: result.field.key,
              fields: result.changed,
              status: result.field.status
            }
          });
        }

        return { status: 200, body: result.field };
      }
    );
  }
});
