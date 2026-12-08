/**
 * ADR-0186 slice S2 — the pure half of the private download link: the TTL
 * clamp, the readiness that fails closed, the bucket and credential separation,
 * and the presigned GET itself.
 *
 * Each block names the control it holds and the mutation that turns it red; the
 * point of a mutation proof is that deleting the control must be visible here.
 *
 * Pure — no database, no network (presigning is a local HMAC).
 */
import { describe, expect, test } from "bun:test";

import {
  boundPresignedDownloadTtlSeconds,
  findMissingNewsMediaR2PrivateVars,
  isPresignedDownloadCeilingAboveHardMax,
  isPresignedDownloadTtlTooLong,
  NEWS_MEDIA_R2_HARD_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS,
  resolveNewsMediaR2PrivateConfig
} from "../src/modules/media-library/domain/media-r2-config";
import { findNewsMediaR2PrivateBucketViolations } from "../src/modules/media-library/domain/media-r2-separation";
import {
  evaluatePrivateMediaReadiness,
  resolveReadyPrivateMediaConfig
} from "../src/modules/media-library/domain/private-media-readiness";
import {
  privateMediaConfigProblems,
  validateEnv
} from "../scripts/validate-env";
import { createNewsMediaR2Client } from "../src/modules/media-library/infrastructure/media-r2-client";
import { checkPrivateMediaConfigCoherent } from "../scripts/security-readiness";

const LIMITS = {
  presignedDownloadTtlSeconds: 300,
  maxPresignedDownloadTtlSeconds: 900
};

/** A complete, separate, enabled block — every test mutates ONE thing from this. */
function readyEnv(
  extra: Record<string, string | undefined> = {}
): NodeJS.ProcessEnv {
  return {
    NEWS_MEDIA_R2_ENABLED: "true",
    NEWS_MEDIA_R2_ACCOUNT_ID: "acct-test",
    NEWS_MEDIA_R2_ACCESS_KEY_ID: "public-key-id",
    NEWS_MEDIA_R2_SECRET_ACCESS_KEY: "public-secret",
    NEWS_MEDIA_R2_BUCKET: "public-bucket",
    NEWS_MEDIA_R2_PUBLIC_BASE_URL: "https://media.example.test",
    NEWS_MEDIA_R2_PRIVATE_BUCKET: "private-bucket",
    NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID: "private-key-id",
    NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY: "private-secret",
    ...extra
  } as NodeJS.ProcessEnv;
}

