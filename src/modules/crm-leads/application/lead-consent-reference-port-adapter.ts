/**
 * The `LeadConsentReferencePort` adapter (Issue #1676, ADR-0153 N3). A thin seam
 * over `consent-reference-directory.ts`. See the port file for the whole
 * contract: the consent authority is downstream, the port has no in-repo
 * caller, no HTTP route writes a reference, and the composition root of the
 * authority authorizes its own principal before calling.
 */
import type { LeadConsentReferencePort } from "../../_shared/ports/lead-consent-reference-port";
import {
  readLeadConsentReference,
  recordLeadConsentReference
} from "./consent-reference-directory";

export function createLeadConsentReferencePortAdapter(): LeadConsentReferencePort {
  return {
    recordConsentReference: (
      tx,
      tenantId,
      actorTenantUserId,
      request,
      correlationId = null
    ) =>
      recordLeadConsentReference(
        tx,
        tenantId,
        actorTenantUserId,
        request,
        correlationId
      ),

    readConsentReference: (tx, tenantId, leadId) =>
      readLeadConsentReference(tx, tenantId, leadId)
  };
}
