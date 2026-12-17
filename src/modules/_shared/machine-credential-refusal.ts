import { fail } from "./api-response";

/**
 * The guard's own sentence for a machine credential that may not write
 * (`authorizeInTransaction`, ADR-0049 / ADR-0092), so the answer does not change
 * when a route moves from a hand-rolled opening onto a route factory.
 */
export const MACHINE_WRITE_REFUSAL =
  "Machine credentials may only perform read-only actions.";

/**
 * ADR-0193 step 4: refuse a machine credential explicitly on a migrated route.
 *
 * A hand-rolled handler that gave `authorizeInTransaction` no client address
 * had every write-class machine credential refused by accident
 * (`isMachineCredentialWriteRefused` fails closed on an unknown address). The
 * route factories pass the client address, so after a migration a credential
 * inside its CIDR would be ADMITTED for the `create` and `update` actions (the
 * ADR-0092 ceiling). Call this first in the handler of every migrated route
 * that configures settings, content shown to people, or access, and that
 * refused machine credentials before the move.
 *
 * Returns the refusal `Response`, or `null` for a session caller.
 */
export function refuseMachineCredential(auth: {
  context: { viaMachineCredential?: boolean };
}): Response | null {
  return auth.context.viaMachineCredential
    ? fail(403, "ACCESS_DENIED", MACHINE_WRITE_REFUSAL)
    : null;
}
