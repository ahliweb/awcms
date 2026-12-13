/**
 * The mail this module sends (ADR-0103).
 *
 * ## The template key is a `derived.*` category
 *
 * `email`'s base categories are fixed; a domain module declares its own in its
 * descriptor (`emailTemplateCategories`, ADR-0164) with an explicit variable
 * allow-list.
 * The allow-list is what stops a template author interpolating something the
 * renderer was never told about — an unrecognised variable is a validation
 * error, never "no restriction".
 *
 * Two variables and no more. `confirmUrl` carries the bearer token, and
 * `siteName` is what makes the mail recognisable to somebody who subscribes to
 * several newsrooms. An address is deliberately NOT a variable: the message is
 * already addressed to it, and putting it in the body would put it in the
 * rendered copy the outbox retains.
 *
 * Pure module: no database, no I/O.
 */

import {
  declaredSiteScheme,
  resolveDeclaredOrigin
} from "../../../lib/http/site-origin";
import type { NewsletterOriginDecision } from "./newsletter-cors";

export const NEWSLETTER_CONFIRMATION_TEMPLATE_KEY =
  "derived.newsletter_confirmation";

export const NEWSLETTER_CONFIRMATION_VARIABLES = [
  "confirmUrl",
  "siteName"
] as const;

/**
 * The path a subscriber follows from their inbox.
 *
 * A GET-able page rather than a POST-only endpoint, because an email client
 * offers a link and nothing else. The page is what turns the click into the
 * confirming request.
 */
export const NEWSLETTER_CONFIRM_PATH = "/newsletter/confirm";
export const NEWSLETTER_UNSUBSCRIBE_PATH = "/newsletter/unsubscribe";

function buildTokenUrl(origin: string, path: string, token: string): string {
  const url = new URL(path, origin);
  url.searchParams.set("token", token);
  return url.toString();
}

export function buildConfirmationUrl(origin: string, token: string): string {
  return buildTokenUrl(origin, NEWSLETTER_CONFIRM_PATH, token);
}

export function buildUnsubscribeUrl(origin: string, token: string): string {
  return buildTokenUrl(origin, NEWSLETTER_UNSUBSCRIBE_PATH, token);
}

/**
 * Which origin the confirmation link points at (ADR-0118).
 *
 * - GRANTED cross-origin request: the caller's own origin. Safe to echo because
 *   it is not taken on trust: the request only reached this branch because that
 *   hostname resolved a tenant through `awcms_tenant_domains`.
 * - SAME-ORIGIN request: the tenant's primary verified domain
 *   (`tenantDomainHostname`, read from `awcms_tenant_domains` by the caller), so
 *   a subscriber on the tenant's own site gets a link back to that site. The
 *   request's `Host`/`X-Forwarded-Host` is never consulted: it is data the
 *   sender chose, the table is data the tenant verified. A tenant with no
 *   verified domain (`null`: the offline/LAN profile) gets the declared origin.
 * - Anything else: the operator-declared origin (`APP_URL`).
 *
 * The scheme of a domain-derived origin is the declared one (`APP_URL`'s), and
 * `https` when none is declared: the table stores no scheme, and every host of
 * one deployment sits behind the same TLS termination.
 *
 * `NEWSLETTER_CONFIRM_PATH` is served by the public site in front of this
 * deployment (ADR-0070), not by this repo.
 *
 * Pure: the lookup is the caller's job, so this stays testable without a database.
 */
export function resolveConfirmationOrigin(
  decision: NewsletterOriginDecision,
  tenantDomainHostname: string | null,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (decision.kind === "granted") {
    return decision.origin;
  }

  if (decision.kind === "same_origin" && tenantDomainHostname) {
    const fromDomain = originForHostname(tenantDomainHostname, env);

    if (fromDomain) {
      return fromDomain;
    }
  }

  return resolveDeclaredOrigin(env);
}

/** `null` when the stored hostname does not round-trip as a bare host. */
function originForHostname(
  hostname: string,
  env: NodeJS.ProcessEnv
): string | null {
  try {
    const parsed = new URL(
      `${declaredSiteScheme(env) ?? "https"}://${hostname}`
    );

    return parsed.hostname === hostname.toLowerCase() && parsed.port === ""
      ? parsed.origin
      : null;
  } catch {
    return null;
  }
}
