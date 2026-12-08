import { describe, expect, test } from "bun:test";

import {
  allowsSvgMimeType,
  findMissingNewsMediaR2Vars,
  findNewsMediaR2PublicBaseUrlProductionUnsafeReason,
  findUnknownNewsMediaR2MimeTypes,
  isNewsMediaR2Enabled,
  isOrphanGraceTooShort,
  isPresignedUploadTtlTooLong,
  NEWS_MEDIA_R2_DEFAULTS,
  NEWS_MEDIA_R2_MAX_PRESIGNED_UPLOAD_TTL_SECONDS,
  NEWS_MEDIA_R2_MIN_ORPHAN_GRACE_DAYS,
  NEWS_MEDIA_R2_REQUIRED_WHEN_ENABLED,
  resolveNewsMediaR2Config
} from "../src/modules/media-library/domain/media-r2-config";
import {
  effectivePendingTtlMinutes,
  NEWS_MEDIA_R2_MIN_PENDING_TTL_MINUTES,
  resolveNewsMediaR2PublicConfig
} from "../src/modules/media-library/domain/media-r2-public-config";
import { findNewsMediaR2SeparationViolations } from "../src/modules/media-library/domain/media-r2-separation";

describe("resolveNewsMediaR2Config", () => {
  test("defaults to disabled with empty credential fields when env is empty", () => {
    const config = resolveNewsMediaR2Config({} as NodeJS.ProcessEnv);

    expect(config.enabled).toBe(false);
    expect(config.accountId).toBe("");
    expect(config.accessKeyId).toBe("");
    expect(config.secretAccessKey).toBe("");
    expect(config.bucket).toBe("");
    expect(config.publicBaseUrl).toBe("");
    expect(config.presignedUploadTtlSeconds).toBe(
      NEWS_MEDIA_R2_DEFAULTS.presignedUploadTtlSeconds
    );
    expect(config.maxUploadBytes).toBe(NEWS_MEDIA_R2_DEFAULTS.maxUploadBytes);
    expect(config.allowedMimeTypes).toEqual(
      NEWS_MEDIA_R2_DEFAULTS.allowedMimeTypes
    );
    expect(config.pendingTtlMinutes).toBe(
      NEWS_MEDIA_R2_DEFAULTS.pendingTtlMinutes
    );
    expect(config.orphanGraceDays).toBe(NEWS_MEDIA_R2_DEFAULTS.orphanGraceDays);
  });

  test("the default per-image cap is 2 MiB (Issue #1221), and is pinned as a literal", () => {
    expect(NEWS_MEDIA_R2_DEFAULTS.maxUploadBytes).toBe(2_097_152);
    expect<number>(NEWS_MEDIA_R2_DEFAULTS.maxUploadBytes).toBe(2 * 1024 * 1024);
    expect(
      resolveNewsMediaR2Config({} as NodeJS.ProcessEnv).maxUploadBytes
    ).toBe(2_097_152);
    expect(
      resolveNewsMediaR2PublicConfig({} as NodeJS.ProcessEnv).maxUploadBytes
    ).toBe(2_097_152);
  });

  test("NEWS_MEDIA_R2_MAX_UPLOAD_BYTES still overrides the default, in either direction", () => {
    const up = resolveNewsMediaR2Config({
      NEWS_MEDIA_R2_MAX_UPLOAD_BYTES: "10485760"
    } as NodeJS.ProcessEnv);
    const down = resolveNewsMediaR2Config({
      NEWS_MEDIA_R2_MAX_UPLOAD_BYTES: "524288"
    } as NodeJS.ProcessEnv);
    const publicHalf = resolveNewsMediaR2PublicConfig({
      NEWS_MEDIA_R2_MAX_UPLOAD_BYTES: " 4194304 "
    } as NodeJS.ProcessEnv);

    expect(up.maxUploadBytes).toBe(10_485_760);
    expect(down.maxUploadBytes).toBe(524_288);
    expect(publicHalf.maxUploadBytes).toBe(4_194_304);
  });

  test("a malformed override falls back to the 2 MiB default, never to zero or NaN", () => {
    for (const bad of ["abc", "-1", "0", "1.5", "2MB", ""]) {
      expect(
        resolveNewsMediaR2Config({
          NEWS_MEDIA_R2_MAX_UPLOAD_BYTES: bad
        } as NodeJS.ProcessEnv).maxUploadBytes
      ).toBe(2_097_152);
    }
  });

  test("parses a fully-configured enabled env", () => {
    const config = resolveNewsMediaR2Config({
      NEWS_MEDIA_R2_ENABLED: "true",
      NEWS_MEDIA_R2_ACCOUNT_ID: "acct-news",
      NEWS_MEDIA_R2_ACCESS_KEY_ID: "news-key",
      NEWS_MEDIA_R2_SECRET_ACCESS_KEY: "news-secret",
      NEWS_MEDIA_R2_BUCKET: "news-media-bucket",
      NEWS_MEDIA_R2_PUBLIC_BASE_URL: "https://media.example.test",
      NEWS_MEDIA_R2_PRESIGNED_UPLOAD_TTL_SECONDS: "120",
      NEWS_MEDIA_R2_MAX_UPLOAD_BYTES: "2048",
      NEWS_MEDIA_R2_ALLOWED_MIME_TYPES: "image/jpeg, image/png",
      NEWS_MEDIA_R2_PENDING_TTL_MINUTES: "15",
      NEWS_MEDIA_R2_ORPHAN_GRACE_DAYS: "45"
    } as NodeJS.ProcessEnv);

    expect(config).toEqual({
      enabled: true,
      accountId: "acct-news",
      accessKeyId: "news-key",
      secretAccessKey: "news-secret",
      bucket: "news-media-bucket",
      publicBaseUrl: "https://media.example.test",
      privateBucket: "",
      presignedUploadTtlSeconds: 120,
      presignedDownloadTtlSeconds: 300,
      maxPresignedDownloadTtlSeconds: 900,
      maxUploadBytes: 2048,
      allowedMimeTypes: ["image/jpeg", "image/png"],
      pendingTtlMinutes: 15,
      orphanGraceDays: 45
    });
  });

  test("falls back to defaults for malformed numeric values", () => {
    const config = resolveNewsMediaR2Config({
      NEWS_MEDIA_R2_PRESIGNED_UPLOAD_TTL_SECONDS: "not-a-number",
      NEWS_MEDIA_R2_MAX_UPLOAD_BYTES: "-5",
      NEWS_MEDIA_R2_PENDING_TTL_MINUTES: "0",
      NEWS_MEDIA_R2_ORPHAN_GRACE_DAYS: "not-a-number"
    } as NodeJS.ProcessEnv);

    expect(config.presignedUploadTtlSeconds).toBe(
      NEWS_MEDIA_R2_DEFAULTS.presignedUploadTtlSeconds
    );
    expect(config.maxUploadBytes).toBe(NEWS_MEDIA_R2_DEFAULTS.maxUploadBytes);
    expect(config.pendingTtlMinutes).toBe(
      NEWS_MEDIA_R2_DEFAULTS.pendingTtlMinutes
    );
    expect(config.orphanGraceDays).toBe(NEWS_MEDIA_R2_DEFAULTS.orphanGraceDays);
  });
});

