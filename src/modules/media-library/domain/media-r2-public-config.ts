/**
 * The NON-credential half of the `NEWS_MEDIA_R2_*` configuration (Issue #1132).
 *
 * `media-r2-config.ts` resolves the whole block, including the R2 access key pair.
 * A scheduled job that only needs the public base URL (`blog:ads:ingest` builds
 * an object's URL from it and nothing else) would therefore import a file that
 * reads the credentials, and `ops/run-job.sh` hands a job every secret its import
 * graph can reach (Issue #1120). This file reads the settings and NEVER a
 * credential, and imports nothing that does, so a job that imports only this
 * file is not granted `NEWS_MEDIA_R2_ACCESS_KEY_ID` / `NEWS_MEDIA_R2_SECRET_ACCESS_KEY`.
 *
 * Do not add a credential read here, and do not import `media-r2-config.ts` or
 * `media-r2-separation.ts` from here: `tests/jobs-env-scoped-reach.test.ts` holds
 * the job grants to the import graph and fails on the first such edge. The full
 * resolver, `resolveNewsMediaR2Config()`, composes this one with the credential
 * pair, so the two cannot drift: every non-credential field comes from here.
 *
 * Pure — no `process.env` reads outside the `env` argument.
 */

export const NEWS_MEDIA_R2_DEFAULT_ALLOWED_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif"
] as const;

/** SVG is deliberately excluded by default — see architecture doc §9 (XSS via embedded `<script>`). */
export const NEWS_MEDIA_R2_DISALLOWED_MIME_TYPE_DEFAULT = "image/svg+xml";

/**
 * Every MIME type this codebase actually knows how to reason about for
 * `NEWS_MEDIA_R2_ALLOWED_MIME_TYPES` (Issue #635): the four raster types
 * `news-media-mime-sniffer.ts` can sniff from magic bytes, PLUS
 * `image/svg+xml` (excluded by default above, but a real, deliberate
 * override path exists for it — `checkNewsMediaR2SvgNotAllowed`,
 * `scripts/security-readiness.ts` — so it belongs in the "known" set, not
 * the "unknown/unsafe" one). An operator listing anything OUTSIDE this set
 * (`text/html`, `application/octet-stream`, a typo, ...) has misconfigured
 * the allow-list: the sniffer can never accept such an upload (every real
 * upload would fail-safe reject at `finalize`), so config:validate treats
 * it as a hard error rather than a silent no-op, per Issue #635's
 * acceptance criteria ("Allowed MIME types include unsafe/non-image
 * types").
 */
export const NEWS_MEDIA_R2_KNOWN_MIME_TYPES = [
  ...NEWS_MEDIA_R2_DEFAULT_ALLOWED_MIME_TYPES,
  NEWS_MEDIA_R2_DISALLOWED_MIME_TYPE_DEFAULT
] as const;

/**
 * Upper bound for `NEWS_MEDIA_R2_PRESIGNED_UPLOAD_TTL_SECONDS` (Issue #635).
 * Architecture doc §8 describes the default (300s/5min) as "short-lived —
 * enough for one interactive upload, too short to be useful to a leaked
 * URL long after being generated." A presigned PUT URL is not single-use
 * (§8's own residual-risk note), so the whole TTL-based mitigation
 * degrades the longer the window is — 1 hour is a generous ceiling that
 * still keeps that property meaningful (an operator who needs longer has a
 * different problem, e.g. a slow client upload path, not a config this
 * check should silently accommodate).
 */
export const NEWS_MEDIA_R2_MAX_PRESIGNED_UPLOAD_TTL_SECONDS = 3600;

/**
 * Floor for the age at which the reconciliation fails a never-finalized upload
 * session (Issue #1841). The database refuses (`sql/920`, the `awcms_worker`
 * status guard) to let that role fail a row younger than one hour, which is the
 * longest a presigned upload can be in flight
 * (`NEWS_MEDIA_R2_MAX_PRESIGNED_UPLOAD_TTL_SECONDS`); the extra five minutes
 * absorb the clock skew between the job (which computes its cutoff) and the
 * database (whose `now()` the guard reads). A smaller operator value is raised
 * to this one by `effectivePendingTtlMinutes`.
 */
export const NEWS_MEDIA_R2_MIN_PENDING_TTL_MINUTES = 65;

/** The pending TTL the reconciliation really uses: never below the database floor. */
export function effectivePendingTtlMinutes(configured: number): number {
  return Math.max(configured, NEWS_MEDIA_R2_MIN_PENDING_TTL_MINUTES);
}

