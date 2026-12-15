/**
 * Which hosts a Web Push endpoint may name (Issue #466 follow-up).
 *
 * A Web Push endpoint is a URL minted by the browser vendor's push service, so
 * a deployment only ever needs to POST to a short, well-known set of hosts. The
 * endpoint arrives from an authenticated client, though, and the dispatcher
 * sends to it with the network position of a worker that holds a database
 * connection. Accepting any public DNS name left the destination entirely in
 * the registrant's hands; this list narrows it to the push services.
 *
 * Matching is by host SUFFIX on a label boundary: `updates.push.services.
 * mozilla.com` matches `push.services.mozilla.com`, and `evilpush.services.
 * mozilla.com.example` and `xpush.services.mozilla.com` do not.
 *
 * The list is enforced twice, on purpose: when a subscription is registered
 * (so a bad endpoint is refused with a clear message) and when the default
 * client sends (so a row stored before the list existed, or one the list later
 * narrowed, is never delivered to).
 *
 * Pure module: no database, no network, no DNS.
 */

/**
 * The push services browsers use today. FCM serves Chrome, Edge, Opera, Brave
 * and Samsung Internet; Mozilla serves Firefox; WNS serves Edge on Windows;
 * Apple serves Safari. `PUSH_WEB_PUSH_ALLOWED_HOST_SUFFIXES` adds to this list,
 * never replaces it.
 */
export const DEFAULT_WEB_PUSH_HOST_SUFFIXES: readonly string[] = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "push.services.mozilla.com",
  "notify.windows.com",
  "push.apple.com"
];

/** A DNS name: letters, digits and hyphens in labels, at least two labels. */
const HOST_SUFFIX_PATTERN =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * The default list plus the operator's additions
 * (`PUSH_WEB_PUSH_ALLOWED_HOST_SUFFIXES`, comma separated). An entry that is not
 * a plain DNS name (an IP literal, a wildcard, a URL, a single label such as
 * `com`) is ignored rather than widening the list.
 */
export function resolveWebPushHostSuffixes(
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const extra = (env.PUSH_WEB_PUSH_ALLOWED_HOST_SUFFIXES ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase().replace(/\.$/, ""))
    .filter((entry) => HOST_SUFFIX_PATTERN.test(entry));

  return [...new Set([...DEFAULT_WEB_PUSH_HOST_SUFFIXES, ...extra])];
}

/** Is `hostname` one of `suffixes` or a subdomain of one? */
export function isAllowedWebPushHost(
  hostname: string,
  suffixes: readonly string[] = DEFAULT_WEB_PUSH_HOST_SUFFIXES
): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");

  return suffixes.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`)
  );
}

/** Is `endpoint` an `https:` URL whose host is on the list? A string that does not parse is not allowed. */
export function isAllowedWebPushEndpoint(
  endpoint: string,
  suffixes: readonly string[] = resolveWebPushHostSuffixes()
): boolean {
  let url: URL;

  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }

  return (
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    isAllowedWebPushHost(url.hostname, suffixes)
  );
}