describe("isNewsMediaR2Enabled", () => {
  test("false by default", () => {
    expect(isNewsMediaR2Enabled({} as NodeJS.ProcessEnv)).toBe(false);
  });

  test("true only for the literal string 'true'", () => {
    expect(
      isNewsMediaR2Enabled({
        NEWS_MEDIA_R2_ENABLED: "true"
      } as NodeJS.ProcessEnv)
    ).toBe(true);
    expect(
      isNewsMediaR2Enabled({
        NEWS_MEDIA_R2_ENABLED: "TRUE"
      } as NodeJS.ProcessEnv)
    ).toBe(false);
  });
});

describe("findMissingNewsMediaR2Vars", () => {
  test("empty when disabled, regardless of what else is set", () => {
    expect(findMissingNewsMediaR2Vars({} as NodeJS.ProcessEnv)).toEqual([]);
  });

  test("lists every required var missing when enabled with nothing else set", () => {
    expect(
      findMissingNewsMediaR2Vars({
        NEWS_MEDIA_R2_ENABLED: "true"
      } as NodeJS.ProcessEnv)
    ).toEqual([...NEWS_MEDIA_R2_REQUIRED_WHEN_ENABLED]);
  });

  test("empty when enabled and fully configured", () => {
    expect(
      findMissingNewsMediaR2Vars({
        NEWS_MEDIA_R2_ENABLED: "true",
        NEWS_MEDIA_R2_ACCOUNT_ID: "a",
        NEWS_MEDIA_R2_ACCESS_KEY_ID: "b",
        NEWS_MEDIA_R2_SECRET_ACCESS_KEY: "c",
        NEWS_MEDIA_R2_BUCKET: "d",
        NEWS_MEDIA_R2_PUBLIC_BASE_URL: "https://media.example.test"
      } as NodeJS.ProcessEnv)
    ).toEqual([]);
  });
});

