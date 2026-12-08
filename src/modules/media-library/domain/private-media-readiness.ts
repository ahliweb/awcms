/**
 * Deployment-level readiness for PRIVATE media objects (ADR-0186 sections 3 and
 * 6): can this deployment mint a download link for a private object?
 *
 * Pure, and FAIL-CLOSED: anything missing or ambiguous yields `ready: false`, and
 * the answer to "is private media available" is then "no" — never a fall back to
 * the public bucket, never a guess.
 *
 * ## Why this is not part of `managed-media-readiness.ts`
 *
 * That file is imported by `blog:publish:scheduled`, and `ops/run-job.sh` hands a
 * job every secret its import graph reaches (Issue #1120). This file reads the
 * private key pair (through `resolveNewsMediaR2PrivateConfig`) and compares it
 * with the public and `sync-storage` pairs, so it must be imported ONLY by the
 * web process (the download-url route) and by `security:readiness`, which is an
 * operator-run script. `tests/jobs-env-scoped-reach.test.ts` holds that.
 */
import {
  findMissingNewsMediaR2PrivateVars,
  isNewsMediaR2Enabled,
  resolveNewsMediaR2PrivateConfig,
  type NewsMediaR2PrivateConfig
} from "./media-r2-config";
import { resolveNewsMediaR2PublicConfig } from "./media-r2-public-config";
import { findNewsMediaR2PrivateBucketViolations } from "./media-r2-separation";

export type PrivateMediaReadinessReason =
  | "private_media_r2_disabled"
  | "private_media_config_incomplete"
  | "private_media_bucket_not_separate"
  | "private_media_credentials_not_separate";

export type PrivateMediaReadinessResult = {
  ready: boolean;
  reasons: PrivateMediaReadinessReason[];
  /** One human-readable line per failing check. Names variables, never values. */
  detail: string[];
};

function isSet(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * `true` when the private key pair equals the public pair or `sync-storage`'s.
 * Compared only where BOTH sides are set, so an unset pair never looks "equal".
 */
function sharesCredentials(env: NodeJS.ProcessEnv): boolean {
  const privateId = env.NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID;
  const privateSecret = env.NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY;

  const others: [string | undefined, string | undefined][] = [
    [env.NEWS_MEDIA_R2_ACCESS_KEY_ID, env.NEWS_MEDIA_R2_SECRET_ACCESS_KEY],
    [env.R2_ACCESS_KEY_ID, env.R2_SECRET_ACCESS_KEY]
  ];

  return others.some(
    ([id, secret]) =>
      (isSet(privateId) && isSet(id) && privateId === id) ||
      (isSet(privateSecret) && isSet(secret) && privateSecret === secret)
  );
}

export function evaluatePrivateMediaReadiness(
  env: NodeJS.ProcessEnv = process.env
): PrivateMediaReadinessResult {
  const reasons: PrivateMediaReadinessReason[] = [];
  const detail: string[] = [];

  if (!isNewsMediaR2Enabled(env)) {
    reasons.push("private_media_r2_disabled");
    detail.push(
      'NEWS_MEDIA_R2_ENABLED is not "true" — the media R2 block is inert, so private media is unavailable.'
    );

    return { ready: false, reasons, detail };
  }

  const missing = findMissingNewsMediaR2PrivateVars(env);

  if (missing.length > 0) {
    reasons.push("private_media_config_incomplete");
    detail.push(
      `Private media needs its own bucket and key pair; missing: ${missing.join(", ")}.`
    );
  }

  const bucketViolations = findNewsMediaR2PrivateBucketViolations(env);

  if (bucketViolations.length > 0) {
    reasons.push("private_media_bucket_not_separate");
    detail.push(
      `NEWS_MEDIA_R2_PRIVATE_BUCKET must be neither the public media bucket nor sync-storage's bucket: ${bucketViolations.join(", ")}.`
    );
  }

  if (sharesCredentials(env)) {
    reasons.push("private_media_credentials_not_separate");
    detail.push(
      "The private key pair must be its own, scoped to the private bucket; it equals the public media pair or sync-storage's R2 pair."
    );
  }

  return { ready: reasons.length === 0, reasons, detail };
}

export type ReadyPrivateMediaConfig = {
  config: NewsMediaR2PrivateConfig;
  ttl: {
    presignedDownloadTtlSeconds: number;
    maxPresignedDownloadTtlSeconds: number;
  };
};

/**
 * The private config to sign with, or `null` when private media is NOT ready.
 * One place decides, so the route cannot read a half-configured block.
 */
export function resolveReadyPrivateMediaConfig(
  env: NodeJS.ProcessEnv = process.env
): ReadyPrivateMediaConfig | null {
  if (!evaluatePrivateMediaReadiness(env).ready) return null;

  const { presignedDownloadTtlSeconds, maxPresignedDownloadTtlSeconds } =
    resolveNewsMediaR2PublicConfig(env);

  return {
    config: resolveNewsMediaR2PrivateConfig(env),
    ttl: { presignedDownloadTtlSeconds, maxPresignedDownloadTtlSeconds }
  };
}
