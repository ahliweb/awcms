/**
 * The provider-specific seam of the OAuth flow (Issue #1140, ADR-0148).
 *
 * `channel_accounts` is provider-NEUTRAL: it owns the state nonce, the PKCE
 * pair, the redirect URI, the grant record and the secret handling. What it
 * cannot know is how one provider spells its authorisation URL, so that single
 * pure function is the adapter's. It is the ONLY thing a provider connector
 * (issues #1143, #1146-#1151) has to supply for a connection to be STARTED; the
 * token exchange and refresh are provider I/O and run outside any request
 * transaction in the connector's own job (ADR-0148 I10), against the durable
 * hand-off the callback leaves (`pending_code_secret_id`).
 *
 * This module registers no adapter itself. A connector's COMPOSITION ROOT does
 * (the web entry `src/middleware.ts` installs the ones whose deployment switch
 * is on, Issue #1147 for Instagram). Starting a flow for a provider with none
 * is refused (`PROVIDER_ADAPTER_UNAVAILABLE`), which is the fail-closed
 * default: "the provider supports OAuth" is not a claim this module can make on
 * a connector's behalf.
 *
 * ## Scope policy (Issue #1147)
 *
 * The scopes of a start request come from the client, and a client's wish is
 * not a grant. A connector that serves a narrower product than the provider
 * offers declares it: `permittedScopes` is the CLOSED set the connector may ask
 * for (any other scope is refused before anything is written), and
 * `requiredScopes` the ones without which the grant would be useless (refused
 * early, instead of ending as a failed exchange an hour later). Both optional:
 * an adapter that declares neither leaves the scopes to the provider, as before.
 */
import type { ConnectionPurpose } from "../domain/connection-purpose";

export interface ChannelOAuthAdapter {
  /** The matrix provider key this adapter serves. */
  readonly provider: string;
  /** What this adapter's authorization is for (ADR-0205). Absent: `publishing`. */
  readonly purpose?: ConnectionPurpose;
  /** Whether the provider's authorisation endpoint offers PKCE. When `false` no verifier is created or stored. */
  readonly supportsPkce: boolean;
  /** The closed set of scopes this connector may request. Absent: no restriction here. */
  readonly permittedScopes?: readonly string[];
  /** Scopes every start request must include. Absent: none is required. */
  readonly requiredScopes?: readonly string[];
  /**
   * The provider's authorisation URL. PURE: no I/O, no secret. `redirectUri` is
   * this deployment's own fixed callback; the adapter must not substitute it.
   */
  buildAuthorizationUrl(input: {
    state: string;
    codeChallenge: string | null;
    redirectUri: string;
    scopes: readonly string[];
  }): string;
}

/**
 * Whether `scopes` meet the adapter's declared policy: nothing outside
 * `permittedScopes`, everything in `requiredScopes`. PURE, and the same answer
 * for the same inputs on every process.
 */
export function channelOAuthScopesAcceptable(
  adapter: ChannelOAuthAdapter,
  scopes: readonly string[]
): boolean {
  const permitted = adapter.permittedScopes;

  if (permitted && scopes.some((scope) => !permitted.includes(scope))) {
    return false;
  }

  return (adapter.requiredScopes ?? []).every((scope) =>
    scopes.includes(scope)
  );
}

const adapters = new Map<string, ChannelOAuthAdapter>();

const keyOf = (provider: string, purpose: ConnectionPurpose): string =>
  `${purpose}:${provider}`;

/**
 * One adapter per provider AND purpose, for the life of the process. A second
 * registration for a pair that already has one THROWS instead of replacing it (audit L3
 * of PR #1952): a late or repeated registration must not be able to swap the
 * Instagram adapter for one that declares no scope policy. Tests that need a
 * different adapter clear the registry first
 * ({@link clearChannelOAuthAdaptersForTests}).
 */
export function registerChannelOAuthAdapter(
  adapter: ChannelOAuthAdapter
): void {
  const purpose = adapter.purpose ?? "publishing";
  const key = keyOf(adapter.provider, purpose);

  if (adapters.has(key)) {
    throw new Error(
      `A channel OAuth adapter is already registered for provider "${adapter.provider}" (${purpose}).`
    );
  }

  // A conversation token reads what people wrote: the connector names the
  // closed set it may ask for, it never leaves the choice to the client.
  if (purpose === "conversation" && !adapter.permittedScopes?.length) {
    throw new Error(
      `The conversation adapter of provider "${adapter.provider}" declares no permitted scopes.`
    );
  }

  adapters.set(key, adapter);
}

export function getChannelOAuthAdapter(
  provider: string,
  purpose: ConnectionPurpose
): ChannelOAuthAdapter | null {
  return adapters.get(keyOf(provider, purpose)) ?? null;
}

/** Test seam: the registry is process-global state. */
export function clearChannelOAuthAdaptersForTests(): void {
  adapters.clear();
}