describe("resolveNewsMediaR2PublicConfig - the half a job may have without the credentials (Issue #1132)", () => {
  const fullEnv = {
    NEWS_MEDIA_R2_ENABLED: "true",
    NEWS_MEDIA_R2_ACCOUNT_ID: "acct-news",
    NEWS_MEDIA_R2_ACCESS_KEY_ID: "news-key",
    NEWS_MEDIA_R2_SECRET_ACCESS_KEY: "news-secret",
    NEWS_MEDIA_R2_BUCKET: "news-media-bucket",
    NEWS_MEDIA_R2_PUBLIC_BASE_URL: "https://media.example.test",
    NEWS_MEDIA_R2_PRESIGNED_UPLOAD_TTL_SECONDS: "120",
    NEWS_MEDIA_R2_ALLOWED_MIME_TYPES: "image/png,image/webp"
  } as NodeJS.ProcessEnv;

  test("returns the settings and carries no credential field, even when the credentials are set", () => {
    const config = resolveNewsMediaR2PublicConfig(fullEnv);

    expect(config.publicBaseUrl).toBe("https://media.example.test");
    expect(config.bucket).toBe("news-media-bucket");
    expect(config.presignedUploadTtlSeconds).toBe(120);
    expect(Object.keys(config)).not.toContain("accessKeyId");
    expect(Object.keys(config)).not.toContain("secretAccessKey");
    expect(JSON.stringify(config)).not.toContain("news-secret");
    expect(JSON.stringify(config)).not.toContain("news-key");
  });

  test("resolves identically with the credentials absent", () => {
    const withoutCredentials = { ...fullEnv };
    delete withoutCredentials.NEWS_MEDIA_R2_ACCESS_KEY_ID;
    delete withoutCredentials.NEWS_MEDIA_R2_SECRET_ACCESS_KEY;

    expect(resolveNewsMediaR2PublicConfig(withoutCredentials)).toEqual(
      resolveNewsMediaR2PublicConfig(fullEnv)
    );
  });

  test("the full resolver is exactly the public one plus the credential pair", () => {
    for (const env of [{}, fullEnv] as NodeJS.ProcessEnv[]) {
      const { accessKeyId, secretAccessKey, ...rest } =
        resolveNewsMediaR2Config(env);

      expect(rest).toEqual(resolveNewsMediaR2PublicConfig(env));
      expect(accessKeyId).toBe(env.NEWS_MEDIA_R2_ACCESS_KEY_ID ?? "");
      expect(secretAccessKey).toBe(env.NEWS_MEDIA_R2_SECRET_ACCESS_KEY ?? "");
    }
  });
});

describe("findNewsMediaR2SeparationViolations — Keputusan kunci #1", () => {
  test("no violation when neither sync-storage R2 var nor news-media R2 var is set", () => {
    expect(
      findNewsMediaR2SeparationViolations({} as NodeJS.ProcessEnv)
    ).toEqual([]);
  });

  test("no violation when only one side is set (nothing to collide with)", () => {
    expect(
      findNewsMediaR2SeparationViolations({
        NEWS_MEDIA_R2_BUCKET: "news-bucket"
      } as NodeJS.ProcessEnv)
    ).toEqual([]);
  });

  test("no violation when both sides are set but genuinely different", () => {
    expect(
      findNewsMediaR2SeparationViolations({
        R2_BUCKET: "sync-bucket",
        R2_ACCESS_KEY_ID: "sync-key",
        R2_SECRET_ACCESS_KEY: "sync-secret",
        NEWS_MEDIA_R2_BUCKET: "news-bucket",
        NEWS_MEDIA_R2_ACCESS_KEY_ID: "news-key",
        NEWS_MEDIA_R2_SECRET_ACCESS_KEY: "news-secret"
      } as NodeJS.ProcessEnv)
    ).toEqual([]);
  });

  test("flags a shared bucket", () => {
    expect(
      findNewsMediaR2SeparationViolations({
        R2_BUCKET: "same-bucket",
        NEWS_MEDIA_R2_BUCKET: "same-bucket"
      } as NodeJS.ProcessEnv)
    ).toEqual(["bucket_shared_with_sync_r2"]);
  });

  test("flags a shared access key id and secret access key independently", () => {
    expect(
      findNewsMediaR2SeparationViolations({
        R2_ACCESS_KEY_ID: "same-key",
        NEWS_MEDIA_R2_ACCESS_KEY_ID: "same-key",
        R2_SECRET_ACCESS_KEY: "same-secret",
        NEWS_MEDIA_R2_SECRET_ACCESS_KEY: "same-secret"
      } as NodeJS.ProcessEnv)
    ).toEqual([
      "access_key_id_shared_with_sync_r2",
      "secret_access_key_shared_with_sync_r2"
    ]);
  });
});

