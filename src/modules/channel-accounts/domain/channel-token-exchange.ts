/**
 * The provider-neutral seam of the token-exchange job (ADR-0174 slice S2,
 * owner decision Q8 (a)): provider I/O lives in the connector
 * (`social_publishing/infrastructure`), the grants and the state machine stay
 * in `channel_accounts`. A connector implements {@link ChannelTokenExchanger};
 * the job claims a hand-off, calls `exchange` OUTSIDE any transaction (ADR-0148
 * I10), then hands the result back to the state machine.
 *
 * What an exchanger may return is deliberately narrow:
 *
 *   - `subjects`: one least-privilege token per provider-side subject (a
 *     Facebook Page). The token the person's grant produced (the USER token)
 *     is not part of the type: it stays inside the exchanger and is discarded
 *     there (owner decision Q2 (a)).
 *   - `grant`: one token pair for the grant itself (providers that grant to one
 *     profile or channel; none is admitted in S2).
 *   - `failed`: a closed code. `unknown: true` when the request may have
 *     reached the provider (a lost answer): the code may already be burned, so
 *     the hand-off is failed and never retried with the same code
 *     (`provider-outcome-contract.md`).
 *
 * Codes are the exchanger's closed vocabulary (`^[A-Z][A-Z0-9_]{1,63}$`), never
 * provider text: a provider answer can carry a token.
 */
export type TokenExchangeInput = {
  tenantId: string;
  connectionId: string;
  provider: string;
  code: string;
  codeVerifier: string | null;
  redirectUri: string;
  requestedScopes: readonly string[];
};

export type ExchangedSubject = {
  externalSubjectId: string;
  accessToken: string;
  expiresAt: Date | null;
};

export type TokenExchangeResult =
  | {
      outcome: "subjects";
      subjects: ExchangedSubject[];
      grantedScopes: string[];
    }
  | {
      outcome: "grant";
      accessToken: string;
      refreshToken: string | null;
      expiresAt: Date | null;
      refreshExpiresAt: Date | null;
      grantedScopes: string[];
    }
  | { outcome: "failed"; code: string; unknown: boolean };

export interface ChannelTokenExchanger {
  readonly provider: string;
  exchange(input: TokenExchangeInput): Promise<TokenExchangeResult>;
}

/**
 * Providers whose grant must be turned into one connection per subject and
 * never activated as a grant of its own (ADR-0174 section 2, owner decisions
 * Q2 and Q3): for Facebook the grant's own token is the USER token. sql/482
 * refuses `pending -> active` and any refresh token for them as well; this
 * list is the job's half (security audit L1 of PR #1638).
 */
export const SUBJECT_DERIVATION_PROVIDERS: readonly string[] = ["facebook"];

/** The closed shape every exchange failure code must have (sql/482 audit bound). */
export const EXCHANGE_FAILURE_CODE = /^[A-Z][A-Z0-9_]{1,63}$/;
