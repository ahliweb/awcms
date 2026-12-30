/**
 * Pure rules of the connect flow on `/admin/channel-accounts` (Issue #1154):
 * whether a provider gets a button, which address the browser may follow, and
 * what a connection's row offers. The endpoints are the authority; this only
 * decides what to offer.
 */
import type { ConnectionSubject } from "../../modules/channel-accounts/application/registration-screen";

export type ConnectOfferInput = {
  /** The module is switched on for this deployment. */
  enabled: boolean;
  /** The person may register accounts (`CHANNEL_ACCOUNTS_GUARDS.connect`). */
  mayConnect: boolean;
  registrable: boolean;
  phaseGated: boolean;
  authModes: readonly string[];
  /** The publishing adapter registered in this process, or `null`. */
  adapter: { requiredScopes?: readonly string[] } | null;
};

/** The scopes to ask for, or `null` when the provider gets no button. */
export function connectOffer(
  input: ConnectOfferInput
): { scopes: string[] } | null {
  if (
    !input.enabled ||
    !input.mayConnect ||
    !input.registrable ||
    input.phaseGated ||
    !input.authModes.includes("oauth2") ||
    input.adapter === null
  ) {
    return null;
  }

  return { scopes: [...(input.adapter.requiredScopes ?? [])] };
}

/** The authorization address the browser may go to: absolute `https` only. */
export function authorizationTarget(value: unknown): string | null {
  if (typeof value !== "string") return null;

  try {
    const url = new URL(value);

    return url.protocol === "https:" && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

export type ConnectionRowAction =
  | { kind: "register" }
  | { kind: "use_for"; accountId: string; name: string }
  | { kind: "not_yours"; name: string }
  | { kind: "enable_first"; name: string }
  | null;

export function connectionRowAction(input: {
  grantState: string;
  purpose: string;
  authMode: string;
  /** The registration form can be pointed at this provider's authorizations. */
  mayRegister: boolean;
  /** Accounts on this connection the person can see. */
  boundAccounts: number;
  subject: ConnectionSubject | undefined;
}): ConnectionRowAction {
  if (
    input.grantState !== "active" ||
    input.purpose !== "publishing" ||
    input.authMode !== "oauth2"
  ) {
    return null;
  }

  const account = input.subject?.account ?? null;

  if (account === null) {
    return input.mayRegister && input.boundAccounts === 0
      ? { kind: "register" }
      : null;
  }

  if (account.access === "hidden") return null;
  // Already on this connection: only one that never became connected, or was
  // revoked, has something left to do.
  if (
    account.current &&
    account.status !== "pending" &&
    account.status !== "revoked"
  ) {
    return null;
  }
  if (account.status === "disabled") {
    return { kind: "enable_first", name: account.name };
  }

  return account.access === "eligible"
    ? { kind: "use_for", accountId: account.id, name: account.name }
    : { kind: "not_yours", name: account.name };
}
