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
import type { ConnectionPurpose } from "./connection-purpose";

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
      /**
       * The provider-side subject this grant belongs to (Issue #2010). The
       * value binds the connection, and an account may then be registered
       * against no other, so an exchanger that drops a subject it was told
       * silently reopens the claim-squat M1 of PR #1952.
       *
       * NOT NULLABLE, on review of PR #2060: `string | null` left the gate
       * fail-open, and "a future exchanger forgets" is as true of a nullable
       * field as of an absent one. A provider that genuinely names no separate
       * subject does not return `outcome: "grant"` — Facebook, whose token
       * holder is not the account, returns `outcome: "subjects"` instead.
       *
       * READ THIS BEFORE WRITING THE NEXT EXCHANGER. `sql/999` admits six
       * providers, and for `linkedin`, `youtube` and `tiktok` the token holder
       * is NOT the account it publishes to (`sql/318`: one connection can
       * expose several accounts). Naming the token holder here would make the
       * `createAccount` gate in `account-directory.ts` refuse every legitimate
       * registration for them. Those three need a per-provider
       * "the subject IS the account" flag first; that is tracked separately and
       * is deliberately NOT solved by this type.
       */
      externalSubjectId: string;
    }
  | { outcome: "failed"; code: string; unknown: boolean };

export interface ChannelTokenExchanger {
  readonly provider: string;
  /** The purpose whose hand-offs it exchanges (ADR-0205). Absent: `publishing`. */
  readonly purpose?: ConnectionPurpose;
  /**
   * The closed vocabulary of failure codes this connector may ever return
   * (issue #1825, audit L-d of PR #1824; the rule the refresh job has had since
   * issue #1778, L3): each of the shape of {@link EXCHANGE_FAILURE_CODE}, none
   * of {@link RESERVED_EXCHANGE_FAILURE_CODES} (the job's own), never empty. A
   * code outside the set is never written to the audit trail: the job replaces
   * it with `EXCHANGE_CODE_UNDECLARED`, so a connector that echoes something
   * shaped like a code (a token fragment is `[A-Z0-9_]` too) cannot put it in
   * a row. A SHAPE check cannot tell a code from such a fragment; a declared
   * set can.
   */
  readonly failureCodes: readonly string[];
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

/**
 * The failure codes the JOB itself writes (never an exchanger): a connector may
 * not declare them, so it cannot pass off its own refusal as one of the job's
 * (a `NO_SUBJECTS` or `EXCHANGE_SHAPE_REFUSED` the job did not decide).
 */
export const RESERVED_EXCHANGE_FAILURE_CODES: readonly string[] = [
  "CLAIM_ABANDONED",
  "EXCHANGE_CODE_UNDECLARED",
  "EXCHANGE_ERROR",
  "EXCHANGE_SCOPE_WIDER",
  "EXCHANGE_SHAPE_REFUSED",
  "FINALISE_REFUSED",
  "HANDOFF_UNREADABLE",
  "NO_SUBJECTS"
];

/** The most codes a connector may declare. */
export const MAX_DECLARED_EXCHANGE_FAILURE_CODES = 32;

/** Why an exchanger's declared failure vocabulary is refused, or `null` when it is sound. */
export function exchangeFailureCodesProblem(
  codes: readonly string[] | undefined
): string | null {
  if (!Array.isArray(codes) || codes.length === 0) {
    return "the exchanger declares no failure codes (issue #1825, L-d)";
  }

  if (codes.length > MAX_DECLARED_EXCHANGE_FAILURE_CODES) {
    return `the exchanger declares more than ${MAX_DECLARED_EXCHANGE_FAILURE_CODES} failure codes`;
  }

  for (const code of codes) {
    if (typeof code !== "string" || !EXCHANGE_FAILURE_CODE.test(code)) {
      return "a declared failure code is not of the closed shape ^[A-Z][A-Z0-9_]{1,63}$";
    }

    if (RESERVED_EXCHANGE_FAILURE_CODES.includes(code)) {
      return `the failure code ${code} is the job's own and cannot be declared`;
    }
  }

  return null;
}

/**
 * The code an exchanger's failure is audited under: the one it returned when it
 * declared it, else `EXCHANGE_CODE_UNDECLARED`. The value it returned is never
 * written (issue #1825, L-d).
 */
export function auditedExchangeFailureCode(
  declared: readonly string[],
  code: unknown
): string {
  return typeof code === "string" && declared.includes(code)
    ? code
    : "EXCHANGE_CODE_UNDECLARED";
}
