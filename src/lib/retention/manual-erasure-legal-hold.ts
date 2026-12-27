/**
 * The legal hold guard for a route that erases on request. It is wired here, a
 * composition root, so the route's module declares no dependency on
 * `data_lifecycle` (ADR-0011).
 */
export { legalHoldGuardPortAdapter } from "../../modules/data-lifecycle/application/legal-hold-guard-port-adapter";
export { LEGAL_HOLD_ACTIVE_CODE } from "./manual-purge-legal-hold";
