/**
 * The `CrmLeadPort` adapter that can DECRYPT a contact value (Issue #2336,
 * ADR-0153 addendum of 26 December 2026): the shared adapter with the
 * deployment's encryption ring.
 *
 * It is a file of its own because the shared adapter is imported by background
 * jobs, and no job container is given the contact keys
 * (`tests/jobs-env-scoped-reach.test.ts`). For the composition root of a route
 * of a PRODUCT module only; `tests/crm-leads-contact-reveal.test.ts` holds the
 * list of the files that may import it, and the port file says what a caller
 * owes. Without configured keys the answer is `keys_unavailable`.
 */
import type { CrmLeadPort } from "../../_shared/ports/crm-lead-port";
import { resolveCrmLeadsRings } from "../domain/crm-leads-config";
import { createCrmLeadPortAdapter } from "./crm-lead-port-adapter";

export function createCrmLeadContactPortAdapter(): CrmLeadPort {
  const resolved = resolveCrmLeadsRings();

  return createCrmLeadPortAdapter(
    resolved.ok ? resolved.rings.encryption : undefined
  );
}
