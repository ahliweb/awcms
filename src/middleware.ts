import {
  isBackgroundRequest,
  withoutSessionActivity
} from "./modules/identity-access/application/session-activity";
import type { APIContext } from "astro";
import { defineMiddleware } from "astro:middleware";
import type { MiddlewareHandler } from "astro";

import { installExtensionPointSource } from "./modules/_shared/extension-point-source";
import { installEmailRecipientRingFromEnv } from "./modules/email/domain/email-recipient-ring-env";
import { listModules } from "./modules";
import { warmPasskeyCapabilities } from "./modules/identity-access/application/passkey-warmup";
import { installSocialChannelOAuthAdaptersFromEnv } from "./modules/social-publishing/infrastructure/social-oauth-adapters";
import { refuseUnauthenticatedApiBody } from "./lib/auth/api-body-authentication";
import { runWithCredentialSource } from "./lib/auth/presented-credential";
import { resolveSsrContext } from "./lib/auth/ssr-session";
import { getDatabaseClient } from "./lib/database/client";
import { annotateEdgeCache } from "./lib/edge-cache/runtime";
import type { Locale } from "./lib/i18n/locales";
import { applyAuthPageCacheHeaders } from "./lib/i18n/auth-page-locale";
import { coerceLocale } from "./lib/i18n/negotiate";
import {
  carryLocaleThroughRedirect,
  resolvePublicLocaleRoute
} from "./lib/i18n/public-locale-path";
import {
  LOCALE_COOKIE_NAME,
  resolveRequestLocale
} from "./lib/i18n/request-locale";
import { log } from "./lib/logging/logger";
import { instrumentHttpRequest } from "./lib/observability/http-request-metrics";
import { resolvePublicTenantByCode } from "./lib/tenant/public-tenant-resolver";
import {
  invalidIdempotencyKeyResponse,
  isIdempotencyKeyHeaderAcceptable
} from "./lib/security/idempotency-key-bound";
import { requiresAuthenticatedCallerBeforeBody } from "./lib/security/api-body-auth-boundary";
import {
  buildSecurityHeaders,
  documentKindForContentType,
  keepsRouteHeader
} from "./lib/security/security-headers";
import { resolvePublicFormChallengeCspOrigins } from "./lib/security/public-form-challenge";
import {
  checkRateLimit,
  rateLimitKeyForIp,
  resolveClientIp
} from "./lib/security/rate-limit";
import { answerPasswordHashBusy } from "./lib/auth/password-hash-gate";
import { isTurnstileRequired } from "./lib/security/turnstile";
import { resolveCorrelationIdValue } from "./lib/logging/correlation-id";
import { isVideoEmbedEnabled } from "./lib/security/video-embed";
import {
  answerUnstorableText,
  BODY_SIZE_HARD_CEILING_BYTES,
  bodyTooLargeResponse,
  checkContentLengthCeiling,
  refuseUnstorableUrl
} from "./lib/security/request-body-limit";
import {
  recordPublicNotFound,
  resolvePublicRedirectForRequest
} from "./modules/seo-distribution/presentation/redirect-middleware";

// Web composition root (ADR-0164): declared e-mail categories and WhatsApp
// templates resolve from the descriptors installed here.
installExtensionPointSource(listModules);

// Web composition root of the email recipient hash (ADR-0179 section 2, Issue
// #1663): the outbox, the suppression list and the provider-event intake hash
// under EMAIL_RECIPIENT_HASH_KEYS, which only a composition root reads.
installEmailRecipientRingFromEnv();

// Passkey verifier warm-up (ADR-0168 S3 prerequisite, Issue #1608): the
// algorithm probe generates key pairs synchronously (~40-70 ms), so it runs
// here, once per process, and never lazily inside a ceremony request. A no-op
// unless AUTH_PASSKEY_ENABLED=true.
warmPasskeyCapabilities();

// Web composition root of the provider authorisation adapters (Issue #1147):
// `channel_accounts` starts a flow only for a provider whose connector is
// installed here, and a connector is installed only while its own switch is on
// and the deployment is explicitly non-production (ADR-0174 Q10). A refusal is
// logged and the process still boots, with the connector unavailable.
for (const reason of installSocialChannelOAuthAdaptersFromEnv()) {
  log("warning", "channel_accounts.oauth_adapter.refused", { reason });
}

const PROTECTED_PREFIX = "/admin";
const API_PREFIX = "/api/";
const CORRELATION_ID_HEADER = "X-Correlation-ID";