describe("allowsSvgMimeType", () => {
  test("false for the default allow-list", () => {
    expect(allowsSvgMimeType({} as NodeJS.ProcessEnv)).toBe(false);
  });

  test("true only when an operator explicitly overrides the allow-list to include it", () => {
    expect(
      allowsSvgMimeType({
        NEWS_MEDIA_R2_ALLOWED_MIME_TYPES: "image/jpeg,image/svg+xml"
      } as NodeJS.ProcessEnv)
    ).toBe(true);
  });
});

describe("findUnknownNewsMediaR2MimeTypes (Issue #635)", () => {
  test("empty when disabled, regardless of the allow-list value", () => {
    expect(
      findUnknownNewsMediaR2MimeTypes({
        NEWS_MEDIA_R2_ALLOWED_MIME_TYPES: "text/html"
      } as NodeJS.ProcessEnv)
    ).toEqual([]);
  });

  test("empty for the default allow-list", () => {
    expect(
      findUnknownNewsMediaR2MimeTypes({
        NEWS_MEDIA_R2_ENABLED: "true"
      } as NodeJS.ProcessEnv)
    ).toEqual([]);
  });

  test("empty when the allow-list is deliberately overridden to include image/svg+xml (a known, if disallowed-by-default, type)", () => {
    expect(
      findUnknownNewsMediaR2MimeTypes({
        NEWS_MEDIA_R2_ENABLED: "true",
        NEWS_MEDIA_R2_ALLOWED_MIME_TYPES: "image/jpeg,image/svg+xml"
      } as NodeJS.ProcessEnv)
    ).toEqual([]);
  });

  test("flags entries the MIME sniffer could never recognize (misconfiguration, not just unsafe)", () => {
    expect(
      findUnknownNewsMediaR2MimeTypes({
        NEWS_MEDIA_R2_ENABLED: "true",
        NEWS_MEDIA_R2_ALLOWED_MIME_TYPES:
          "image/jpeg,text/html,application/octet-stream"
      } as NodeJS.ProcessEnv)
    ).toEqual(["text/html", "application/octet-stream"]);
  });
});

describe("isPresignedUploadTtlTooLong (Issue #635)", () => {
  test("false when disabled, regardless of the TTL value", () => {
    expect(
      isPresignedUploadTtlTooLong({
        NEWS_MEDIA_R2_PRESIGNED_UPLOAD_TTL_SECONDS: "999999"
      } as NodeJS.ProcessEnv)
    ).toBe(false);
  });

  test("false for the default TTL", () => {
    expect(
      isPresignedUploadTtlTooLong({
        NEWS_MEDIA_R2_ENABLED: "true"
      } as NodeJS.ProcessEnv)
    ).toBe(false);
  });

  test("false exactly at the maximum", () => {
    expect(
      isPresignedUploadTtlTooLong({
        NEWS_MEDIA_R2_ENABLED: "true",
        NEWS_MEDIA_R2_PRESIGNED_UPLOAD_TTL_SECONDS: String(
          NEWS_MEDIA_R2_MAX_PRESIGNED_UPLOAD_TTL_SECONDS
        )
      } as NodeJS.ProcessEnv)
    ).toBe(false);
  });

  test("true just above the maximum", () => {
    expect(
      isPresignedUploadTtlTooLong({
        NEWS_MEDIA_R2_ENABLED: "true",
        NEWS_MEDIA_R2_PRESIGNED_UPLOAD_TTL_SECONDS: String(
          NEWS_MEDIA_R2_MAX_PRESIGNED_UPLOAD_TTL_SECONDS + 1
        )
      } as NodeJS.ProcessEnv)
    ).toBe(true);
  });
});

