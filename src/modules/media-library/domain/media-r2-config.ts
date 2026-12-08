/**
 * `NEWS_MEDIA_R2_*` configuration gate (Issue #632, epic `news_portal`
 * #631-#642/#649). Pure — no `process.env` reads here; callers
 * (`scripts/validate-env.ts`, `scripts/security-readiness.ts`,
 * `application/apply-news-portal-preset.ts`) pass in whatever `env` they
 * were given. Same split as `visitor-analytics/domain/visitor-analytics-config.ts`
 * and `email/domain/email-config.ts`.
 *
 * ## Naming — a deliberate deviation from Issue #632's own body text
 *
 * Issue #632's body literally lists `CLOUDFLARE_ACCOUNT_ID`,
 * `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_NEWS_IMAGE_BUCKET`,
 * `R2_NEWS_IMAGE_PUBLIC_BASE_URL`, etc. **This file intentionally does
 * NOT use those names.** `R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY` are the
 * EXACT names `sync-storage` already uses (`object-storage-uploader.ts`,
 * Issue #436) for its own, unrelated, *private* object queue bucket. Reusing
 * them here would make news-portal media and sync-storage share literally
 * the same credential — precisely the single-point-of-compromise risk
 * Issue #631's architecture doc was written to prevent (see
 * `docs/awcms-mini/news-portal/full-online-r2-architecture.md` §2,
 * "Keputusan kunci #1" in `.claude/skills/awcms-news-portal/SKILL.md`).
 *
 * Every var below instead follows §4 of that document EXACTLY as written
 * there (`NEWS_MEDIA_R2_*` prefix) — this is the authoritative source, not
 * the issue body. Note the architecture doc's §4 table does NOT include a
 * separate `NEWS_MEDIA_R2_CUSTOM_DOMAIN` var (§11 clarifies
 * `NEWS_MEDIA_R2_PUBLIC_BASE_URL` already IS the custom-domain URL) — this
 * file follows the doc, not a broader reading of the issue body.
 *
 * ## Split by what a job may read (Issue #1132)
 *
 * This file resolves the credentials, so a job that imports it can reach
 * `NEWS_MEDIA_R2_ACCESS_KEY_ID` / `NEWS_MEDIA_R2_SECRET_ACCESS_KEY`.
 * The settings that carry no secret (public base URL, bucket, limits) live in
 * `media-r2-public-config.ts`, which this file composes and re-exports; a caller
 * that only needs those imports it instead. The check that compares the pair
 * against `sync-storage`'s own `R2_*` pair lives in `media-r2-separation.ts`,
 * because it is the only code here that reads those.
 */
import {
  NEWS_MEDIA_R2_DISALLOWED_MIME_TYPE_DEFAULT,
  NEWS_MEDIA_R2_KNOWN_MIME_TYPES,
  NEWS_MEDIA_R2_HARD_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS,
  NEWS_MEDIA_R2_MAX_PRESIGNED_UPLOAD_TTL_SECONDS,
  NEWS_MEDIA_R2_MIN_ORPHAN_GRACE_DAYS,
  parsePositiveInt,
  resolveNewsMediaR2PublicConfig,
  type NewsMediaR2PublicConfig
} from "./media-r2-public-config";

// Kept importable from here: every existing caller (and test) reaches these
// through this file, and none of them is a credential.
export {
  NEWS_MEDIA_R2_HARD_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS,
  NEWS_MEDIA_R2_DEFAULTS,
  NEWS_MEDIA_R2_DEFAULT_ALLOWED_MIME_TYPES,
  NEWS_MEDIA_R2_DISALLOWED_MIME_TYPE_DEFAULT,
  NEWS_MEDIA_R2_KNOWN_MIME_TYPES,
  NEWS_MEDIA_R2_MAX_PRESIGNED_UPLOAD_TTL_SECONDS,
  NEWS_MEDIA_R2_MIN_ORPHAN_GRACE_DAYS,
  parsePositiveInt
} from "./media-r2-public-config";