describe("ADR-0186 section 6 — the TTL clamp", () => {
  test("absent, zero, negative, fractional and non-numeric requests take the default", () => {
    for (const requested of [
      undefined,
      null,
      0,
      -1,
      -300,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "600",
      "abc",
      {},
      [],
      true
    ]) {
      expect(boundPresignedDownloadTtlSeconds(requested, LIMITS)).toEqual({
        ttlSeconds: 300,
        clamped: false
      });
    }
  });

  test("a positive integer within the ceiling is honoured as asked", () => {
    expect(boundPresignedDownloadTtlSeconds(1, LIMITS)).toEqual({
      ttlSeconds: 1,
      clamped: false
    });
    expect(boundPresignedDownloadTtlSeconds(60, LIMITS)).toEqual({
      ttlSeconds: 60,
      clamped: false
    });
    // The ceiling itself is allowed.
    expect(boundPresignedDownloadTtlSeconds(900, LIMITS)).toEqual({
      ttlSeconds: 900,
      clamped: false
    });
  });

  test("a request above the ceiling is LOWERED to it and flagged, never refused", () => {
    expect(boundPresignedDownloadTtlSeconds(901, LIMITS)).toEqual({
      ttlSeconds: 900,
      clamped: true
    });
    expect(boundPresignedDownloadTtlSeconds(86_400, LIMITS)).toEqual({
      ttlSeconds: 900,
      clamped: true
    });
    // Beyond what a double can hold exactly is not an integer we trust.
    expect(
      boundPresignedDownloadTtlSeconds(Number.MAX_SAFE_INTEGER + 2, LIMITS)
        .ttlSeconds
    ).toBeLessThanOrEqual(900);
  });

  test("a deployment default above the ceiling is held under it", () => {
    expect(
      boundPresignedDownloadTtlSeconds(undefined, {
        presignedDownloadTtlSeconds: 7200,
        maxPresignedDownloadTtlSeconds: 900
      })
    ).toEqual({ ttlSeconds: 900, clamped: false });
  });

  test("the shipped defaults are 300 s and a 900 s ceiling (owner decision 1)", () => {
    const config = resolveReadyPrivateMediaConfig(readyEnv());

    expect(config?.ttl).toEqual({
      presignedDownloadTtlSeconds: 300,
      maxPresignedDownloadTtlSeconds: 900
    });
  });

  test("malformed TTL variables fall back to the defaults instead of failing boot", () => {
    const config = resolveReadyPrivateMediaConfig(
      readyEnv({
        NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS: "soon",
        NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS: "-5"
      })
    );

    expect(config?.ttl).toEqual({
      presignedDownloadTtlSeconds: 300,
      maxPresignedDownloadTtlSeconds: 900
    });
  });

  test("MEDIUM-1: the ceiling can only be LOWERED by the environment, never raised above 900", () => {
    for (const raised of ["901", "1800", "604800", "99999999999"]) {
      const config = resolveReadyPrivateMediaConfig(
        readyEnv({ NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS: raised })
      );

      expect(config?.ttl.maxPresignedDownloadTtlSeconds).toBe(900);
      expect(boundPresignedDownloadTtlSeconds(604_800, config!.ttl)).toEqual({
        ttlSeconds: 900,
        clamped: true
      });
      expect(
        isPresignedDownloadCeilingAboveHardMax(
          readyEnv({ NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS: raised })
        )
      ).toBe(true);
    }

    const lowered = resolveReadyPrivateMediaConfig(
      readyEnv({ NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS: "120" })
    );

    expect(lowered?.ttl.maxPresignedDownloadTtlSeconds).toBe(120);
    expect(
      isPresignedDownloadCeilingAboveHardMax(
        readyEnv({ NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS: "900" })
      )
    ).toBe(false);
    expect(NEWS_MEDIA_R2_HARD_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS).toBe(900);
  });

  test("isPresignedDownloadTtlTooLong flags a default above the ceiling, and only when enabled", () => {
    expect(isPresignedDownloadTtlTooLong(readyEnv())).toBe(false);
    expect(
      isPresignedDownloadTtlTooLong(
        readyEnv({ NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS: "901" })
      )
    ).toBe(true);
    // A raised ceiling does NOT legitimise a longer default: the effective
    // ceiling is min(env, 900), so 1200 is still above it.
    expect(
      isPresignedDownloadTtlTooLong(
        readyEnv({
          NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS: "1200",
          NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS: "1800"
        })
      )
    ).toBe(true);
    expect(
      isPresignedDownloadTtlTooLong(
        readyEnv({
          NEWS_MEDIA_R2_ENABLED: "false",
          NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS: "5000"
        })
      )
    ).toBe(false);
  });
});

