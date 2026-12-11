/**
 * The per-source ceiling on the server-rendered PUBLIC search pages.
 *
 * `GET /search` and `GET /blog/{tenantCode}/search` run a full-text query per
 * request and are `private, no-store` on purpose (an unbounded query key space
 * stays out of the edge cache), so every request reaches the origin and the
 * database. The sibling JSON endpoint `GET /api/v1/site-search/query` already
 * carries a per-IP limiter; this module gives the two pages the same ceiling
 * from the same configuration (`SITE_SEARCH_RATE_LIMIT_MAX` and
 * `SITE_SEARCH_RATE_LIMIT_WINDOW_SEC`), in a bucket of their own so a reader on
 * the page does not spend the API's allowance and the reverse.
 *
 * The check runs before any database work: a refusal costs one limiter call.
 * Every public search route under `src/pages` is pinned to this module, or to
 * the equivalent limiter, by `tests/public-search-guard.test.ts`.
 */
import { parsePositiveIntSetting } from "./env-thresholds";
import { checkSharedRateLimit, resolveClientIp } from "./rate-limit";

// The literal `process.env.NAME` spelling is kept because
// `config:env:coverage:check` cannot see a computed read. Parsed rather than
// coerced: a non-numeric value must not switch the limiter off.
const RATE_LIMIT_MAX = parsePositiveIntSetting(
  process.env.SITE_SEARCH_RATE_LIMIT_MAX,
  60,
  "SITE_SEARCH_RATE_LIMIT_MAX"
);
const RATE_LIMIT_WINDOW_SEC = parsePositiveIntSetting(
  process.env.SITE_SEARCH_RATE_LIMIT_WINDOW_SEC,
  60,
  "SITE_SEARCH_RATE_LIMIT_WINDOW_SEC"
);

/**
 * `null` when the request may proceed, otherwise the `429` HTML response the
 * page returns as is. `Retry-After` is set and the answer is never cached.
 */
export async function guardPublicSearchPage(
  request: Request,
  clientAddress: string | undefined
): Promise<Response | null> {
  const clientIp = resolveClientIp(request, clientAddress);
  const rateLimit = await checkSharedRateLimit(`site-search:page:${clientIp}`, {
    maxAttempts: RATE_LIMIT_MAX,
    windowMs: RATE_LIMIT_WINDOW_SEC * 1000
  });

  if (rateLimit.allowed) return null;

  return rateLimitedSearchResponse(rateLimit.retryAfterSec);
}

function rateLimitedSearchResponse(retryAfterSec: number): Response {
  // Fixed text: nothing from the request is reflected.
  return new Response(
    `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Too Many Requests</title></head>
<body><h1>Too Many Requests</h1><p>Too many search requests from this source. Try again later.</p></body>
</html>`,
    {
      status: 429,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "retry-after": String(retryAfterSec),
        "cache-control": "no-store"
      }
    }
  );
}
