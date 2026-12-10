/**
 * Which token refreshers `social-publishing:token-refresh` is composed with
 * (ADR-0174 slice S3). Every connector is OFF unless its own switch is on, and
 * a connector is refused on a production deployment until Meta app review and
 * business verification are done (owner decision Q10, the same hard gate as
 * the exchange, `isExplicitlyNonProduction`).
 *
 * ## One refresher is registered: Instagram (Issue #1147)
 *
 * The refresh ENGINE (selection, lease, breaker, atomic swap, scope allow-list,
 * backoff, audit) is provider-neutral and ships here; the provider calls are
 * the connector's, one per remaining provider, each stating its own token
 * model (ADR-0174 section 2, the connector issues #1147, #1157, #1151, #1149,
 * #1148). Facebook needs none: a Page token has no refresh and is re-derived
 * only by re-authorisation (ADR-0174 section 4). Instagram's factory
 * (`instagram-token-refresh.ts`) composes nothing while
 * `SOCIAL_TOKEN_INSTAGRAM_ENABLED` is off, so the job stays a no-op by default;
 * a further connector adds its factory to {@link TOKEN_REFRESHER_FACTORIES}. A
 * connector's factory MUST:
 *
 *   - declare `allowedScopes`, the per-provider OAuth scope allow-list (audit
 *     L4): the scopes the connector may ever hold, never empty;
 *   - declare `failureCodes`, the closed vocabulary of failure codes it may
 *     ever return (issue #1778, audit L3): the job audits a code only when it is
 *     in that set and replaces any other with `REFRESH_CODE_UNDECLARED`;
 *   - declare `rotatesRefreshToken` truthfully (a lost answer of a rotating
 *     refresh ends the grant instead of looping on a dead credential);
 *   - build its client secret from the job-only secret file
 *     (`JOB_SECRET_FILE`, the runner reads it from the host, never from the web
 *     container), and add that name to the job's file entry in
 *     `scripts/jobs-env-allowlist.ts` in the same change;
 *   - reach the network only through the `http` it is given
 *     (`buildSocialTokenHttp`: `ssrfSafeFetch`, no redirects, bounded, status
 *     class counted), and return closed failure codes, never provider text.
 */
import {
  DEFAULT_REFRESH_RETRY_SECONDS,
  DEFAULT_REFRESH_WINDOW_SECONDS,
  MAX_REFRESH_RETRY_SECONDS,
  MAX_REFRESH_WINDOW_SECONDS,
  MIN_REFRESH_RETRY_SECONDS,
  MIN_REFRESH_WINDOW_SECONDS,
  failureCodesProblem,
  parseBoundedSeconds,
  type ChannelTokenRefresher
} from "../../channel-accounts/domain/channel-token-refresh";
import type { SocialPublishHttp } from "../domain/social-publish-adapter";
import { instagramRefresherFactory } from "./instagram-token-refresh";

export type TokenRefresherFactory = {
  readonly provider: string;
  /** Composes the refresher, or returns a closed reason it was refused. */
  compose(
    http: SocialPublishHttp,
    env: NodeJS.ProcessEnv
  ): { refresher: ChannelTokenRefresher } | { refused: string } | null;
};

/**
 * The connectors that refresh a token: Instagram Professional (Issue #1147, a
 * long-lived token that is itself extended). Each factory composes nothing
 * while its own switch is off.
 */
export const TOKEN_REFRESHER_FACTORIES: readonly TokenRefresherFactory[] = [
  instagramRefresherFactory
];

export type ComposedRefreshers = {
  refreshers: ChannelTokenRefresher[];
  /** Closed reasons a switched-on connector was NOT composed (logged by the job, which then exits non-zero). */
  refused: string[];
};

/**
 * Audit L4 of PR #1777: a refresher MAY override the window and the retry
 * interval, and nothing bounded them. A retry past two hours makes the lease
 * the transition guard caps at two hours (sql/479) unwritable, so a failed
 * refresh could never back off or be counted and the provider would be called
 * on every run; a zero or huge window refreshes nothing or everything. The same
 * bounds as the operator's own settings (`resolveRefreshPolicy`) hold here,
 * enforced where the refresher is composed, not trusted.
 */