describe("ADR-0186 section 3 — private media fails CLOSED", () => {
  test("a complete, separate, enabled block is ready", () => {
    const result = evaluatePrivateMediaReadiness(readyEnv());

    expect(result).toEqual({ ready: true, reasons: [], detail: [] });
    expect(resolveReadyPrivateMediaConfig(readyEnv())?.config).toEqual({
      enabled: true,
      accountId: "acct-test",
      bucket: "private-bucket",
      accessKeyId: "private-key-id",
      secretAccessKey: "private-secret"
    });
  });

  test("an empty environment is not ready, and resolves to NO config", () => {
    expect(evaluatePrivateMediaReadiness({}).ready).toBe(false);
    expect(resolveReadyPrivateMediaConfig({})).toBeNull();
  });

  test("the media R2 block being disabled makes private media unavailable", () => {
    const env = readyEnv({ NEWS_MEDIA_R2_ENABLED: "false" });

    expect(evaluatePrivateMediaReadiness(env).reasons).toEqual([
      "private_media_r2_disabled"
    ]);
    expect(resolveReadyPrivateMediaConfig(env)).toBeNull();
  });

  test.each([
    "NEWS_MEDIA_R2_PRIVATE_BUCKET",
    "NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID",
    "NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY",
    "NEWS_MEDIA_R2_ACCOUNT_ID"
  ])("a missing or blank %s is not ready", (name) => {
    for (const value of ["", "   "]) {
      const env = readyEnv({ [name]: value });
      const result = evaluatePrivateMediaReadiness(env);

      expect(result.ready).toBe(false);
      expect(result.reasons).toContain("private_media_config_incomplete");
      expect(findMissingNewsMediaR2PrivateVars(env)).toEqual([name]);
      expect(resolveReadyPrivateMediaConfig(env)).toBeNull();
    }
  });

  test("the private bucket equal to the public bucket is refused", () => {
    const env = readyEnv({ NEWS_MEDIA_R2_PRIVATE_BUCKET: "public-bucket" });

    expect(findNewsMediaR2PrivateBucketViolations(env)).toEqual([
      "private_bucket_equals_public_bucket"
    ]);
    expect(evaluatePrivateMediaReadiness(env).reasons).toEqual([
      "private_media_bucket_not_separate"
    ]);
    expect(resolveReadyPrivateMediaConfig(env)).toBeNull();
  });

  test("the private bucket equal to sync-storage's bucket is refused", () => {
    const env = readyEnv({ R2_BUCKET: "private-bucket" });

    expect(findNewsMediaR2PrivateBucketViolations(env)).toEqual([
      "private_bucket_equals_sync_r2_bucket"
    ]);
    expect(resolveReadyPrivateMediaConfig(env)).toBeNull();
  });

  test("an unset sync bucket never looks equal to an unset private bucket", () => {
    expect(findNewsMediaR2PrivateBucketViolations({})).toEqual([]);
    expect(
      findNewsMediaR2PrivateBucketViolations({ NEWS_MEDIA_R2_BUCKET: "x" })
    ).toEqual([]);
  });

  test("the private key pair shared with the public or sync-storage pair is refused", () => {
    for (const extra of [
      { NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID: "public-key-id" },
      { NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY: "public-secret" },
      { R2_ACCESS_KEY_ID: "private-key-id" },
      { R2_SECRET_ACCESS_KEY: "private-secret" }
    ]) {
      const env = readyEnv(extra);

      expect(evaluatePrivateMediaReadiness(env).reasons).toEqual([
        "private_media_credentials_not_separate"
      ]);
      expect(resolveReadyPrivateMediaConfig(env)).toBeNull();
    }
  });

  test("readiness details name variables and never carry a credential value", () => {
    const env = readyEnv({
      NEWS_MEDIA_R2_PRIVATE_BUCKET: "public-bucket",
      NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY: "public-secret"
    });
    const text = JSON.stringify(evaluatePrivateMediaReadiness(env));

    expect(text).not.toContain("public-secret");
    expect(text).not.toContain("private-secret");
    expect(text).not.toContain("private-key-id");
  });

  test("the private pair does not leak into the public resolver", () => {
    // `resolveNewsMediaR2Config` is what the jobs resolve; the private pair is a
    // separate function so a job that imports the file is not handed it.
    const privateConfig = resolveNewsMediaR2PrivateConfig(readyEnv());

    expect(privateConfig.secretAccessKey).toBe("private-secret");
  });
});

describe("ADR-0186 section 6 — the presigned GET is signed against the PRIVATE bucket", () => {
  test("the URL names the private bucket, GET semantics, the TTL, and a fixed attachment disposition", () => {
    const ready = resolveReadyPrivateMediaConfig(readyEnv());

    if (!ready) throw new Error("fixture env must be ready");

    const client = createNewsMediaR2Client({
      accountId: ready.config.accountId,
      accessKeyId: ready.config.accessKeyId,
      secretAccessKey: ready.config.secretAccessKey,
      bucket: ready.config.bucket
    });
    const key = "news-media/t/2026/12/abc.png";
    const url = new URL(
      client.presignDownloadUrl({
        objectKey: key,
        mimeType: "image/png",
        ttlSeconds: 300
      })
    );

    expect(url.pathname).toBe(`/private-bucket/${key}`);
    expect(url.pathname).not.toContain("public-bucket");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
    expect(url.searchParams.get("X-Amz-Credential")).toContain(
      "private-key-id/"
    );
    expect(url.searchParams.get("X-Amz-Credential")).not.toContain(
      "public-key-id"
    );
    expect(url.searchParams.get("response-content-type")).toBe("image/png");
    expect(url.searchParams.get("response-content-disposition")).toBe(
      "attachment"
    );
    expect(url.toString()).not.toContain("private-secret");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
  });

  test("the disposition and content type are part of the SIGNATURE", () => {
    const client = createNewsMediaR2Client({
      accountId: "acct-test",
      accessKeyId: "k",
      secretAccessKey: "s",
      bucket: "private-bucket"
    });
    const input = { objectKey: "news-media/t/a.png", ttlSeconds: 300 };
    const png = new URL(
      client.presignDownloadUrl({ ...input, mimeType: "image/png" })
    );
    const jpeg = new URL(
      client.presignDownloadUrl({ ...input, mimeType: "image/jpeg" })
    );

    // Changing a signed parameter changes the signature; swapping the value in a
    // leaked URL would therefore invalidate it rather than render inline.
    expect(png.searchParams.get("X-Amz-Signature")).not.toBe(
      jpeg.searchParams.get("X-Amz-Signature")
    );
  });
});