describe("isOrphanGraceTooShort (Issue #690)", () => {
  test("false when disabled, regardless of the grace value", () => {
    expect(
      isOrphanGraceTooShort({
        NEWS_MEDIA_R2_ORPHAN_GRACE_DAYS: "1"
      } as NodeJS.ProcessEnv)
    ).toBe(false);
  });

  test("false for the default grace period", () => {
    expect(
      isOrphanGraceTooShort({
        NEWS_MEDIA_R2_ENABLED: "true"
      } as NodeJS.ProcessEnv)
    ).toBe(false);
  });

  test("false exactly at the minimum", () => {
    expect(
      isOrphanGraceTooShort({
        NEWS_MEDIA_R2_ENABLED: "true",
        NEWS_MEDIA_R2_ORPHAN_GRACE_DAYS: String(
          NEWS_MEDIA_R2_MIN_ORPHAN_GRACE_DAYS
        )
      } as NodeJS.ProcessEnv)
    ).toBe(false);
  });

  test("true just below the minimum", () => {
    expect(
      isOrphanGraceTooShort({
        NEWS_MEDIA_R2_ENABLED: "true",
        NEWS_MEDIA_R2_ORPHAN_GRACE_DAYS: String(
          NEWS_MEDIA_R2_MIN_ORPHAN_GRACE_DAYS - 1
        )
      } as NodeJS.ProcessEnv)
    ).toBe(true);
  });
});

describe("findNewsMediaR2PublicBaseUrlProductionUnsafeReason (Issue #635)", () => {
  test("null for a real custom domain", () => {
    expect(
      findNewsMediaR2PublicBaseUrlProductionUnsafeReason(
        "https://media.example.com"
      )
    ).toBeNull();
  });

  test('"r2_dev_default_domain" for Cloudflare\'s default *.r2.dev host', () => {
    expect(
      findNewsMediaR2PublicBaseUrlProductionUnsafeReason(
        "https://pub-abc123.r2.dev"
      )
    ).toBe("r2_dev_default_domain");
  });

  test('does not false-positive on a custom domain that merely contains "r2.dev" as a substring elsewhere', () => {
    expect(
      findNewsMediaR2PublicBaseUrlProductionUnsafeReason(
        "https://media.example.com/r2.dev-archive"
      )
    ).toBeNull();
  });

  test('"loopback_host" for localhost', () => {
    expect(
      findNewsMediaR2PublicBaseUrlProductionUnsafeReason(
        "http://localhost:3000"
      )
    ).toBe("loopback_host");
  });

  test('"loopback_host" for 127.0.0.1', () => {
    expect(
      findNewsMediaR2PublicBaseUrlProductionUnsafeReason("http://127.0.0.1")
    ).toBe("loopback_host");
  });

  test('"loopback_host" for IPv6 ::1 (bracketed URL form)', () => {
    expect(
      findNewsMediaR2PublicBaseUrlProductionUnsafeReason("http://[::1]")
    ).toBe("loopback_host");
  });

  test('"loopback_host" for 0.0.0.0', () => {
    expect(
      findNewsMediaR2PublicBaseUrlProductionUnsafeReason("http://0.0.0.0")
    ).toBe("loopback_host");
  });

  test('"r2_dev_default_domain" for a trailing-dot FQDN variant of *.r2.dev (reviewer + security-auditor finding, PR #665 re-review — DNS treats "abc.r2.dev." identically to "abc.r2.dev", but a naive suffix regex would not)', () => {
    expect(
      findNewsMediaR2PublicBaseUrlProductionUnsafeReason(
        "https://pub-abc123.r2.dev./x"
      )
    ).toBe("r2_dev_default_domain");
  });

  test('"loopback_host" for a trailing-dot variant of localhost', () => {
    expect(
      findNewsMediaR2PublicBaseUrlProductionUnsafeReason("http://localhost.")
    ).toBe("loopback_host");
  });

  test('"unparseable_url" for a malformed value', () => {
    expect(
      findNewsMediaR2PublicBaseUrlProductionUnsafeReason("not-a-url")
    ).toBe("unparseable_url");
  });
});

describe("effectivePendingTtlMinutes (Issue #1841, sql/920)", () => {
  test("never goes below the database floor of the worker's status guard", () => {
    expect(effectivePendingTtlMinutes(1)).toBe(
      NEWS_MEDIA_R2_MIN_PENDING_TTL_MINUTES
    );
    expect(effectivePendingTtlMinutes(60)).toBe(
      NEWS_MEDIA_R2_MIN_PENDING_TTL_MINUTES
    );
    expect(effectivePendingTtlMinutes(240)).toBe(240);
  });

  test("the floor covers the longest presigned upload plus clock skew", () => {
    // sql/920 refuses to let the worker fail a row younger than one hour.
    expect(NEWS_MEDIA_R2_MIN_PENDING_TTL_MINUTES * 60).toBeGreaterThan(
      NEWS_MEDIA_R2_MAX_PRESIGNED_UPLOAD_TTL_SECONDS
    );
  });
});
