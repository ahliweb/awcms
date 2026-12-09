/**
 * Builds what `news-media:reconcile` is handed for the PRIVATE bucket (ADR-0186
 * section 8): the private client and the NAME of the private bucket, or nothing
 * and the reason.
 *
 * It exists as a function of its own, and not as lines of the job script, so the
 * one thing that must be true can be tested: the client is built from the PRIVATE
 * key pair and bucket that `resolvePrivateMediaJobStorage` accepted, never from
 * the public pair or the public bucket. A script's `main()` is not testable; a
 * swap of `config.accessKeyId` for `privateStorage.config.accessKeyId` there would
 * otherwise go unseen by every test (audit M1 of PR #1898).
 *
 * The client factory is injected so the test can see exactly what it was given.
 *
 * Import this ONLY from `news-media:reconcile`
 * (`tests/media-private-download-route.test.ts` holds the importer chain): it
 * imports the one file that reads the private key pair for a job.
 */
import {
  resolvePrivateMediaJobStorage,
  type PrivateMediaJobStorageReason
} from "../domain/private-media-job-storage";
import {
  createNewsMediaR2Client,
  type NewsMediaR2Client,
  type NewsMediaR2ClientConfig
} from "../infrastructure/media-r2-client";

export type PrivateReconcileStorage = {
  client: NewsMediaR2Client;
  bucket: string;
};

export type PrivateReconcileStorageResult =
  | { storage: PrivateReconcileStorage; reason: null }
  | { storage: null; reason: PrivateMediaJobStorageReason };

export function buildPrivateReconcileStorage(
  env: NodeJS.ProcessEnv = process.env,
  createClient: (
    config: NewsMediaR2ClientConfig
  ) => NewsMediaR2Client = createNewsMediaR2Client
): PrivateReconcileStorageResult {
  const resolved = resolvePrivateMediaJobStorage(env);

  if (!resolved.ready) return { storage: null, reason: resolved.reason };

  return {
    storage: {
      bucket: resolved.config.bucket,
      client: createClient({
        accountId: resolved.config.accountId,
        accessKeyId: resolved.config.accessKeyId,
        secretAccessKey: resolved.config.secretAccessKey,
        bucket: resolved.config.bucket
      })
    },
    reason: null
  };
}