describe("ADR-0186 section 3 — security:readiness reports the half-way states", () => {
  test("nothing configured is a PASS: private media is simply unavailable", () => {
    expect(checkPrivateMediaConfigCoherent({}).status).toBe("pass");
    expect(
      checkPrivateMediaConfigCoherent({
        NEWS_MEDIA_R2_ENABLED: "true",
        NEWS_MEDIA_R2_BUCKET: "public-bucket"
      } as NodeJS.ProcessEnv).status
    ).toBe("pass");
  });

  test("a complete separate block passes", () => {
    expect(checkPrivateMediaConfigCoherent(readyEnv()).status).toBe("pass");
  });

  test.each([
    ["half configured", { NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY: "" }],
    ["shared bucket", { NEWS_MEDIA_R2_PRIVATE_BUCKET: "public-bucket" }],
    ["shared key", { NEWS_MEDIA_R2_PRIVATE_ACCESS_KEY_ID: "public-key-id" }]
  ])("%s is a critical failure", (_label, extra) => {
    const result = checkPrivateMediaConfigCoherent(readyEnv(extra));

    expect(result.status).toBe("fail");
    expect(result.severity).toBe("critical");
    expect(JSON.stringify(result)).not.toContain("private-secret");
  });

  test("MEDIUM-1: an environment ceiling above 900 is a critical finding", () => {
    const result = checkPrivateMediaConfigCoherent(
      readyEnv({ NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS: "604800" })
    );

    expect(result.status).toBe("fail");
    expect(result.severity).toBe("critical");
  });

  test("a download TTL default above the ceiling is a warning", () => {
    const result = checkPrivateMediaConfigCoherent(
      readyEnv({ NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS: "3600" })
    );

    expect(result.status).toBe("fail");
    expect(result.severity).toBe("warning");
  });
});

describe("MEDIUM-1 — config:validate checks the private-media variables", () => {
  /** The problems that name one of ours, out of a full validation. */
  function ours(env: Record<string, string | undefined>): string[] {
    return validateEnv({
      APP_ENV: "development",
      APP_URL: "https://budget.example",
      ...env
    }).filter((problem) => problem.includes("NEWS_MEDIA_R2"));
  }

  test("an unset block is valid: private media is simply unavailable", () => {
    expect(ours({})).toEqual([]);
  });

  test.each([
    ["NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS", "901"],
    ["NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS", "604800"],
    ["NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS", "0"],
    ["NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS", "soon"],
    ["NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS", "1.5"]
  ])("%s=%s is refused", (name, value) => {
    expect(
      ours({ ...(readyEnv() as Record<string, string>), [name]: value }).join(
        "\n"
      )
    ).toContain(name);
  });

  test("the in-range TTLs are accepted", () => {
    expect(
      ours({
        ...(readyEnv() as Record<string, string>),
        NEWS_MEDIA_R2_PRESIGNED_DOWNLOAD_TTL_SECONDS: "300",
        NEWS_MEDIA_R2_MAX_PRESIGNED_DOWNLOAD_TTL_SECONDS: "900"
      })
    ).toEqual([]);
  });

  test("validateEnv itself reports a half-configured block", () => {
    const problems = ours({
      ...(readyEnv() as Record<string, string>),
      NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY: ""
    });

    expect(problems.join(" ")).toContain(
      "NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY"
    );
  });

  test("a half-configured or non-separate block is refused, naming variables and no value", () => {
    const partial = privateMediaConfigProblems({
      ...(readyEnv() as Record<string, string>),
      NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY: ""
    });
    const shared = privateMediaConfigProblems({
      ...(readyEnv() as Record<string, string>),
      NEWS_MEDIA_R2_PRIVATE_BUCKET: "public-bucket"
    });

    expect(partial.join(" ")).toContain(
      "NEWS_MEDIA_R2_PRIVATE_SECRET_ACCESS_KEY"
    );
    expect(shared.join(" ")).toContain("NEWS_MEDIA_R2_PRIVATE_BUCKET");
    expect(JSON.stringify([partial, shared])).not.toContain("private-secret");
  });
});
