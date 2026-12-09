/**
 * `buildPrivateReconcileStorage` — what `news-media:reconcile` is handed for the
 * PRIVATE bucket (ADR-0186 section 8). Audit M1 of PR #1898: the job script built
 * this inline, so replacing the private key pair with the public one there broke
 * no test. The client factory is injected here so the test sees exactly which
 * credentials and bucket it was given.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { stripComments } from "../scripts/lib/source-text";
import { buildPrivateReconcileStorage } from "../src/modules/media-library/application/private-reconcile-storage";
import type { PrivateMediaJobStorageReason } from "../src/modules/media-library/domain/private-media-job-storage";
import type {
  NewsMediaR2Client,
  NewsMediaR2ClientConfig
} from "../src/modules/media-library/infrastructure/media-r2-client";

// Built at run time: a literal "...secret... = <string>" is what gitleaks flags.
const RUN = crypto.randomUUID().replaceAll("-", "");
const PUBLIC_ID = `pub${RUN.slice(0, 10)}`;
const PUBLIC_SECRET = `pubs${RUN.slice(10)}`;
const PRIVATE_ID = `prv${RUN.slice(0, 10)}`;
const PRIVATE_SECRET = `prvs${RUN.slice(10)}`;

function env(
  overrides: Record<string, string | undefined> = {}
): NodeJS.ProcessEnv {
  return {
    NEWS_MEDIA_R2_ENABLED: "true",
    NEWS_MEDIA_R2_ACCOUNT_ID: "acct",
    NEWS_MEDIA_R2_BUCKET: "pub-bucket",
    NEWS_MEDIA_R2_ACCESS_KEY_ID: PUBLIC_ID,
    NEWS_MEDIA_R2_SECRET_ACCESS_KEY: PUBLIC_SECRET,
    NEWS_MEDIA_R2_PRIVATE_BUCKET: "prv-bucket",
    NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID: PRIVATE_ID,
    NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY: PRIVATE_SECRET,
    ...overrides
  } as NodeJS.ProcessEnv;
}

function recorder() {
  const seen: NewsMediaR2ClientConfig[] = [];
  const marker = { marker: "private-client" } as unknown as NewsMediaR2Client;

  return {
    seen,
    marker,
    create: (config: NewsMediaR2ClientConfig) => {
      seen.push(config);

      return marker;
    }
  };
}

describe("buildPrivateReconcileStorage", () => {
  test("the client is built from the PRIVATE pair and bucket, and the bucket handed to the job is the private one", () => {
    const r = recorder();
    const result = buildPrivateReconcileStorage(env(), r.create);

    expect(result.reason).toBeNull();
    expect(result.storage).toEqual({ bucket: "prv-bucket", client: r.marker });
    expect(r.seen).toEqual([
      {
        accountId: "acct",
        accessKeyId: PRIVATE_ID,
        secretAccessKey: PRIVATE_SECRET,
        bucket: "prv-bucket"
      }
    ]);
  });

  test("nothing the client was given is the public pair or the public bucket", () => {
    const r = recorder();

    buildPrivateReconcileStorage(env(), r.create);

    const given = r.seen[0]!;

    expect(given.accessKeyId).not.toBe(PUBLIC_ID);
    expect(given.secretAccessKey).not.toBe(PUBLIC_SECRET);
    expect(given.bucket).not.toBe("pub-bucket");
    expect(JSON.stringify(given)).not.toContain(PUBLIC_ID);
    expect(JSON.stringify(given)).not.toContain(PUBLIC_SECRET);
  });

  test.each<
    [string, Record<string, string | undefined>, PrivateMediaJobStorageReason]
  >([
    ["R2 switched off", { NEWS_MEDIA_R2_ENABLED: "false" }, "r2_disabled"],
    [
      "no private bucket",
      { NEWS_MEDIA_R2_PRIVATE_BUCKET: undefined },
      "private_config_incomplete"
    ],
    [
      "private bucket equals the public one",
      { NEWS_MEDIA_R2_PRIVATE_BUCKET: "pub-bucket" },
      "private_bucket_equals_public_bucket"
    ],
    [
      "private bucket equals sync-storage's",
      { R2_BUCKET: "prv-bucket" },
      "private_bucket_equals_sync_r2_bucket"
    ],
    [
      "private pair equals the public pair",
      { NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID: PUBLIC_ID },
      "private_credentials_equal_public_credentials"
    ]
  ])(
    "%s: no client is built and the reason is named",
    (_name, overrides, reason) => {
      const r = recorder();
      const result = buildPrivateReconcileStorage(env(overrides), r.create);

      expect(result).toEqual({ storage: null, reason });
      expect(r.seen).toEqual([]);
    }
  );
});

describe("the job script does not build the private client itself", () => {
  const script = stripComments(
    readFileSync("scripts/news-media-r2-reconcile.ts", "utf8")
  );

  test("it asks buildPrivateReconcileStorage, and reads no private credential", () => {
    expect(script).toContain("buildPrivateReconcileStorage()");
    expect(script).not.toMatch(
      /NEWS_MEDIA_R2_PRIVATE|resolvePrivateMediaJobStorage/
    );
  });

  test("the private storage the job passes on comes from that builder alone, never from the public client or config", () => {
    const declaration = script.slice(
      script.indexOf("const privateClient"),
      script.indexOf(";", script.indexOf("const privateClient")) + 1
    );

    expect(declaration).toBe(
      "const privateClient = privateBuild?.storage ?? null;"
    );
    expect(script).toContain("privateStorage: privateClient");
  });

  test("the only client the script builds inline is the PUBLIC one, once", () => {
    expect([...script.matchAll(/createNewsMediaR2Client\(/g)]).toHaveLength(1);
  });
});

describe("the skipped-rows lookup is a Set (audit L4)", () => {
  const source = stripComments(
    readFileSync(
      "src/modules/media-library/application/media-reconciliation.ts",
      "utf8"
    )
  );

  test("no per-row array scan over the in-scope rows", () => {
    expect(source).toContain("new Set(privateRowsInScope)");
    expect(source).not.toMatch(/privateRowsInScope\.includes\(/);
  });
});