function timingProblem(refresher: ChannelTokenRefresher): string | null {
  const outside = (
    value: number | undefined,
    min: number,
    max: number
  ): boolean =>
    value !== undefined &&
    !(Number.isInteger(value) && value >= min && value <= max);

  if (
    outside(
      refresher.windowSeconds,
      MIN_REFRESH_WINDOW_SECONDS,
      MAX_REFRESH_WINDOW_SECONDS
    )
  ) {
    return `the refresher's window must be a whole number of seconds from ${MIN_REFRESH_WINDOW_SECONDS} to ${MAX_REFRESH_WINDOW_SECONDS}`;
  }

  if (
    outside(
      refresher.retrySeconds,
      MIN_REFRESH_RETRY_SECONDS,
      MAX_REFRESH_RETRY_SECONDS
    )
  ) {
    return `the refresher's retry interval must be a whole number of seconds from ${MIN_REFRESH_RETRY_SECONDS} to ${MAX_REFRESH_RETRY_SECONDS}`;
  }

  return null;
}

export function composeTokenRefreshers(
  makeHttp: (providerKey: string) => SocialPublishHttp,
  env: NodeJS.ProcessEnv = process.env,
  factories: readonly TokenRefresherFactory[] = TOKEN_REFRESHER_FACTORIES
): ComposedRefreshers {
  const composed: ComposedRefreshers = { refreshers: [], refused: [] };

  for (const factory of factories) {
    const outcome = factory.compose(
      makeHttp(`social-refresh-${factory.provider}`),
      env
    );

    if (outcome === null) continue;

    if ("refused" in outcome) {
      composed.refused.push(`${factory.provider}: ${outcome.refused}`);
    } else if (outcome.refresher.allowedScopes.length === 0) {
      // Fail closed: a refresher with no allow-list would admit nothing, and a
      // missing one is a connector bug to surface, not to run.
      composed.refused.push(
        `${factory.provider}: the refresher declares no scope allow-list (audit L4)`
      );
    } else {
      // Issue #1778, audit L3: the failure vocabulary is declared, not
      // inferred, and checked here where the connector is composed.
      const problem =
        failureCodesProblem(outcome.refresher.failureCodes) ??
        timingProblem(outcome.refresher);

      if (problem) {
        composed.refused.push(`${factory.provider}: ${problem}`);
      } else {
        composed.refreshers.push(outcome.refresher);
      }
    }
  }

  return composed;
}

/**
 * The refresh window and retry interval (owner decision Q7: 14 days and an
 * hourly retry are the INITIAL values, configurable, to be reviewed after a
 * measured baseline). A value that is set but not a whole number inside its
 * bounds is a refusal, never a silent default: a window typed as `0` or
 * `99999` would either refresh nothing or everything, on every run.
 */
export type RefreshPolicy = { windowSeconds: number; retrySeconds: number };

const WINDOW_DAYS_BOUNDS = [1, 180] as const;
const RETRY_MINUTES_BOUNDS = [1, 120] as const;

export function resolveRefreshPolicy(env: NodeJS.ProcessEnv = process.env): {
  policy: RefreshPolicy;
  problems: string[];
} {
  const problems: string[] = [];
  const read = (
    name: string,
    raw: string | undefined,
    fallback: number,
    [min, max]: readonly [number, number],
    unitSeconds: number
  ): number => {
    const text = raw?.trim() ?? "";

    if (text === "") return fallback;

    const value = parseBoundedSeconds(text, min, max);

    if (value === null) {
      problems.push(`${name} must be a whole number from ${min} to ${max}`);

      return fallback;
    }

    return value * unitSeconds;
  };

  return {
    policy: {
      windowSeconds: read(
        "SOCIAL_TOKEN_REFRESH_WINDOW_DAYS",
        env.SOCIAL_TOKEN_REFRESH_WINDOW_DAYS,
        DEFAULT_REFRESH_WINDOW_SECONDS,
        WINDOW_DAYS_BOUNDS,
        24 * 60 * 60
      ),
      retrySeconds: read(
        "SOCIAL_TOKEN_REFRESH_RETRY_MINUTES",
        env.SOCIAL_TOKEN_REFRESH_RETRY_MINUTES,
        DEFAULT_REFRESH_RETRY_SECONDS,
        RETRY_MINUTES_BOUNDS,
        60
      )
    },
    problems
  };
}
