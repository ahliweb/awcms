import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  createExtensionField,
  listExtensionFields
} from "../../../../../modules/crm-leads/application/extension-directory";
import {
  leadScopeActorFor,
  refuseUnlessTenantWide
} from "../../../../../modules/crm-leads/application/lead-scope";
import {
  auditCrmLeads,
  disabledResponse,
  mutationRefusal,
  prepareMutation,
  runIdempotent
} from "../../../../../modules/crm-leads/application/route-support";
import {
  CRM_LEADS_GUARDS,
  MAX_EXTENSION_FIELDS_PER_TENANT
} from "../../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  extensionPiiRefusal,
  validateCreateExtensionField,
  type CreateExtensionFieldInput
} from "../../../../../modules/crm-leads/domain/crm-leads-validation";

/**
 * `GET /api/v1/crm-leads/extension-fields` (Issue #1679) — the tenant's typed
 * extension declarations, active and archived (at most 50, so no cursor).
 * Configuration like the pipeline catalogue: it holds no lead, so it needs
 * `leads.read` and is not narrowed by business scope (ADR-0181 section 8).
 */
export const GET = defineTenantRoute({
  workClass: "interactive",
  authorize: CRM_LEADS_GUARDS.readLeads,
  handler: async (context) => {
    const disabled = disabledResponse();

    if (disabled) return disabled;

    return ok({
      items: await listExtensionFields(context.tx, context.tenantId),
      limit: MAX_EXTENSION_FIELDS_PER_TENANT
    });
  }
});

/**
 * `POST /api/v1/crm-leads/extension-fields` — declare a typed extension field
 * (key, label, type, the allowed values of an enum).
 * NON-PII ONLY (O9, fail-closed): the declaration must state `pii: false`, and a
 * declaration that says `pii: true`, or whose key names personal data, is
 * `422 PII_EXTENSION_NOT_ALLOWED` (answered before the idempotent runner, so a
 * refusal is never stored for replay; the database refuses it as well). The key
 * is unique per tenant (`409 EXTENSION_FIELD_KEY_TAKEN`) and fixed once made.
 * High-risk (`extensions.configure`): `Idempotency-Key`, audited at `warning`.
 * There is no `text` type and no `maxLength` (owner decision 2026-12-07, M2: free
 * text cannot be proven non-PII; it stays in the notes). TENANT-WIDE callers only
 * (audit M3): a caller confined by business scope is `403 ACCESS_DENIED`
 * (`refuseUnlessTenantWide`), before anything is read and before the runner.
 */
export const POST = defineTenantRoute<{
  idempotencyKey: string;
  input: CreateExtensionFieldInput;
}>({
  workClass: "interactive",
  prepare: ({ request }) =>
    prepareMutation(request, validateCreateExtensionField),
  authorize: CRM_LEADS_GUARDS.configureExtensions,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    // Tenant-wide configuration: a caller confined by business scope is
    // refused before anything is read, so the answer is the same whatever the
    // id or the replay (audit M3, ADR-0181 section 8).
    const confined = await refuseUnlessTenantWide(
      leadScopeActorFor(context),
      CRM_LEADS_GUARDS.configureExtensions
    );

    if (confined) return confined;

    const { tx, tenantId, auth, prepared } = context;
    const pii = extensionPiiRefusal(prepared.input);

    if (pii !== null) {
      return fail(
        422,
        "PII_EXTENSION_NOT_ALLOWED",
        "Typed extensions are non-PII only in this version: a field that holds personal data cannot be declared.",
        {},
        { reason: pii }
      );
    }

    const actor = auth.context.tenantUserId;

    return runIdempotent(
      tx,
      tenantId,
      "crm_leads_extension_field_create",
      prepared.idempotencyKey,
      actor,
      prepared.input,
      async () => {
        const result = await createExtensionField(
          tx,
          tenantId,
          actor,
          prepared.input
        );

        if (result.outcome === "key_taken") {
          return fail(
            409,
            "EXTENSION_FIELD_KEY_TAKEN",
            "This extension key is already in use."
          );
        }

        if (result.outcome === "limit_reached") {
          return fail(
            409,
            "EXTENSION_FIELD_LIMIT_REACHED",
            "The tenant already has the most extension fields it can hold (archived ones count)."
          );
        }

        await auditCrmLeads(context, {
          action: "crm_leads.extension_field.create",
          resourceType: "crm_leads_extension_field",
          resourceId: result.field.id,
          severity: "warning",
          message: "Typed extension field declared.",
          attributes: { key: result.field.key, type: result.field.type }
        });

        return { status: 201, body: result.field };
      }
    );
  }
});