/** `src/pages/500.ts`, which Astro renders in a second pass for a request that threw. */
const ERROR_PAGE_PATTERN = "/500";

function resolveCorrelationId(request: Request): string {
  return resolveCorrelationIdValue(request.headers.get(CORRELATION_ID_HEADER));
}

function applyResponseHeaders(
  response: Response,
  correlationId: string,
  pathname: string
): Response {
  response.headers.set(CORRELATION_ID_HEADER, correlationId);
  applyAuthPageCacheHeaders(pathname, response);

  for (const [name, value] of buildSecurityHeaders({
    isProduction: process.env.APP_ENV === "production",
    pathname,
    // Issue #1798 — an XML document (sitemap, feed) gets the XML policy so the
    // browser's XML viewer can draw; HTML and JSON keep the page policy.
    documentKind: documentKindForContentType(
      response.headers.get("content-type")
    ),
    // Issue #186 — opens the one Cloudflare Turnstile origin in the CSP ONLY on
    // a full-online deployment that requires Turnstile; false (no extra origin)
    // on every LAN/offline deployment.
    turnstileEnabled: isTurnstileRequired(),
    // ADR-0110 — opens the one `youtube-nocookie.com` origin in `frame-src`
    // ONLY when an operator asked for video embeds; false (no extra origin) on
    // every deployment that has not.
    videoEmbedEnabled: isVideoEmbedEnabled(),
    // Issue #1353 — the origins the enabled challenge provider's widget
    // declared; none when no provider is on (and on any error).
    challengeWidgetOrigins: resolvePublicFormChallengeCspOrigins()
  })) {
    if (keepsRouteHeader(name, response.headers.get(name))) continue;

    response.headers.set(name, value);
  }

  return response;
}

/**
 * ADR-0098 decision 3 — the locale-selection redirect.
 *
 * `307`, not `301`/`308`: the choice is made from a cookie that a reader can
 * change at any moment, so it must never be written into a browser's permanent
 * redirect cache. A `301` here would pin the first-ever visitor's language onto
 * that browser for the life of its cache, and the language switcher would look
 * broken with nothing in any log to explain it.
 *
 * `private, no-store` is what keeps the cookie out of the shared cache. It is
 * set here rather than left to `annotateEdgeCache`'s default because this
 * response is the ONE place a cookie influences a public body, and a default is
 * the wrong thing to rely on for that.
 */
function buildLocaleSelectionRedirect(target: URL): Response {
  return new Response(null, {
    status: 307,
    headers: {
      Location: target.pathname + target.search,
      "Cache-Control": "private, no-store"
    }
  });
}

/**
 * Rewrites a `seo_distribution` redirect's `Location` so a reader who arrived
 * on `/id/…` stays on `/id/…`. Returns the response untouched when there is
 * nothing to carry.
 */
