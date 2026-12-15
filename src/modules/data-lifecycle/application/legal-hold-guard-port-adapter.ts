/**
 * Concrete `LegalHoldGuardPort` implementation (ported from awcms-micro Issue
 * #745, ADR-0037). See `_shared/ports/legal-hold-guard-port.ts` for the full
 * rationale — this file exists so `logging`/`visitor_analytics`' own purge
 * functions can enforce an active legal hold without importing
 * `data_lifecycle`'s `application`/`domain` code directly (which would create a
 * forbidden circular cross-module import, ADR-0011).
 *
 * Consulting the guard takes the tenant's SHARED retention lock for the rest
 * of `tx` (see `fetchActiveLegalHoldsForSweep`); a sweep MUST therefore perform
 * its mutating statement in the same transaction.
 *
 * A composition root (a script, an API route, or an integration test) is the
 * only thing that should ever import this file — never another module's own
 * `application`/`domain` code.
 */
import type { LegalHoldGuardPort } from "../../_shared/ports/legal-hold-guard-port";
import { fetchActiveLegalHoldsForSweep } from "./legal-hold-service";
import { evaluateLegalHoldForDescriptor } from "../domain/legal-hold";

export const legalHoldGuardPortAdapter: LegalHoldGuardPort = {
  async isDescriptorHeld(tx, tenantId, descriptorKey) {
    // Issue #1938: the answer is only trustworthy while the tenant's SHARED
    // retention lock is held, because `createLegalHold` takes the EXCLUSIVE form
    // and so cannot commit a hold between this read and the caller's DELETE or
    // UPDATE. Taking the lock HERE, in the one place every sweep asks, is what
    // makes it impossible to forget; the caller's half of the contract is to run
    // the mutating statement in the SAME transaction `tx`, after this call.
    const activeHolds = await fetchActiveLegalHoldsForSweep(tx, tenantId);
    return evaluateLegalHoldForDescriptor(activeHolds, descriptorKey).held;
  }
};
