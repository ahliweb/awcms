/**
 * Varnish invalidation client — ADR-0042 §10.
 *
 * Sends one purge request per surrogate key. The bundled VCL turns it into
 * `std.ban("obj.http.Surrogate-Key ~ (^|[[:space:]])<key>([[:space:]]|$)")`
 * and answers 500 when Varnish refuses that expression (Issue #2225).
 *
 * ## Why `POST /__edge-cache-purge` and not the `BAN` method
 *
 * The conventional Varnish idiom is a custom `BAN` method, and that is what this
 * client originally sent. **Bun does not transmit non-standard HTTP methods.**
 * `fetch(url, { method: "BAN" })` and `node:http` with `method: "BAN"` both
 * arrive at Varnish as `GET` — verified against Bun 1.3.14 by reading
 * `varnishlog -i ReqMethod`, where the same request written byte-for-byte over a
 * raw socket logs `BAN` and answers `200 Banned`.
 *
 * The effect was total: every purge fell through the VCL's BAN branch to the
 * backend, which returned 404 for an unrouted path, and the queue recorded
 * `Varnish rejected the BAN with status 404`. On a Bun-only runtime (ADR-0002)
 * there is no configuration that makes the `BAN` method work.
 *
 * So the wire protocol is a `POST` to a reserved path instead. Nothing about the
 * security model changes: the method was never a control. The three that matter
 * — the purge ACL, the shared token, and the key charset re-validation — are
 * unchanged and all still enforced at the edge. The VCL continues to accept a
 * real `BAN` as well, so `curl -X BAN` still works for an operator debugging by
 * hand.
 *
 * ## Why the key travels raw and the regex is assembled at the edge
 *
 * The alternative — build the full regex here and have the VCL `ban()` it
 * verbatim — hands a remote party a regex compiler. A key of `.*` would flush
 * the entire cache onto the origin: a one-request denial of service. So the app
 * sends only the key, restricted at construction to `[A-Za-z0-9:._-]`
 * (`sanitizeKeySegment`), and the VCL **re-validates that charset** before
 * building the expression. Two independent checks, because the mechanism is
 * remotely triggerable and the failure is a site-wide outage.
 *
 * ## Timeouts and why failure is quiet-but-recorded
 *
 * Every send is bounded by an `AbortController`. A hung edge must not hold a
 * worker: the row's lease simply expires and another run retries it. A failed
 * BAN is returned rather than thrown, and `kind` says what it means for the rows
 * behind it: a rejected key concerns that row alone, while every other failure
 * ends the sends of the run (`scripts/edge-cache-purge.ts`).
 */
import { loadEdgeCacheConfig, type EdgeCacheConfig } from "./config";

export const PURGE_TOKEN_HEADER = "X-Edge-Purge-Token";
export const PURGE_KEY_HEADER = "X-Edge-Purge-Key";

/**
 * Reserved path the VCL intercepts. It must never reach the origin; if Varnish
 * is absent or misconfigured the app has no such route, so the request 404s and
 * the queue records a failure rather than doing something unintended.
 */
export const PURGE_PATH = "/__edge-cache-purge";

/**
 * The method actually put on the wire. Must stay a standard method — see the
 * header note; an exotic one is silently rewritten to GET by Bun and every purge
 * becomes a no-op that reports success at the HTTP layer.
 */
export const PURGE_METHOD = "POST";

/** Bounds one purge. Short: a healthy Varnish answers a ban in single-digit ms. */
const PURGE_TIMEOUT_MS = 5_000;

/**
 * `rejected` is about this key, so only its row is given up. The others hold
 * for the next row as well: `auth` means that Varnish refused the token or the
 * caller's address, `unavailable` that it answered 5xx or not at all, and
 * `unexpected` that the answer is one the bundled VCL never gives to a purge,
 * a redirect or a 2xx other than 200 included.
 */