/**
 * Required only when `NEWS_MEDIA_R2_ENABLED=true` — mirrors
 * `R2_REQUIRED_WHEN_ENABLED` in `scripts/validate-env.ts` (the existing
 * `sync-storage` R2 conditional check), same shape, different var names,
 * one extra key (`NEWS_MEDIA_R2_PUBLIC_BASE_URL` — news media is public by
 * design, sync-storage's bucket never is, so it has no public-base-URL
 * concept at all).
 */
export const NEWS_MEDIA_R2_REQUIRED_WHEN_ENABLED = [
  "NEWS_MEDIA_R2_ACCOUNT_ID",
  "NEWS_MEDIA_R2_ACCESS_KEY_ID",
  "NEWS_MEDIA_R2_SECRET_ACCESS_KEY",
  "NEWS_MEDIA_R2_BUCKET",
  "NEWS_MEDIA_R2_PUBLIC_BASE_URL"
] as const;

/**
 * ADR-0186 section 3: what private media needs ONCE `NEWS_MEDIA_R2_ENABLED=true`.
 * A SEPARATE bucket and its OWN key pair scoped to that bucket, so that the
 * credential that can sign a read of private bytes cannot also write the public
 * bucket and vice versa. The account id is shared with the public block (one
 * Cloudflare account hosts both buckets).
 *
 * This list is NOT part of `NEWS_MEDIA_R2_REQUIRED_WHEN_ENABLED`: private media
 * is opt-in, and a deployment without it is fully valid (it reports private
 * media as UNAVAILABLE, which is the fail-closed answer).
 */
export const NEWS_MEDIA_R2_PRIVATE_REQUIRED_WHEN_USED = [
  "NEWS_MEDIA_R2_ACCOUNT_ID",
  "NEWS_MEDIA_R2_PRIVATE_BUCKET",
  "NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID",
  "NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY"
] as const;

/**
 * The private bucket's credentials (ADR-0186 section 3). Resolved ONLY here and
 * only by `resolveNewsMediaR2PrivateConfig`: `ops/run-job.sh` hands a job every
 * secret its import graph reaches, so `tests/jobs-env-scoped-reach.test.ts`
 * holds these two names web-only (`READER_FILE_EXCUSES` names that one function
 * as the sole reader in this file). A job that imports this file for the public
 * block therefore is NOT granted them.
 */
export type NewsMediaR2PrivateConfig = {
  enabled: boolean;
  accountId: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
};

export type NewsMediaR2Config = NewsMediaR2PublicConfig & {
  accessKeyId: string;
  secretAccessKey: string;
};

