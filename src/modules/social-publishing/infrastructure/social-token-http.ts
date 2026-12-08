/**
 * The ONLY network primitive of the social token jobs' provider calls
 * (ADR-0174 slice S3): `ssrfSafeFetch` with no redirects (the shared guard
 * would forward a bearer header to a redirect target), a bounded total timeout
 * and response size, and the provider HTTP status class counter of Issue #1412
 * (`provider_call_http_class_total`, a closed four-value class; 2xx/3xx emit
 * nothing).
 *
 * The provider key is the breaker family the caller already uses, so the
 * counter and the circuit state of one connector read together. Nothing the
 * response carries (a body, a header, a raw status) reaches a label.
 */
import { ssrfSafeFetch } from "../../../lib/auth/ssrf-guard";
import { recordProviderHttpStatusClass } from "../../../lib/observability/provider-http-class";
import type { SocialPublishHttp } from "../domain/social-publish-adapter";

export const SOCIAL_TOKEN_CALL_TIMEOUT_MS = 15_000;
export const SOCIAL_TOKEN_MAX_RESPONSE_BYTES = 1_000_000;

/** Wraps `http` so each answered request counts its status class under `providerKey`. */
export function withStatusClassMetric(
  http: SocialPublishHttp,
  providerKey: string
): SocialPublishHttp {
  return async (url, init) => {
    const result = await http(url, init);

    if (result.ok)
      recordProviderHttpStatusClass(providerKey, result.response.status);

    return result;
  };
}

/** `ssrfSafeFetch` bound to the token jobs' timeout, size cap and status-class metric. */
export function buildSocialTokenHttp(
  env: NodeJS.ProcessEnv,
  providerKey: string
): SocialPublishHttp {
  return withStatusClassMetric(
    (url, init) =>
      ssrfSafeFetch(url, {
        timeoutMs: SOCIAL_TOKEN_CALL_TIMEOUT_MS,
        maxRedirects: 0,
        maxResponseBytes: SOCIAL_TOKEN_MAX_RESPONSE_BYTES,
        method: init?.method,
        headers: init?.headers,
        body: init?.body,
        env
      }),
    providerKey
  );
}
