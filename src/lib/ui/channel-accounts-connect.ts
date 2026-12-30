/**
 * Pure rules of the Connect action on `/admin/channel-accounts` (Issue #1154):
 * whether a provider gets a button, and which address the browser may follow.
 * The start endpoint is the authority; this only decides what to offer.
 */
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
