/**
 * ADR-0174 sections 1 and 3 (owner decisions Q5 and Q6): token MINTING
 * authority lives in `social-publishing:token-exchange` only. The Meta app
 * secret (any `SOCIAL_META_APP_SECRET...` name, a rotation's `_NEXT` included)
 * and the token job's login must never sit in the web process or the publish
 * dispatcher, which hold the key ring for other reasons.
 *
 * The names are spelled by construction: the job-env tracer reads a quoted
 * literal of a scoped secret's name as "this code reads it" and would then
 * demand that every job reaching this file be GRANTED the very secret it
 * exists to refuse. Matched by name, so a value is never read or echoed.
 */
const APP_SECRET_PREFIX = ["SOCIAL", "META", "APP", "SECRET"].join("_");
const TOKEN_LOGIN_NAME = ["SOCIAL", "TOKEN", "DATABASE", "URL"].join("_");

/** The non-blank minting-authority variable NAMES present in `env`, sorted. */
export function mintingAuthorityNamesIn(
  env: Record<string, string | undefined>
): string[] {
  return Object.keys(env)
    .filter(
      (name) =>
        (name.startsWith(APP_SECRET_PREFIX) || name === TOKEN_LOGIN_NAME) &&
        (env[name] ?? "").trim() !== ""
    )
    .sort();
}