/**
 * Floor for `NEWS_MEDIA_R2_ORPHAN_GRACE_DAYS` (Issue #690,
 * `r2-backup-lifecycle.md` §3: "Masa tenggang minimum 30 hari sebelum hapus
 * fisik, dapat dikonfigurasi operator"). Unlike
 * `NEWS_MEDIA_R2_MAX_PRESIGNED_UPLOAD_TTL_SECONDS` (a ceiling), this is a
 * FLOOR — the doc's own "minimum 30 hari" language, not a suggested default
 * an operator is free to shrink arbitrarily. `isOrphanGraceTooShort` reports
 * a value below this as unsafe (`security:readiness`, warning severity —
 * same non-blocking-but-flagged pattern as `isPresignedUploadTtlTooLong`).
 */
export const NEWS_MEDIA_R2_MIN_ORPHAN_GRACE_DAYS = 30;

/**
 * Default maximum size of one uploaded image: 2 MiB (Issue #1221).
 *
 * It was 10 MiB, and nothing in the browser helped a person stay under it.
 * 2 MiB is the default because the admin uploader now compresses oversize
 * JPEG/PNG/WebP in the browser before sending them (`src/lib/ui/media-image-
 * compression-*.ts`), so an ordinary 3-8 MB phone photo is accepted instead of
 * refused. The SERVER is still the source of truth: this cap is enforced
 * exactly as before, on the claimed `byteSize` when the session is created and
 * on the real object size at finalize, so a client that skips compression is
 * simply refused over the cap.
 *
 * Overridable per deployment with `NEWS_MEDIA_R2_MAX_UPLOAD_BYTES` (a positive
 * integer count of bytes; a malformed value falls back to this default). A
 * deployment that already sets the variable is unaffected by this default.
 */
export const NEWS_MEDIA_R2_DEFAULT_MAX_UPLOAD_BYTES = 2_097_152;

/**
 * Default lifetime of a presigned GET minted for a PRIVATE media object
 * (ADR-0186 section 6, owner decision 1): five minutes, enough to start a
 * download and too short to be useful to a leaked link.
 */
export const NEWS_MEDIA_R2_DEFAULT_PRESIGNED_DOWNLOAD_TTL_SECONDS = 300;

/**
 * Default CEILING of that lifetime (ADR-0186 section 6, owner decision 1):
 * fifteen minutes. A request above the ceiling is lowered to it, never refused.
 * `NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS` moves it per deployment;
 * the clamp (`boundPresignedDownloadTtlSeconds`, `media-r2-config.ts`) is what
 * makes it a ceiling rather than a suggestion.
 */
export const NEWS_MEDIA_R2_DEFAULT_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS = 900;

/**
 * ABSOLUTE ceiling of a presigned download link, in code (ADR-0186 section 6,
 * owner decision 1: "batas atas 900 dtk"). `NEWS_MEDIA_R2_MAX_PRESIGNED_
 * DOWNLOAD_TTL_SECONDS` may only LOWER the ceiling: the effective ceiling is
 * `min(env, this)`. Without this, one environment variable could mint seven-day
 * bearer links that cannot be revoked and readiness would still pass.
 * `checkPrivateMediaConfigCoherent` reports an env value above it.
 */
export const NEWS_MEDIA_R2_HARD_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS = 900;

export const NEWS_MEDIA_R2_DEFAULTS = {
  enabled: false,
  presignedUploadTtlSeconds: 300,
  presignedDownloadTtlSeconds:
    NEWS_MEDIA_R2_DEFAULT_PRESIGNED_DOWNLOAD_TTL_SECONDS,
  maxPresignedDownloadTtlSeconds:
    NEWS_MEDIA_R2_DEFAULT_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS,
  maxUploadBytes: NEWS_MEDIA_R2_DEFAULT_MAX_UPLOAD_BYTES,
  allowedMimeTypes: [...NEWS_MEDIA_R2_DEFAULT_ALLOWED_MIME_TYPES] as string[],
  pendingTtlMinutes: 60,
  orphanGraceDays: NEWS_MEDIA_R2_MIN_ORPHAN_GRACE_DAYS
} as const;