export type PurgeOutcome =
  | { ok: true }
  | {
      ok: false;
      kind: "rejected" | "auth" | "unavailable" | "unexpected";
      detail: string;
    };

/** Injectable for tests — the real one is `globalThis.fetch`. */
export type FetchLike = (
  input: string,
  init: RequestInit & { signal: AbortSignal }
) => Promise<Response>;

/**
 * Mirrors the charset enforced by `sanitizeKeySegment`, plus the `:` that joins
 * segments in an assembled key. Checked again here so a key that reached the
 * queue by some path other than `buildSurrogateKey` (a hand-written row, a
 * future caller) still cannot inject a regex.
 */
const SAFE_KEY = /^[A-Za-z0-9:._-]{1,512}$/;

/**
 * Join the configured endpoint with the reserved path, tolerating a trailing
 * slash in configuration. `new URL` is deliberately avoided: the endpoint is an
 * operator-supplied origin, and resolving a path against it would let a
 * configured value with its own path silently drop that path.
 */
function buildPurgeUrl(endpoint: string): string {
  return `${endpoint.replace(/\/+$/, "")}${PURGE_PATH}`;
}

export async function sendEdgeCachePurge(
  surrogateKey: string,
  options: {
    config?: EdgeCacheConfig;
    fetchImpl?: FetchLike;
  } = {}
): Promise<PurgeOutcome> {
  const config = options.config ?? loadEdgeCacheConfig();
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as FetchLike);

  if (!config.purgeEndpoint) {
    return {
      ok: false,
      // Retrying a configuration error just burns the row's attempts until it
      // parks in `failed`, hiding the real cause.
      kind: "rejected",
      detail: "EDGE_CACHE_PURGE_ENDPOINT is not configured."
    };
  }

  if (!SAFE_KEY.test(surrogateKey)) {
    return {
      ok: false,
      kind: "rejected",
      detail: "Refusing to send a surrogate key with unsafe characters."
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PURGE_TIMEOUT_MS);

  try {
    const response = await fetchImpl(buildPurgeUrl(config.purgeEndpoint), {
      method: PURGE_METHOD,
      headers: {
        [PURGE_KEY_HEADER]: surrogateKey,
        ...(config.purgeToken
          ? { [PURGE_TOKEN_HEADER]: config.purgeToken }
          : {})
      },
      // A purge endpoint never redirects. Following one would send the token
      // and the key to another address and judge its answer instead.
      redirect: "manual",
      signal: controller.signal
    });

    if (response.status === 200) {
      return { ok: true };
    }

    // The bundled VCL answers 403 to a wrong token and to a caller outside
    // `purge_clients`. Neither says anything about the key (Issue #2248).
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        kind: "auth",
        detail: `Varnish refused the token or the caller with status ${response.status}.`
      };
    }

    // 5xx is worth another run. That includes the 500 the bundled VCL answers
    // when Varnish refuses the ban expression: the row stays out of `done` and
    // parks in `failed` if the expression is not repaired.
    if (response.status >= 500) {
      return {
        ok: false,
        kind: "unavailable",
        detail: `Varnish rejected the purge with status ${response.status}.`
      };
    }

    // 400 is the one answer the bundled VCL gives about a key, so retrying it
    // is pointless. Any other status, such as a 404, comes from another server
    // or from a VCL without the purge path (Issue #2270).
    if (response.status === 400) {
      return {
        ok: false,
        kind: "rejected",
        detail: "Varnish rejected the purge with status 400."
      };
    }

    return {
      ok: false,
      kind: "unexpected",
      detail: `The purge endpoint answered status ${response.status}; check EDGE_CACHE_PURGE_ENDPOINT and the VCL.`
    };
  } catch (error) {
    return {
      ok: false,
      kind: "unavailable",
      detail:
        error instanceof Error && error.name === "AbortError"
          ? `Purge timed out after ${PURGE_TIMEOUT_MS}ms.`
          : "Purge request failed before a response was received."
    };
  } finally {
    clearTimeout(timeout);
  }
}
