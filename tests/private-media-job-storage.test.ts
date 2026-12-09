/**
 * `resolvePrivateMediaJobStorage` (ADR-0186 section 8, slice S3): what
 * `news-media:reconcile` may do about the PRIVATE bucket, decided with only what
 * that job holds. Fail closed: anything missing or ambiguous is `ready: false`
 * with a reason, and the job then skips private rows instead of reconciling them
 * through the public bucket.
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";

import { resolvePrivateMediaJobStorage } from "../src/modules/media-library/domain/private-media-job-storage";

// Built at run time: a literal "...secret... = <string>" is what gitleaks flags.
const RUN = crypto.randomUUID().replaceAll("-", "");

function readyEnv(overrides: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = {
    NEWS_MEDIA_R2_ENABLED: "true",
    NEWS_MEDIA_R2_ACCOUNT_ID: "acct",
    NEWS_MEDIA_R2_BUCKET: "pub-bucket",
    NEWS_MEDIA_R2_ACCESS_KEY_ID: `pub${RUN.slice(0, 10)}`,
    NEWS_MEDIA_R2_SECRET_ACCESS_KEY: `pubs${RUN.slice(10)}`,
    NEWS_MEDIA_R2_PRIVATE_BUCKET: "prv-bucket",
    NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID: `prv${RUN.slice(0, 10)}`,
    NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY: `prvs${RUN.slice(10)}`,
    ...overrides
  };

  return env as NodeJS.ProcessEnv;
}

describe("resolvePrivateMediaJobStorage", () => {
  test("a fully and separately configured block is ready, with the PRIVATE bucket and pair", () => {
    const env = readyEnv();
    const result = resolvePrivateMediaJobStorage(env);

    expect(result).toEqual({
      ready: true,
      config: {
        enabled: true,
        accountId: "acct",
        bucket: "prv-bucket",
        accessKeyId: env.NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID!,
        secretAccessKey: env.NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY!
      }
    });
  });

  test("the R2 block switched off is not ready, whatever else is set", () => {
    expect(
      resolvePrivateMediaJobStorage(
        readyEnv({ NEWS_MEDIA_R2_ENABLED: "false" })
      )
    ).toEqual({ ready: false, reason: "r2_disabled" });
    expect(
      resolvePrivateMediaJobStorage(
        readyEnv({ NEWS_MEDIA_R2_ENABLED: undefined })
      )
    ).toEqual({ ready: false, reason: "r2_disabled" });
  });

  test.each([
    "NEWS_MEDIA_R2_ACCOUNT_ID",
    "NEWS_MEDIA_R2_PRIVATE_BUCKET",
    "NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID",
    "NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY"
  ])("a missing or blank %s is not ready", (name) => {
    for (const value of [undefined, "", "   "]) {
      expect(
        resolvePrivateMediaJobStorage(readyEnv({ [name]: value })),
        `${name}=${JSON.stringify(value)}`
      ).toEqual({ ready: false, reason: "private_config_incomplete" });
    }
  });

  test("a private bucket equal to the public one is not ready (it would reconcile public bytes as private)", () => {
    expect(
      resolvePrivateMediaJobStorage(
        readyEnv({ NEWS_MEDIA_R2_PRIVATE_BUCKET: "pub-bucket" })
      )
    ).toEqual({ ready: false, reason: "private_bucket_equals_public_bucket" });
  });

  test("a private key id OR secret equal to the public one is not ready", () => {
    const env = readyEnv();

    expect(
      resolvePrivateMediaJobStorage(
        readyEnv({
          NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID: env.NEWS_MEDIA_R2_ACCESS_KEY_ID
        })
      )
    ).toEqual({
      ready: false,
      reason: "private_credentials_equal_public_credentials"
    });
    expect(
      resolvePrivateMediaJobStorage(
        readyEnv({
          NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY:
            env.NEWS_MEDIA_R2_SECRET_ACCESS_KEY
        })
      )
    ).toEqual({
      ready: false,
      reason: "private_credentials_equal_public_credentials"
    });
  });

  test("audit L3: a private bucket equal to sync-storage's bucket NAME is not ready (a name is not a secret)", () => {
    expect(
      resolvePrivateMediaJobStorage(readyEnv({ R2_BUCKET: "prv-bucket" }))
    ).toEqual({ ready: false, reason: "private_bucket_equals_sync_r2_bucket" });
    // Compared only where it is set: an unset or blank sync bucket never looks equal.
    expect(
      resolvePrivateMediaJobStorage(readyEnv({ R2_BUCKET: "" })).ready
    ).toBe(true);
    expect(
      resolvePrivateMediaJobStorage(readyEnv({ R2_BUCKET: "other" })).ready
    ).toBe(true);
  });

  test("it never reads sync-storage's key pair: an R2_* credential changes nothing", () => {
    const base = resolvePrivateMediaJobStorage(readyEnv());
    const withSyncPair = resolvePrivateMediaJobStorage(
      readyEnv({
        R2_ACCESS_KEY_ID: readyEnv().NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID,
        R2_SECRET_ACCESS_KEY: readyEnv().NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY
      })
    );

    // The pair comparison is the web process's and security:readiness's
    // (private-media-readiness.ts); granting this job sync-storage's secrets to
    // repeat it would widen the job, not the check.
    expect(withSyncPair.ready).toBe(base.ready);
  });

  test("the file does not name sync-storage's CREDENTIAL variables (the job must not reach those secrets)", () => {
    const source = readFileSync(
      "src/modules/media-library/domain/private-media-job-storage.ts",
      "utf8"
    )
      // Comments explain the omission and may name the pair.
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");

    expect(source).not.toMatch(
      /(^|[^A-Z_])R2_(ACCESS_KEY_ID|SECRET_ACCESS_KEY)/
    );
  });
});
