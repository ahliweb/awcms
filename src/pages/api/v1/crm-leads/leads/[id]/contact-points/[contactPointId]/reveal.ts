import { log } from "../../../../../../../../lib/logging/logger";
import { recordCounter } from "../../../../../../../../lib/observability/metrics-port";
import {
  FieldEncryptionError,
  decryptFieldToString
} from "../../../../../../../../lib/security/field-encryption";
import { fail, ok } from "../../../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../../../modules/_shared/tenant-route";
import {
  REVEAL_LIMIT,
  REVEAL_WINDOW_SECONDS,
  readRevealableContact,
  takeRevealSlot
} from "../../../../../../../../modules/crm-leads/application/contact-reveal";
import {
  leadScopeActorFor,
  leadVisible
} from "../../../../../../../../modules/crm-leads/application/lead-scope";
import {
  asUuid,
  auditCrmLeads,
  badId,
  mutationRefusal,
  notFound,
  requireRings
} from "../../../../../../../../modules/crm-leads/application/route-support";
import {
  CONTACT_POINT_AAD_PURPOSE,
  CRM_LEADS_GUARDS
} from "../../../../../../../../modules/crm-leads/domain/crm-leads-constants";
import { authorizeInTransaction } from "../../../../../../../../modules/identity-access/application/access-guard";

const NO_STORE = { "cache-control": "no-store" };

/** The one answer of every miss. Not cacheable: a client could otherwise keep it for a lead it may see later. */
function missing(): Response {
  const response = notFound("Lead");

  response.headers.set("cache-control", NO_STORE["cache-control"]);

  return response;
}

/**
 * `POST /api/v1/crm-leads/leads/{id}/contact-points/{contactPointId}/reveal`
 * (Issue #2336, ADR-0153 addendum of 26 December 2026) -- ONE stored contact
 * value of ONE lead in clear, so that a signed-in person can call or write to
 * them. Every other answer of this module keeps the masked form.
 *
 * - **Permission.** `crm_leads.contact_points.reveal` AND `crm_leads.leads.read`
 *   for this lead, each in the lead's scope (ADR-0181). `leads.read` is asked for
 *   on its own first (`403`, not an attempt), because the scope decision answers
 *   yes to everybody while `CRM_LEADS_SCOPE_ENFORCED=false`. Then both scope
 *   decisions always run. A machine credential is refused by the guard: a disclosure is an
 *   accountable act of a person, and a product module that sends a message uses
 *   `CrmLeadPort.resolveContactDestination`.
 * - **Limit.** 30 attempts per person in 60 minutes, counted in PostgreSQL.
 *   Everything past the permissions and the id check counts, a `404` and a failed decryption
 *   included, so the limit also bounds guessing. It is taken BEFORE the lookup:
 *   at the limit an unknown id and a real one are both `429`.
 * - **One `404`.** An unknown id, another tenant's lead, a lead outside the
 *   scope, a deleted or anonymised lead, a revoked or erased contact point and
 *   one of another lead are the same answer.
 * - **Audit.** One warning row per value, with the ids and the kind and never
 *   the value, in the same transaction: if it cannot be written, nothing is
 *   answered.
 * - A replay key is not accepted: a stored answer would keep the value for 30
 *   days, out of reach of an erasure. Asking twice is two attempts and two rows.
 *
 * POST, not GET: the answer carries personal data and must not be cached,
 * prefetched or logged as a URL.
 */
export const POST = defineTenantRoute({
  rateLimit: { class: "sensitive_write" },
  workClass: "interactive",
  machineWrite: "refuse",
  authorize: CRM_LEADS_GUARDS.revealContactPoints,
  handler: async (context) => {
    const { tx, tenantId, auth } = context;
    // The deployment switch. Its refusal of a machine credential is a second
    // line here: `machineWrite: "refuse"` stops one before the handler.
    const refusal = mutationRefusal(auth);

    if (refusal) return refusal;

    const read = await authorizeInTransaction(
      tx,
      tenantId,
      context.tokenHash,
      context.now,
      CRM_LEADS_GUARDS.readLeads
    );

    if (!read.allowed) return read.denied;

    const rings = requireRings();

    if (rings instanceof Response) return rings;

    const leadId = asUuid(context.params.id);
    const contactPointId = asUuid(context.params.contactPointId);

    if (!leadId) return badId("id");
    if (!contactPointId) return badId("contactPointId");

    const slot = await takeRevealSlot(tx, tenantId, auth.context.tenantUserId);

    if (slot.outcome === "refused") {
      recordCounter("crm_lead_contact_reveal_refused_total");

      if (slot.audit) {
        await auditCrmLeads(context, {
          action: "crm_leads.contact_point.reveal_refused",
          resourceType: "crm_leads_contact_point",
          // Not the requested id: it was never looked up.
          resourceId: null,
          severity: "warning",
          message:
            "Contact reveals were refused: the hourly limit of this person is reached.",
          attributes: { limit: REVEAL_LIMIT, windowSec: REVEAL_WINDOW_SECONDS }
        });
      }

      return fail(
        429,
        "RATE_LIMITED",
        "Too many contact reveals; retry later.",
        {},
        undefined,
        { ...NO_STORE, "retry-after": String(slot.retryAfterSec) }
      );
    }

    const actor = leadScopeActorFor(context);
    const readable = await leadVisible(
      actor,
      CRM_LEADS_GUARDS.readLeads,
      leadId
    );
    const revealable = await leadVisible(
      actor,
      CRM_LEADS_GUARDS.revealContactPoints,
      leadId
    );
    // Read whatever the decisions said, so a lead outside the scope costs the
    // same statements as one that does not exist.
    const contact = await readRevealableContact(
      tx,
      tenantId,
      leadId,
      contactPointId
    );

    if (!readable || !revealable || !contact) return missing();

    let value: string;

    try {
      value = decryptFieldToString(
        contact.valueEncrypted,
        {
          purpose: CONTACT_POINT_AAD_PURPOSE,
          tenantId,
          rowId: contact.id
        },
        rings.encryption
      );
    } catch (error) {
      if (!(error instanceof FieldEncryptionError)) throw error;

      log("error", "crm_leads.contact_point.reveal_decrypt_failed", {
        contactPointId: contact.id,
        code: error.code
      });

      return fail(
        500,
        "DECRYPTION_FAILED",
        "The contact value could not be read.",
        {},
        undefined,
        NO_STORE
      );
    }

    await auditCrmLeads(context, {
      action: "crm_leads.contact_point.reveal",
      resourceType: "crm_leads_contact_point",
      resourceId: contact.id,
      severity: "warning",
      message: "A lead's contact value was revealed.",
      attributes: { leadId, kind: contact.kind }
    });

    return ok(
      {
        contactPointId: contact.id,
        leadId,
        kind: contact.kind,
        platform: contact.platform,
        value
      },
      {},
      { ...NO_STORE, pragma: "no-cache" }
    );
  }
});
