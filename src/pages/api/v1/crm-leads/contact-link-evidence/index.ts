import { fail, ok } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  listContactLinks,
  recordContactLink
} from "../../../../../modules/crm-leads/application/contact-link-evidence-directory";
import {
  coveredPipelineIds,
  leadScopeActorFor,
  leadVisible
} from "../../../../../modules/crm-leads/application/lead-scope";
import {
  auditCrmLeads,
  disabledResponse,
  mutationRefusal,
  notFound,
  prepareMutation,
  runIdempotent,
  tenantDisabledResponse
} from "../../../../../modules/crm-leads/application/route-support";
import { CRM_LEADS_GUARDS } from "../../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  encodeContactLinkCursor,
  validateListContactLinksQuery,
  validateRecordContactLink,
  type ListContactLinksQuery,
  type RecordContactLinkInput
} from "../../../../../modules/crm-leads/domain/contact-link-evidence";

/**
 * `GET /api/v1/crm-leads/contact-link-evidence` (Issue #1500, ADR-0148 section
 * 6) — the tenant's contact link evidence, newest first, keyset-paginated.
 * Filters: `leadId`, `status` (`live` by default, `revoked`, `all`). Requires
 * `crm_leads.contact_links.read`.
 */
export const GET = defineTenantRoute<ListContactLinksQuery>({
  workClass: "interactive",
  prepare: ({ url }) => {
    const query = validateListContactLinksQuery(url.searchParams);

    return query.valid
      ? query.value
      : fail(400, "VALIDATION_ERROR", "Query is invalid.", {}, query.errors);
  },
  authorize: CRM_LEADS_GUARDS.readContactLinks,
  handler: async (context) => {
    const disabled = disabledResponse();

    if (disabled) return disabled;

    // A confined caller lists the links of covered pipelines' leads only, in
    // the page query itself (ADR-0181 section 5).
    const page = await listContactLinks(
      context.tx,
      context.tenantId,
      context.prepared,
      await coveredPipelineIds(
        leadScopeActorFor(context),
        CRM_LEADS_GUARDS.readContactLinks
      )
    );

    return ok({
      items: page.items,
      nextCursor: page.nextCursor
        ? encodeContactLinkCursor(page.nextCursor.createdAt, page.nextCursor.id)
        : null
    });
  }
});

/**
 * `POST /api/v1/crm-leads/contact-link-evidence` — record that a platform
 * contact was linked to a lead, with a method from the CLOSED list
 * (`CONTACT_LINK_METHODS`). Any other method is a `400`, and
 * `lead_created_from_conversation` on a lead whose first source is not this
 * channel account, entered by hand, is `409 CONTACT_LINK_METHOD_NOT_APPLICABLE`. High-risk (identity linkage): `Idempotency-Key`, a signed-in person
 * only, audited at warning with ids and the method code only (never the contact
 * reference). The same live link replays as `200 duplicate`; the contact already
 * live on another lead is `409 CONTACT_ALREADY_LINKED`. A lead that does not
 * exist in this tenant, a deleted or anonymised lead and a channel account the
 * tenant does not own all answer the SAME `404`. Requires
 * `crm_leads.contact_links.create`.
 */
export const POST = defineTenantRoute<{
  idempotencyKey: string;
  input: RecordContactLinkInput;
}>({
  workClass: "interactive",
  machineWrite: {
    admit:
      "the handler refuses machine credentials with INTERACTIVE_SESSION_REQUIRED (mutationRefusal, documented in OpenAPI); a guard-level refuse would change that code (owner decision, #2184)"
  },
  prepare: ({ request }) =>
    prepareMutation(request, (raw) => validateRecordContactLink(raw)),
  authorize: CRM_LEADS_GUARDS.createContactLinks,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    const { tx, tenantId, auth, prepared } = context;
    const tenantOff = await tenantDisabledResponse(tx, tenantId);

    if (tenantOff) return tenantOff;

    const actor = auth.context.tenantUserId;

    // The lead must be one the caller may reach (ADR-0181 section 4): the same
    // `404` as a lead (or channel account) that does not exist, decided BEFORE
    // the idempotent runner.
    if (
      !(await leadVisible(
        leadScopeActorFor(context),
        CRM_LEADS_GUARDS.createContactLinks,
        prepared.input.leadId
      ))
    ) {
      return notFound("Lead or channel account");
    }

    return runIdempotent(
      tx,
      tenantId,
      "crm_leads_contact_link_create",
      prepared.idempotencyKey,
      actor,
      prepared.input,
      async () => {
        const result = await recordContactLink(
          tx,
          tenantId,
          actor,
          prepared.input
        );

        if (result.outcome === "not_found") {
          return notFound("Lead or channel account");
        }

        if (result.outcome === "lead_merged") {
          return fail(
            409,
            "LEAD_MERGED",
            "This lead was merged into another; link the surviving lead."
          );
        }

        if (result.outcome === "method_not_applicable") {
          return fail(
            409,
            "CONTACT_LINK_METHOD_NOT_APPLICABLE",
            "This lead was not created by hand from this channel account; use staff_selected_existing_lead."
          );
        }

        if (result.outcome === "contact_linked_elsewhere") {
          return fail(
            409,
            "CONTACT_ALREADY_LINKED",
            "This contact is already linked to a person; revoke that link first."
          );
        }

        if (result.outcome === "duplicate") {
          return {
            status: 200,
            body: { id: result.id, method: result.method, duplicate: true }
          };
        }

        await auditCrmLeads(context, {
          action: "crm_leads.contact_link.record",
          resourceType: "crm_leads_contact_link",
          resourceId: result.id,
          severity: "warning",
          message: "A platform contact was linked to a lead.",
          attributes: {
            leadId: prepared.input.leadId,
            channelAccountId: prepared.input.channelAccountId,
            method: result.method
          }
        });

        return {
          status: 201,
          body: { id: result.id, method: result.method, duplicate: false }
        };
      }
    );
  }
});