export type NewsMediaR2PublicConfig = {
  enabled: boolean;
  accountId: string;
  bucket: string;
  publicBaseUrl: string;
  presignedUploadTtlSeconds: number;
  /**
   * ADR-0186: the PRIVATE bucket's NAME (never a credential), recorded on a
   * private object's row as `bucket_name`. Empty when unset: private media is
   * then unavailable (fails closed). It lives here, not beside the credentials,
   * because a job that compares bucket names (`media-r2-separation.ts`) must be
   * able to read a name without being handed a secret.
   */
  privateBucket: string;
  /** ADR-0186 section 6: default lifetime of a presigned GET (a number, not a secret). */
  presignedDownloadTtlSeconds: number;
  /** ADR-0186 section 6: EFFECTIVE ceiling, `min(env, hard max 900)`; a request above it is lowered to it. */
  maxPresignedDownloadTtlSeconds: number;
  maxUploadBytes: number;
  allowedMimeTypes: string[];
  pendingTtlMinutes: number;
  /** Grace period (days) between a media object becoming `orphaned` and `scripts/news-media-r2-reconcile.ts` (Issue #690) physically deleting its R2 object + soft-deleting its metadata row (`r2-backup-lifecycle.md` §3). Also reused as the age threshold (against the R2-reported `lastModified`) before that same job will physically delete an "orphan-in-R2" object (a bucket object with no matching metadata row at all — see that script's own header for why one config knob covers both cases). */
  orphanGraceDays: number;
};

function isSet(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (!isSet(value)) return fallback;
  return value === "true";
}

/** `undefined` when unset/blank/non-positive-integer — never throws, never NaN. */
export function parsePositiveInt(
  value: string | undefined
): number | undefined {
  if (!isSet(value)) return undefined;

  const trimmed = (value as string).trim();

  if (!/^\d+$/.test(trimmed)) return undefined;

  const parsed = Number.parseInt(trimmed, 10);

  return parsed > 0 ? parsed : undefined;
}

function parseMimeList(value: string | undefined): string[] {
  if (!isSet(value)) return [...NEWS_MEDIA_R2_DEFAULTS.allowedMimeTypes];

  return (value as string)
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

/**
 * Everything in `NewsMediaR2Config` except the access key pair. Falls back to
 * `NEWS_MEDIA_R2_DEFAULTS` for anything unset/malformed and never throws —
 * malformed values are reported by `checkNewsMediaR2Config`
 * (`scripts/validate-env.ts`), not here.
 */
export function resolveNewsMediaR2PublicConfig(
  env: NodeJS.ProcessEnv = process.env
): NewsMediaR2PublicConfig {
  return {
    enabled: parseBoolean(
      env.NEWS_MEDIA_R2_ENABLED,
      NEWS_MEDIA_R2_DEFAULTS.enabled
    ),
    accountId: env.NEWS_MEDIA_R2_ACCOUNT_ID ?? "",
    bucket: env.NEWS_MEDIA_R2_BUCKET ?? "",
    publicBaseUrl: env.NEWS_MEDIA_R2_PUBLIC_BASE_URL ?? "",
    privateBucket: env.NEWS_MEDIA_R2_PRIVATE_BUCKET ?? "",
    presignedUploadTtlSeconds:
      parsePositiveInt(env.NEWS_MEDIA_R2_PRESIGNED_UPLOAD_TTL_SECONDS) ??
      NEWS_MEDIA_R2_DEFAULTS.presignedUploadTtlSeconds,
    presignedDownloadTtlSeconds:
      parsePositiveInt(env.NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS) ??
      NEWS_MEDIA_R2_DEFAULTS.presignedDownloadTtlSeconds,
    maxPresignedDownloadTtlSeconds: Math.min(
      parsePositiveInt(env.NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS) ??
        NEWS_MEDIA_R2_DEFAULTS.maxPresignedDownloadTtlSeconds,
      NEWS_MEDIA_R2_HARD_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS
    ),
    maxUploadBytes:
      parsePositiveInt(env.NEWS_MEDIA_R2_MAX_UPLOAD_BYTES) ??
      NEWS_MEDIA_R2_DEFAULTS.maxUploadBytes,
    allowedMimeTypes: parseMimeList(env.NEWS_MEDIA_R2_ALLOWED_MIME_TYPES),
    pendingTtlMinutes:
      parsePositiveInt(env.NEWS_MEDIA_R2_PENDING_TTL_MINUTES) ??
      NEWS_MEDIA_R2_DEFAULTS.pendingTtlMinutes,
    orphanGraceDays:
      parsePositiveInt(env.NEWS_MEDIA_R2_ORPHAN_GRACE_DAYS) ??
      NEWS_MEDIA_R2_DEFAULTS.orphanGraceDays
  };
}