function isSet(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Resolves the full config from `env`: the non-credential settings from
 * `resolveNewsMediaR2PublicConfig` plus the access key pair. Never throws —
 * malformed values are reported by `checkNewsMediaR2Config`
 * (`scripts/validate-env.ts`), not here.
 *
 * A caller that does not use `accessKeyId` / `secretAccessKey` should call
 * `resolveNewsMediaR2PublicConfig` instead (Issue #1132).
 */
export function resolveNewsMediaR2Config(
  env: NodeJS.ProcessEnv = process.env
): NewsMediaR2Config {
  return {
    ...resolveNewsMediaR2PublicConfig(env),
    accessKeyId: env.NEWS_MEDIA_R2_ACCESS_KEY_ID ?? "",
    secretAccessKey: env.NEWS_MEDIA_R2_SECRET_ACCESS_KEY ?? ""
  };
}

/** The private bucket's config (ADR-0186). Never throws; an unset value is the empty string. */
export function resolveNewsMediaR2PrivateConfig(
  env: NodeJS.ProcessEnv = process.env
): NewsMediaR2PrivateConfig {
  const publicConfig = resolveNewsMediaR2PublicConfig(env);

  return {
    enabled: publicConfig.enabled,
    accountId: publicConfig.accountId,
    bucket: publicConfig.privateBucket,
    accessKeyId: env.NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID ?? "",
    secretAccessKey: env.NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY ?? ""
  };
}

/**
 * The private-media variables that are missing or blank. It does NOT consult
 * `NEWS_MEDIA_R2_ENABLED` (the caller decides what "disabled" means); a caller
 * asking "can I serve private media" uses `evaluatePrivateMediaReadiness`.
 */
export function findMissingNewsMediaR2PrivateVars(
  env: NodeJS.ProcessEnv = process.env
): string[] {
  return NEWS_MEDIA_R2_PRIVATE_REQUIRED_WHEN_USED.filter(
    (name) => !isSet(env[name])
  );
}

/**
 * The presigned-GET lifetime actually granted (ADR-0186 section 6).
 *
 * - A request that is a positive INTEGER is honoured up to the ceiling and is
 *   LOWERED to it above that (`clamped: true`); it is never an error, so a
 *   client cannot use a refusal to probe the limit, and the response states the
 *   TTL really granted.
 * - Absent, zero, negative, fractional, non-finite or non-numeric takes the
 *   deployment default (`clamped: false`: the caller asked for nothing usable).
 * - The default is itself held under the ceiling, so a mis-set default can never
 *   exceed it (`isPresignedDownloadTtlTooLong` is what tells the operator).
 */
export function boundPresignedDownloadTtlSeconds(
  requested: unknown,
  limits: {
    presignedDownloadTtlSeconds: number;
    maxPresignedDownloadTtlSeconds: number;
  }
): { ttlSeconds: number; clamped: boolean } {
  const ceiling = limits.maxPresignedDownloadTtlSeconds;
  const defaultTtl = Math.min(limits.presignedDownloadTtlSeconds, ceiling);

  if (
    typeof requested === "number" &&
    Number.isSafeInteger(requested) &&
    requested > 0
  ) {
    return requested > ceiling
      ? { ttlSeconds: ceiling, clamped: true }
      : { ttlSeconds: requested, clamped: false };
  }

  return { ttlSeconds: defaultTtl, clamped: false };
}

/**
 * `true` when `NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS` exceeds the ceiling
 * (`NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS`, default 900). The
 * endpoint holds the default under the ceiling regardless, so this is a
 * `security:readiness` WARNING about a misconfiguration, not a hole.
 */
export function isPresignedDownloadTtlTooLong(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (env.NEWS_MEDIA_R2_ENABLED !== "true") return false;

  const config = resolveNewsMediaR2PublicConfig(env);

  return (
    config.presignedDownloadTtlSeconds > config.maxPresignedDownloadTtlSeconds
  );
}

/**
 * `true` when `NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS` asks for a
 * ceiling above the code's absolute one. The endpoint ignores the excess
 * (`min(env, 900)`), so this is a configuration that says more than the system
 * does; `security:readiness` reports it.
 */
export function isPresignedDownloadCeilingAboveHardMax(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const requested = parsePositiveInt(
    env.NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS
  );

  return (
    requested !== undefined &&
    requested > NEWS_MEDIA_R2_HARD_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS
  );
}

export function isNewsMediaR2Enabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return resolveNewsMediaR2Config(env).enabled;
}

/**
 * Required keys missing/empty when `NEWS_MEDIA_R2_ENABLED=true`. Empty
 * array when disabled (nothing required) or fully configured.
 */
export function findMissingNewsMediaR2Vars(
  env: NodeJS.ProcessEnv = process.env
): string[] {
  if (env.NEWS_MEDIA_R2_ENABLED !== "true") return [];

  return NEWS_MEDIA_R2_REQUIRED_WHEN_ENABLED.filter(
    (name) => !isSet(env[name])
  );
}

/** `true` when the configured allow-list contains the disallowed-by-default SVG MIME type. */
export function allowsSvgMimeType(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return resolveNewsMediaR2Config(env).allowedMimeTypes.includes(
    NEWS_MEDIA_R2_DISALLOWED_MIME_TYPE_DEFAULT
  );
}

/**
 * Allow-list entries outside `NEWS_MEDIA_R2_KNOWN_MIME_TYPES` (Issue #635)
 * — misconfigured/unsafe/non-image entries the MIME sniffer could never
 * accept regardless. Empty when disabled or fully within the known set.
 */
export function findUnknownNewsMediaR2MimeTypes(
  env: NodeJS.ProcessEnv = process.env
): string[] {
  if (env.NEWS_MEDIA_R2_ENABLED !== "true") return [];

  const known: readonly string[] = NEWS_MEDIA_R2_KNOWN_MIME_TYPES;

  return resolveNewsMediaR2Config(env).allowedMimeTypes.filter(
    (mimeType) => !known.includes(mimeType)
  );
}

/**
 * `true` when `NEWS_MEDIA_R2_PRESIGNED_UPLOAD_TTL_SECONDS` exceeds
 * `NEWS_MEDIA_R2_MAX_PRESIGNED_UPLOAD_TTL_SECONDS` (Issue #635). `false`
 * when disabled or unset (falls back to the safe default).
 */
export function isPresignedUploadTtlTooLong(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (env.NEWS_MEDIA_R2_ENABLED !== "true") return false;

  return (
    resolveNewsMediaR2Config(env).presignedUploadTtlSeconds >
    NEWS_MEDIA_R2_MAX_PRESIGNED_UPLOAD_TTL_SECONDS
  );
}

/**
 * `true` when `NEWS_MEDIA_R2_ORPHAN_GRACE_DAYS` is set below
 * `NEWS_MEDIA_R2_MIN_ORPHAN_GRACE_DAYS` (Issue #690, `r2-backup-lifecycle.md`
 * §3's "minimum 30 hari"). `false` when disabled or unset (falls back to the
 * safe default, which already equals the floor).
 */
export function isOrphanGraceTooShort(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (env.NEWS_MEDIA_R2_ENABLED !== "true") return false;

  return (
    resolveNewsMediaR2Config(env).orphanGraceDays <
    NEWS_MEDIA_R2_MIN_ORPHAN_GRACE_DAYS
  );
}

/**
 * A trailing "." makes a hostname a fully-qualified DNS name that
 * resolves IDENTICALLY to the same name without the dot (DNS root label —
 * `abc.r2.dev.` and `abc.r2.dev` are the same host to any resolver/
 * browser), but `new URL(...).hostname` preserves it literally, which
 * would otherwise let a one-character trailing-dot variant silently slip
 * past both the `.r2.dev` suffix check and the exact loopback-string
 * checks below (reviewer + security-auditor finding, PR #665 re-review).
 * Normalize it away before either check runs.
 */
function stripTrailingDot(hostname: string): string {
  return hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
}

/**
 * Hostnames Cloudflare R2 assigns automatically for a bucket that has NO
 * custom domain mapped — architecture doc §11: "bukan URL `r2.dev` bawaan
 * (yang tidak stabil untuk produksi dan tidak mendukung caching/branding
 * kustom)". Matches the exact `<bucket-hash>.r2.dev` pattern R2 issues,
 * not merely "contains r2.dev" (avoids a false positive against a
 * legitimate custom domain that happens to contain that substring
 * elsewhere in its path).
 */
function isR2DevHost(hostname: string): boolean {
  return /\.r2\.dev$/i.test(stripTrailingDot(hostname));
}

/**
 * Loopback hosts — never a legitimate production public media domain.
 * Covers IPv4 (`127.0.0.1`, unbracketed), IPv6 (`::1`, both bracketed
 * `[::1]` — the form `new URL(...).hostname` actually returns for an IPv6
 * host — and unbracketed), `0.0.0.0` (binds-to-all-interfaces, not a
 * routable address either), and `localhost`, all case-insensitively
 * (IPv6 literals are lowercased by `URL` already, but `localhost` is not).
 */
function isLoopbackHost(hostname: string): boolean {
  const normalized = stripTrailingDot(hostname).toLowerCase();

  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "0.0.0.0" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

export type NewsMediaR2PublicBaseUrlProductionUnsafeReason =
  "r2_dev_default_domain" | "loopback_host" | "unparseable_url";

/**
 * `null` when the URL is safe for production use (or n/a — see callers);
 * otherwise the specific reason it is NOT safe (Issue #635, architecture
 * doc §11). Pure URL-hostname inspection — does not itself decide whether
 * "production" applies; callers (`security-readiness.ts`) gate that on
 * `APP_ENV === "production"`.
 */
export function findNewsMediaR2PublicBaseUrlProductionUnsafeReason(
  publicBaseUrl: string
): NewsMediaR2PublicBaseUrlProductionUnsafeReason | null {
  let hostname: string;

  try {
    hostname = new URL(publicBaseUrl).hostname;
  } catch {
    return "unparseable_url";
  }

  if (isLoopbackHost(hostname)) return "loopback_host";
  if (isR2DevHost(hostname)) return "r2_dev_default_domain";

  return null;
}
