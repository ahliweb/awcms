/**
 * What `news-media:reconcile` needs to reach the PRIVATE bucket (ADR-0186
 * section 8, slice S3): list it for orphans and delete a private row's expired
 * pending upload or an orphan, both with the private key pair and never with the
 * public one.
 *
 * ## Why this is not `private-media-readiness.ts`
 *
 * That file also compares the private key pair with `sync-storage`'s own
 * `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` and the sync bucket. A job that
 * imported it would reach those two secrets, and `ops/run-job.sh` hands a job
 * every secret its import graph reaches (Issue #1120): `news-media:reconcile`
 * would be granted `sync-storage`'s R2 pair, which it has no use for and which
 * can write every sync object. So the web process and `security:readiness` (an
 * operator-run script) keep the three-way comparison, and this file carries the
 * part a job can decide with what it already holds:
 *
 * - the block is enabled and the four private settings are all present;
 * - the private bucket is neither the public bucket nor `sync-storage`'s (names
 *   only: a bucket name is not a secret);
 * - the private key pair is not the public pair (`news-media:reconcile` already
 *   holds the public pair).
 *
 * The comparison of the key PAIR with `sync-storage`'s is NOT repeated here, and
 * that is a stated limit: it would hand the job two more secrets. A deployment
 * that points the private pair at `sync-storage`'s pair is caught by
 * `security:readiness` and by the download route, not by this job. The job is
 * granted the private pair for this one reason, in `JOB_SCOPED`.
 *
 * ## Fail closed
 *
 * Anything missing or ambiguous is `ready: false` with a reason, and the job then
 * SKIPS private rows and reports how many (it never deletes through the public
 * client, and never guesses a bucket). Pure — no `process.env` reads outside the
 * `env` argument.
 *
 * Import this ONLY from `news-media:reconcile`. `tests/jobs-env-scoped-reach.test.ts`
 * holds that: a second job that reached this file would have to be granted the
 * private key pair too.
 */
import { resolveNewsMediaR2PublicConfig } from "./media-r2-public-config";
import type { NewsMediaR2PrivateConfig } from "./media-r2-config";

export type PrivateMediaJobStorageReason =
  | "r2_disabled"
  | "private_config_incomplete"
  | "private_bucket_equals_public_bucket"
  | "private_bucket_equals_sync_r2_bucket"
  | "private_credentials_equal_public_credentials";

export type PrivateMediaJobStorage =
  | { ready: true; config: NewsMediaR2PrivateConfig }
  | { ready: false; reason: PrivateMediaJobStorageReason };

function isSet(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function resolvePrivateMediaJobStorage(
  env: NodeJS.ProcessEnv = process.env
): PrivateMediaJobStorage {
  const publicConfig = resolveNewsMediaR2PublicConfig(env);

  if (!publicConfig.enabled) return { ready: false, reason: "r2_disabled" };

  const privateAccessKeyId = env.NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID;
  const privateSecretAccessKey = env.NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY;

  if (
    !isSet(publicConfig.accountId) ||
    !isSet(publicConfig.privateBucket) ||
    !isSet(privateAccessKeyId) ||
    !isSet(privateSecretAccessKey)
  ) {
    return { ready: false, reason: "private_config_incomplete" };
  }

  if (publicConfig.privateBucket === publicConfig.bucket) {
    return { ready: false, reason: "private_bucket_equals_public_bucket" };
  }

  // The NAME of `sync-storage`'s bucket is plain configuration (global in the
  // job env, and not a credential), so this comparison costs the job no secret
  // (audit L3 of PR #1898). Compared only where it is set, so an unset sync
  // bucket never looks "equal".
  if (isSet(env.R2_BUCKET) && env.R2_BUCKET === publicConfig.privateBucket) {
    return { ready: false, reason: "private_bucket_equals_sync_r2_bucket" };
  }

  if (
    privateAccessKeyId === env.NEWS_MEDIA_R2_ACCESS_KEY_ID ||
    privateSecretAccessKey === env.NEWS_MEDIA_R2_SECRET_ACCESS_KEY
  ) {
    return {
      ready: false,
      reason: "private_credentials_equal_public_credentials"
    };
  }

  return {
    ready: true,
    config: {
      enabled: true,
      accountId: publicConfig.accountId,
      bucket: publicConfig.privateBucket,
      accessKeyId: privateAccessKeyId,
      secretAccessKey: privateSecretAccessKey
    }
  };
}