function withLocaleCarriedThroughRedirect(
  response: Response,
  locale: Locale | null
): Response {
  const location = response.headers.get("Location");

  if (!locale || !location) {
    return response;
  }

  const carried = carryLocaleThroughRedirect(location, locale);

  if (carried === location) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.set("Location", carried);

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

/** `/blog/{tenantCode}/…` → `tenantCode`; `null` when the path names none. */
function readTenantCodeFromPath(pathname: string): string | null {
  return /^\/blog\/([^/]+)/.exec(pathname)?.[1] ?? null;
}

/**
 * The locale for a bare public URL, following ADR-0095's chain as far as a
 * request with no session can follow it: cookie → tenant default →
 * `Accept-Language` → `en`. The stored principal preference is skipped because
 * there is no principal — this is an anonymous public request, and the `/admin`
 * branch below is where a session exists to read one from.
 *
 * The tenant default costs one query, and it is paid ONLY here — on a bare URL
 * that is about to redirect, never on the prefixed URL that actually serves.
 * That keeps the promise the provisional-locale block above makes (a served
 * public request performs no extra query to know its language) while still
 * honouring the tenant's own default, which is the step an Indonesian tenant's
 * readers would notice missing.
 *
 * Fails OPEN, matching the redirect subsystem beside it: if the lookup throws,
 * the reader is redirected using cookie and `Accept-Language` alone rather than
 * being shown a 500 because a language preference could not be read.
 */
async function resolvePublicRedirectLocale(
  context: APIContext
): Promise<Locale> {
  const cookieValue = context.cookies.get(LOCALE_COOKIE_NAME)?.value ?? null;
  const acceptLanguage = context.request.headers.get("accept-language");
  const tenantCode = readTenantCodeFromPath(context.url.pathname);

  let tenantDefault: string | null = null;

  if (tenantCode && !coerceLocale(cookieValue)) {
    try {
      const tenant = await resolvePublicTenantByCode(
        getDatabaseClient(),
        tenantCode
      );

      tenantDefault = tenant?.defaultLocale ?? null;
    } catch (error) {
      log("warning", "i18n.public_locale.tenant_default_unavailable", {
        moduleKey: "i18n",
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  return resolveRequestLocale({
    cookieValue,
    tenantDefault,
    acceptLanguage
  });
}

/**
 * Guards `/admin/*` here (not in a nested layout component) — middleware
 * runs before any rendering starts, so redirecting here is the
 * stream-safe place to do it (a redirect thrown from inside an
 * already-rendering nested component fails).
 */
const handleRequest: MiddlewareHandler = async (context, nextHandler) => {
  /**
   * Every `next()` below answers a saturated password-hashing gate as the
   * same `503 AUTH_BUSY` instead of a 500, whichever route let the error
   * escape (Issue #1962), and a JSON body or an address with a character that
   * cannot be stored as a 400. Shadowing `next` keeps both call sites verbatim.
   */
  const next: typeof nextHandler = (...args) =>
    answerUnstorableText(() => {
      refuseUnstorableUrl(context.request.url);

      return answerPasswordHashBusy(() => nextHandler(...args));
    });

  context.locals.correlationId = resolveCorrelationId(context.request);

  /**
   * Provisional locale (ADR-0095 §"Keputusan 5"), set BEFORE any branch below so
   * that no route can observe `locals.locale` as undefined — including the two
   * branches that return early (body-size rejection, public redirect).
   *
   * Cookie and `Accept-Language` only at this point. The stored principal
   * preference needs a resolved session, which only the `/admin` branch has, so
   * that branch refines this value once it does. Doing it in two steps rather
   * than one is what keeps the cost of a locale off the public path: a public
   * request performs no extra query to know its language.
   */
  context.locals.locale = resolveRequestLocale({
    cookieValue: context.cookies.get(LOCALE_COOKIE_NAME)?.value ?? null,
    acceptLanguage: context.request.headers.get("accept-language")
  });

  const startedAtMs = performance.now();

  /**
   * Single exit point for every branch below (ADR-0042 §7). Routing every
   * RENDERED response — `/admin` and `/api` included — through the edge-cache
   * annotator is what guarantees no rendered response reaches Varnish
   * unlabelled: an undeclared path resolves to `surface_not_declared` and is
   * stamped `Cache-Control: private, no-store`. Varnish's built-in VCL would
   * otherwise cache an unlabelled `200` for its `default_ttl`, which on an
   * admin page is a cross-tenant disclosure. Annotation never throws and never
   * blocks.
   *
   * WHAT "RENDERED" EXCLUDES, AND WHY THAT IS SAFE (Issue #464)
   * ----------------------------------------------------------
   * This middleware does not run for a request the adapter's static handler
   * answers from `dist/client/` — it runs FIRST and only falls through to the
   * app when no file matches. So `public/**` and `_astro/**` are outside this
   * annotator, and this comment used to claim otherwise.
   *
   * That is tolerable for CACHING specifically, and only because of what those
   * files are: `_astro/**` is content-hashed output the adapter itself stamps
   * `public, max-age=31536000, immutable`, and `public/**` is unauthenticated
   * static content whose worst case at the edge is being cached for
   * `default_ttl` — no tenant is derivable from it. It would NOT be tolerable
   * for a path that varies by tenant or session, so a static file must never
   * become one.
   *
   * Security headers are a different matter and are NOT tolerable to skip:
   * `src/lib/server/standalone-entry.ts` applies the same
   * `buildSecurityHeaders()` to static responses before the adapter sees them.
   */
  const finalize = async (response: Response): Promise<Response> =>
    applyResponseHeaders(
      await annotateEdgeCache({
        request: context.request,
        pathname: context.url.pathname,
        searchParams: context.url.searchParams,
        response,
        publishedTenantId: context.locals.edgeCacheTenantId,
        originLatencyMs: performance.now() - startedAtMs,
        nowMs: Date.now()
      }),
      context.locals.correlationId,
      context.url.pathname
    );

  /**
   * The error page skips every step below (Issue #2283). They have run for the
   * request that failed, and the one that failed it, such as reading the
   * session, would fail again.
   */
  if (context.routePattern === ERROR_PAGE_PATTERN) {
    return finalize(await next());
  }

  if (
    context.url.pathname.startsWith(API_PREFIX) &&
    !checkContentLengthCeiling(context.request)
  ) {
    return finalize(bodyTooLargeResponse(BODY_SIZE_HARD_CEILING_BYTES));
  }

  /**
   * The `Idempotency-Key` header is bounded (1..255 visible ASCII) here, once,
   * before authentication and before any route reaches the database: the value
   * is stored in an indexed column, so an oversized one must be refused as
   * input rather than discovered as a database error. Ordering is pinned by
   * `tests/idempotency-key-bound.test.ts`.
   */
  if (
    context.url.pathname.startsWith(API_PREFIX) &&
    !isIdempotencyKeyHeaderAcceptable(context.request)
  ) {
    return finalize(invalidIdempotencyKeyResponse());
  }

  /**
   * Nothing parses an API request body before the caller has been
   * authenticated (`lib/security/api-body-auth-boundary.ts`).
   *
   * It sits here, immediately after the size ceiling and before every other
   * branch, because those two are the only checks that must precede reading
   * anything: too big, or nobody. 77 endpoints used to answer `Bearer nonsense`
   * with their full validation schema and left no decision-log row while doing
   * it — the ordering was per-route, so it was 77 separate opportunities to get
   * wrong rather than one place to get right.
   *
   * AUTHENTICATION only. The route's own chokepoint still decides what the
   * caller may do, in its own transaction.
   */
  if (
    requiresAuthenticatedCallerBeforeBody(
      context.request.method,
      context.url.pathname
    )
  ) {
    const refusal = await refuseUnauthenticatedApiBody(
      context.request,
      context.cookies,
      new Date()
    );

    if (refusal) return finalize(refusal);
  }

  // Public (non-`/admin`) branch: resolve a `seo_distribution` redirect BEFORE
  // serving, then serve, then best-effort record a 404 observation (ADR-0039).
  // FAIL-OPEN by construction: `resolvePublicRedirectForRequest` swallows every
  // fault to `null` (a redirect-subsystem error never becomes a 500 or blocks a
  // page), and the 404 capture runs AFTER the response is produced and never
  // throws. The `/admin` guard and the API body-ceiling above are untouched.
  //
  // The locale is no longer withheld here. ADR-0098 put it in the PATH, which
  // means it is part of the cache key, which is exactly the condition ADR-0095
  // §"Keputusan 5" named as the prerequisite. Redirect RULES are still matched
  // against the bare path (a slug change is not a language change), and the
  // reader's locale is carried across the hop by rewriting `Location` — see
  // `carryLocaleThroughRedirect`.
  if (!context.url.pathname.startsWith(PROTECTED_PREFIX)) {
    const localeRoute = resolvePublicLocaleRoute(context.url.pathname);

    /**
     * ADR-0098 decision 3 — selection happens by REDIRECT, never by variation.
     *
     * This is the one response in the public branch that reads a cookie, and it
     * is the one response that must never be cached: `buildLocaleSelectionRedirect`
     * stamps it `private, no-store`, so the cookie decides where a reader goes
     * without ever deciding what a shared cache holds. Only the prefixed
     * destination is cacheable.
     */
    if (localeRoute.action === "redirect") {
      const locale = await resolvePublicRedirectLocale(context);

      return finalize(
        buildLocaleSelectionRedirect(
          new URL(localeRoute.target(locale) + context.url.search, context.url)
        )
      );
    }

    /**
     * A prefixed URL: the PATH is authoritative, outranking the cookie that
     * `resolveRequestLocale` consulted above.
     *
     * This inversion is the whole safety property. If the cookie won here, two
     * readers of `/en/blog/acme` would get different bodies under one cache key
     * and the first one to miss would decide what the second sees — the
     * misdelivery ADR-0098 exists to make impossible. The URL is the key, so the
     * URL chooses the body.
     */
    if (localeRoute.action === "serve") {
      context.locals.locale = localeRoute.locale;
    }

    const barePathname =
      localeRoute.action === "serve"
        ? localeRoute.servePathname
        : context.url.pathname;
    const bareUrl = new URL(context.url);
    bareUrl.pathname = barePathname;

    const redirectResult = await resolvePublicRedirectForRequest(
      context.request,
      bareUrl,
      localeRoute.action === "serve" ? localeRoute.locale : null
    );

    if (redirectResult && "redirect" in redirectResult) {
      return finalize(
        withLocaleCarriedThroughRedirect(
          redirectResult.redirect,
          localeRoute.action === "serve" ? localeRoute.locale : null
        )
      );
    }

    const notFoundCapture =
      redirectResult && "capture" in redirectResult
        ? redirectResult.capture
        : null;

    // No rewrite. The prefixed URL is served by a REAL route
    // (`src/pages/[locale]/blog/…`), which is the ADR-0098 amendment.
    //
    // This line used to be `next(barePathname + context.url.search)`, and that
    // is the defect v10.0.0 shipped: a rewrite whose target is a PARAMETERISED
    // route resolves the route and computes its params correctly and then never
    // executes it — the catch-all answers instead, so every locale-prefixed
    // blog URL 404'd while every bare one redirected into it. Rewrites to
    // STATIC targets (`/login`, `/search`, `/robots.txt`) work, which is why
    // nothing else on the site was affected and why the shape of the bug was
    // not obvious. `src/lib/i18n/localised-route.ts` carries the measurements.
    //
    // Routes still read the reader's language from `locals.locale`, set above,
    // rather than from `Astro.url` — that contract is unchanged, and it is now
    // simply true rather than true-after-a-rewrite.
    const response = await next();

    if (notFoundCapture && response.status === 404) {
      await recordPublicNotFound(
        context.request,
        notFoundCapture,
        context.clientAddress
      );
    }

    return finalize(response);
  }

  const ssrContext = await resolveSsrContext(
    context.cookies,
    new Date(),
    context.locals.locale
  );

  if (!ssrContext) {
    return context.redirect("/login");
  }

  if (ssrContext instanceof Response) {
    // The browser tries again by itself, as `Retry-After` asks.
    ssrContext.headers.set(
      "Refresh",
      ssrContext.headers.get("Retry-After") ?? "1"
    );

    return finalize(ssrContext);
  }

  context.locals.ssrContext = ssrContext;

  /**
   * Refine the provisional locale now that a session exists (ADR-0095
   * §"Keputusan 5"). The cookie still wins — an explicit switch must take effect
   * on this device immediately, even when it disagrees with what is stored —
   * but a reader on a NEW device, with no cookie yet, now gets the language they
   * chose somewhere else, and a reader who chose nothing gets their tenant's
   * default before `Accept-Language` is consulted.
   */
  context.locals.locale = resolveRequestLocale({
    cookieValue: context.cookies.get(LOCALE_COOKIE_NAME)?.value ?? null,
    storedPreference: ssrContext.display.preferredLocale,
    tenantDefault: ssrContext.display.tenantDefaultLocale,
    acceptLanguage: context.request.headers.get("accept-language")
  });

  return finalize(await next());
};

/**
 * Issue #1287 — the one chokepoint for HTTP count and latency. Wrapping the
 * whole handler (rather than each `return` inside it) means the early
 * rejections, the redirects and a thrown error are all recorded, and a new
 * branch added to `handleRequest` later is covered without anyone remembering.
 * Labels use Astro's static route pattern, never the URL; see
 * `src/lib/observability/http-request-metrics.ts`.
 *
 * The error page is not recorded: the request that failed already is, as a 500
 * of its own route.
 */
export const onRequest = defineMiddleware((context, next) => {
  if (context.routePattern === ERROR_PAGE_PATTERN) {
    return handleRequest(context, next);
  }

  return instrumentHttpRequest(
    { method: context.request.method, routePattern: context.routePattern },
    // #1642 — an automatic request (`x-awcms-background: 1`, set by the admin
    // polling clients) is checked for liveness but does not slide the
    // session's inactivity clock.
    //
    // The credential scope counts failed credentials per source, for every path
    // that reads one (`lib/auth/presented-credential.ts`).
    () =>
      runWithCredentialSource(
        {
          key: () =>
            rateLimitKeyForIp(
              resolveClientIp(context.request, context.clientAddress)
            ),
          count: checkRateLimit
        },
        async () =>
          (isBackgroundRequest(context.request)
            ? await withoutSessionActivity(() => handleRequest(context, next))
            : await handleRequest(context, next)) as Response
      )
  );
});
