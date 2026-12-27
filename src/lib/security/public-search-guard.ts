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
import {
  checkSharedRateLimit,
  rateLimitKeyForIp,
  resolveClientIp
} from "./rate-limit";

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
  const rateLimit = await checkSharedRateLimit(
    `site-search:page:${rateLimitKeyForIp(clientIp)}`,
    {
      maxAttempts: RATE_LIMIT_MAX,
      windowMs: RATE_LIMIT_WINDOW_SEC * 1000
    }
  );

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

/**
 * Hard upper bound on a public search term. This MUST equal the site-search
 * module's `MAX_QUERY_LENGTH` (ADR-0040 §5); `tests/public-search-guard.test.ts`
 * pins the two together. It is restated here, not imported, because a blog
 * route importing `modules/site-search` would be a dependency edge from
 * `blog_content` to `site_search`, and ADR-0040 §2 forbids that direction
 * (content declares, the aggregator discovers).
 */
export const PUBLIC_SEARCH_TERM_MAX_LENGTH = 128;

export type BoundedSearchTerm =
  { ok: true; value: string } | { ok: false; reason: "too_long" };

/**
 * Bound a raw public search term: C0 control characters and DEL become spaces
 * (written with `charCodeAt`, not a control-character regex literal), runs of
 * whitespace collapse, the result is trimmed, and a term over the cap is
 * refused rather than truncated. A missing or blank term is `{ ok: true,
 * value: "" }`: callers render the empty search form.
 */
export function boundPublicSearchTerm(raw: string | null): BoundedSearchTerm {
  if (raw === null) return { ok: true, value: "" };

  let spaced = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    spaced += code <= 0x1f || code === 0x7f ? " " : raw[i];
  }

  const value = spaced.replace(/\s+/g, " ").trim();

  if (value.length > PUBLIC_SEARCH_TERM_MAX_LENGTH) {
    return { ok: false, reason: "too_long" };
  }

  return { ok: true, value };
}
