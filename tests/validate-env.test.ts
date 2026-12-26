import { describe, expect, test } from "bun:test";
import { setEnforceFenceGapForTests } from "../src/modules/_shared/route-rate-limit-contract-gap";
import { randomBytes } from "node:crypto";

import {
  collectEnvWarnings,
  emailRecipientKeyProblems,
  validateEnv
} from "../scripts/validate-env";
import { MAX_SESSION_TTL_MIN } from "../src/modules/identity-access/application/login-policy";

const base = {
  APP_ENV: "development",
  APP_URL: "http://localhost:4321",
  DATABASE_URL: "postgres://awcms:awcms_password@localhost:5432/awcms"
} as Record<string, string | undefined>;

describe("validateEnv", () => {
  test("a minimal valid env has no problems", () => {
    expect(validateEnv(base)).toEqual([]);
  });

  test("missing required vars are reported", () => {
    const problems = validateEnv({ APP_ENV: "development" });
    expect(problems.some((p) => p.startsWith("APP_URL"))).toBe(true);
    expect(problems.some((p) => p.startsWith("DATABASE_URL"))).toBe(true);
  });

  test("rejects a non-integer int and a below-min int", () => {
    expect(
      validateEnv({ ...base, AUTH_LOGIN_MAX_ATTEMPTS: "abc" }).some((p) =>
        p.includes("bilangan bulat")
      )
    ).toBe(true);
    expect(
      validateEnv({ ...base, AUTH_SESSION_TTL_MIN: "0" }).some((p) =>
        p.includes(">= 1")
      )
    ).toBe(true);
  });

  test("AUTH_SESSION_TTL_MIN: 7-day ceiling enforced at start-up, pinned to the runtime constant (#1837 F2)", () => {
    expect(
      validateEnv({
        ...base,
        AUTH_SESSION_TTL_MIN: String(MAX_SESSION_TTL_MIN)
      })
    ).toEqual([]);
    expect(
      validateEnv({
        ...base,
        AUTH_SESSION_TTL_MIN: String(MAX_SESSION_TTL_MIN + 1)
      }).some((p) => p.startsWith("AUTH_SESSION_TTL_MIN"))
    ).toBe(true);
  });

  test("rejects a bad boolean and a bad enum", () => {
    expect(
      validateEnv({ ...base, AUTH_COOKIE_SECURE: "yes" }).some((p) =>
        p.includes("true")
      )
    ).toBe(true);
    expect(
      validateEnv({ ...base, APP_ENV: "prod" }).some((p) =>
        p.startsWith("APP_ENV")
      )
    ).toBe(true);
  });

  test("rejects a non-postgres DATABASE_URL", () => {
    expect(
      validateEnv({ ...base, DATABASE_URL: "mysql://x/y" }).some((p) =>
        p.startsWith("DATABASE_URL")
      )
    ).toBe(true);
  });

  test("production requires https APP_URL, secure cookie, and a real sync secret", () => {
    const problems = validateEnv({
      ...base,
      APP_ENV: "production",
      APP_URL: "http://example.com",
      AUTH_COOKIE_SECURE: "false",
      AWCMS_SYNC_ENABLED: "true",
      AWCMS_SYNC_HMAC_SECRET: "change-me"
    });
    expect(problems.some((p) => p.includes("https"))).toBe(true);
    expect(problems.some((p) => p.startsWith("AUTH_COOKIE_SECURE"))).toBe(true);
    expect(problems.some((p) => p.startsWith("AWCMS_SYNC_HMAC_SECRET"))).toBe(
      true
    );
  });

  test("the sync skew window is capped at 600 seconds", () => {
    const skewProblems = (value: string) =>
      validateEnv({ ...base, AWCMS_SYNC_MAX_SKEW_SEC: value }).filter((p) =>
        p.startsWith("AWCMS_SYNC_MAX_SKEW_SEC")
      );

    expect(skewProblems("600")).toEqual([]);
    expect(skewProblems("601")).toHaveLength(1);
    expect(skewProblems("abc")).toHaveLength(1);
  });

  test("a set edge-cache purge token must be at least 32 characters", () => {
    const tokenProblems = (token: string | undefined) =>
      validateEnv({ ...base, EDGE_CACHE_PURGE_TOKEN: token }).filter((p) =>
        p.startsWith("EDGE_CACHE_PURGE_TOKEN")
      );

    expect(tokenProblems("a".repeat(31))).toHaveLength(1);
    expect(tokenProblems("a".repeat(31))[0]).not.toContain("a".repeat(31));
    expect(tokenProblems("a".repeat(32))).toEqual([]);
    // The application trims the value before it sends it.
    expect(tokenProblems(`   ${"a".repeat(31)}   `)).toHaveLength(1);
    // Unset means no purge is accepted or sent; that is not a weak token.
    expect(tokenProblems(undefined)).toEqual([]);
    expect(tokenProblems("")).toEqual([]);
  });

  /**
   * The defect this pins is NOT "`false` is rejected" — that always worked, and
   * the test above already covers it. It is the state the old rule could not
   * see: `AUTH_COOKIE_SECURE` **absent**.
   *
   * `required: false` permits absence, and the old production cross-rule only
   * matched the literal string `"false"`. Runtime, meanwhile, evaluates
   * `process.env.AUTH_COOKIE_SECURE === "true"` — so an absent variable in
   * production means session cookies without `Secure` while
   * `bun run config:validate` reports the configuration clean.
   *
   * Assert on the ABSENT case explicitly. A test that only feeds `"false"` is
   * green on the defective rule, which is exactly how the gap survived.
   */
  test("production rejects AUTH_COOKIE_SECURE when it is not set at all", () => {
    const production: Record<string, string | undefined> = {
      ...base,
      APP_ENV: "production",
      APP_URL: "https://awcms.example",
      TRUSTED_PROXY_ENABLED: "true"
    };

    expect(production.AUTH_COOKIE_SECURE).toBeUndefined();

    const problems = validateEnv(production).filter((problem) =>
      problem.startsWith("AUTH_COOKIE_SECURE")
    );

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("tidak diset");

    // And the only accepted spelling is the one runtime compares against.
    expect(
      validateEnv({ ...production, AUTH_COOKIE_SECURE: "true" }).filter((p) =>
        p.startsWith("AUTH_COOKIE_SECURE")
      )
    ).toEqual([]);
  });

  /**
   * Non-production is deliberately untouched: development runs over plain
   * `http://`, where a `Secure` cookie would never be sent at all
   * (`environments.md` records that as an intentional per-environment
   * difference). Widening the rule to every environment would have made the
   * documented dev setup fail its own validator.
   */
  test("non-production does not require AUTH_COOKIE_SECURE", () => {
    expect(
      validateEnv(base).filter((p) => p.startsWith("AUTH_COOKIE_SECURE"))
    ).toEqual([]);
    expect(
      validateEnv({ ...base, AUTH_COOKIE_SECURE: "false" }).filter((p) =>
        p.startsWith("AUTH_COOKIE_SECURE")
      )
    ).toEqual([]);
  });

  test("sync secret only required when sync is enabled", () => {
    expect(validateEnv({ ...base, AWCMS_SYNC_ENABLED: "false" }).length).toBe(
      0
    );
  });

  test("visitor analytics hash salt is required only when the module is enabled", () => {
    // Disabled (default) -> no salt required.
    expect(
      validateEnv({ ...base, VISITOR_ANALYTICS_ENABLED: "false" }).length
    ).toBe(0);
    // Enabled without a real salt -> problem.
    expect(
      validateEnv({ ...base, VISITOR_ANALYTICS_ENABLED: "true" }).some((p) =>
        p.startsWith("VISITOR_ANALYTICS_HASH_SALT")
      )
    ).toBe(true);
    // Enabled with a placeholder salt -> still a problem.
    expect(
      validateEnv({
        ...base,
        VISITOR_ANALYTICS_ENABLED: "true",
        VISITOR_ANALYTICS_HASH_SALT: "change-me"
      }).some((p) => p.startsWith("VISITOR_ANALYTICS_HASH_SALT"))
    ).toBe(true);
    // Enabled with a too-short salt (< 16 chars) -> a problem (FIX 4).
    expect(
      validateEnv({
        ...base,
        VISITOR_ANALYTICS_ENABLED: "true",
        VISITOR_ANALYTICS_HASH_SALT: "short-salt"
      }).some(
        (p) => p.startsWith("VISITOR_ANALYTICS_HASH_SALT") && p.includes("16")
      )
    ).toBe(true);
    // Enabled with a real, long-enough salt -> clean.
    expect(
      validateEnv({
        ...base,
        VISITOR_ANALYTICS_ENABLED: "true",
        VISITOR_ANALYTICS_HASH_SALT: "a-real-deployment-salt"
      }).length
    ).toBe(0);
  });

  describe("channel_accounts (#1215 L7, N7)", () => {
    const ring = (seed: number) =>
      `k1:${Buffer.from(
        Array.from({ length: 32 }, (_, i) => (i * seed + 5) % 251)
      ).toString("base64")}`;
    const enabled = {
      ...base,
      CHANNEL_ACCOUNTS_ENABLED: "true",
      CHANNEL_SECRETS_ENCRYPTION_KEYS: ring(7)
    };

    test("enabled with a declared APP_URL and a valid ring is clean", () => {
      expect(validateEnv(enabled)).toEqual([]);
    });

    test("enabled without a usable APP_URL is refused, with the value never echoed", () => {
      for (const appUrl of [
        "https://user:hunter2@cms.example.test",
        "ftp://cms.example.test",
        "not a url"
      ]) {
        const problems = validateEnv({ ...enabled, APP_URL: appUrl });

        expect(
          problems.some((p) => p.includes("CHANNEL_ACCOUNTS_ENABLED=true"))
        ).toBe(true);
        expect(problems.join("\n")).not.toContain("hunter2");
      }
    });

    test("#1215: an http APP_URL is refused unless APP_ENV is development (fail-closed)", () => {
      const refused = (env: Record<string, string>) =>
        validateEnv({ ...enabled, ...env }).some((p) =>
          p.includes("CHANNEL_ACCOUNTS_ENABLED=true")
        );

      expect(
        refused({ APP_ENV: "production", APP_URL: "http://cms.example.test" })
      ).toBe(true);
      expect(
        refused({ APP_ENV: "test", APP_URL: "http://cms.example.test" })
      ).toBe(true);
      expect(
        refused({ APP_ENV: "development", APP_URL: "http://localhost:4321" })
      ).toBe(false);
      expect(
        refused({ APP_ENV: "production", APP_URL: "https://cms.example.test" })
      ).toBe(false);
    });

    test("a disabled module does not care about APP_URL beyond the global rule", () => {
      expect(
        validateEnv({ ...base, CHANNEL_ACCOUNTS_ENABLED: "false" })
      ).toEqual([]);
    });

    test("the ring may not share a key with the WhatsApp recipient hash ring", () => {
      const problems = validateEnv({
        ...enabled,
        WHATSAPP_RECIPIENT_HASH_KEYS: ring(7)
      });

      expect(
        problems.some((p) => p.includes("WHATSAPP_RECIPIENT_HASH_KEYS"))
      ).toBe(true);
      expect(
        validateEnv({ ...enabled, WHATSAPP_RECIPIENT_HASH_KEYS: ring(11) })
      ).toEqual([]);
    });

    test("a malformed sibling entry does not hide a shared key beside it", () => {
      // The sibling ring is not strictly valid (a placeholder entry) but still
      // carries OUR key: the comparison is per entry, not all-or-nothing.
      const problems = validateEnv({
        ...enabled,
        WHATSAPP_RECIPIENT_HASH_KEYS: `${ring(7)},k2:changeme`
      });

      expect(
        problems.some((p) => p.includes("WHATSAPP_RECIPIENT_HASH_KEYS"))
      ).toBe(true);
    });
  });

  describe("Mailketing API version switch (Issue #1159)", () => {
    // The recipient-hash ring is set so the assertions below see only the
    // Mailketing warnings (the ring's own warning is tested at the end).
    const email = {
      ...base,
      EMAIL_ENABLED: "true",
      EMAIL_RECIPIENT_HASH_KEYS: `k1:${randomBytes(32).toString("base64")}`
    };

    test("unset is clean (v1 is the default; nothing is required)", () => {
      expect(validateEnv(email)).toEqual([]);
    });

    test("v1 is clean and does not constrain the v1 base URL", () => {
      expect(
        validateEnv({
          ...email,
          EMAIL_MAILKETING_API_VERSION: "v1",
          EMAIL_MAILKETING_API_BASE_URL: "https://mock.internal.test"
        })
      ).toEqual([]);
    });

    test.each(["V2", "v3", "2", "true"])(
      "%p is rejected, not coerced to v1",
      (value) => {
        expect(
          validateEnv({ ...email, EMAIL_MAILKETING_API_VERSION: value }).some(
            (p) => p.startsWith("EMAIL_MAILKETING_API_VERSION")
          )
        ).toBe(true);
      }
    );

    test("v2 with a token and the default host is clean", () => {
      expect(
        validateEnv({
          ...email,
          EMAIL_MAILKETING_API_VERSION: "v2",
          EMAIL_MAILKETING_API_TOKEN: "real-looking-token",
          EMAIL_MAILKETING_API_BASE_URL: "https://api.mailketing.co.id"
        })
      ).toEqual([]);
    });

    test("v2 refuses any base URL off the allow-list, without echoing it", () => {
      const problems = validateEnv({
        ...email,
        EMAIL_MAILKETING_API_VERSION: "v2",
        EMAIL_MAILKETING_API_TOKEN: "t",
        EMAIL_MAILKETING_API_BASE_URL: "https://user:hunter2@evil.example"
      });

      expect(
        problems.some((p) => p.includes("EMAIL_MAILKETING_API_BASE_URL"))
      ).toBe(true);
      expect(problems.join("\n")).not.toContain("hunter2");
      expect(problems.join("\n")).not.toContain("evil.example");
    });

    test("v2 refuses a token that cannot be a header value, without echoing it", () => {
      const problems = validateEnv({
        ...email,
        EMAIL_MAILKETING_API_VERSION: "v2",
        EMAIL_MAILKETING_API_TOKEN: "sekrit value\nX: y"
      });

      expect(
        problems.some((p) => p.startsWith("EMAIL_MAILKETING_API_TOKEN"))
      ).toBe(true);
      expect(problems.join("\n")).not.toContain("sekrit");
    });

    test("v2 without the stage-2 acknowledgement warns that production v2 is NOT approved; it is not an error", () => {
      const env = {
        ...email,
        EMAIL_MAILKETING_API_VERSION: "v2",
        EMAIL_MAILKETING_API_TOKEN: "real-looking-token"
      };

      expect(validateEnv(env)).toEqual([]);
      expect(collectEnvWarnings(env).join(" ")).toMatch(/UNVERIFIED/);
      expect(collectEnvWarnings(env).join(" ")).toMatch(/NOT approved/);
    });

    test("v1 deprecation notice is opt-in: a warning only with the flag, mailketing and v1; never an error", () => {
      const base = {
        ...email,
        EMAIL_PROVIDER: "mailketing",
        EMAIL_MAILKETING_V1_DEPRECATION_NOTICE: "true"
      };

      expect(validateEnv(base)).toEqual([]);
      expect(collectEnvWarnings(base).join(" ")).toMatch(/v1 is DEPRECATED/);
      expect(
        collectEnvWarnings({
          ...base,
          EMAIL_MAILKETING_API_VERSION: "v1"
        }).join(" ")
      ).toMatch(/DEPRECATED/);
      // flag off / v2 / other provider / unknown version: no notice
      expect(collectEnvWarnings(email)).toEqual([]);
      expect(
        collectEnvWarnings({
          ...base,
          EMAIL_MAILKETING_API_VERSION: "v2",
          EMAIL_MAILKETING_V2_VERIFIED: "true"
        })
      ).toEqual([]);
      expect(collectEnvWarnings({ ...base, EMAIL_PROVIDER: "noop" })).toEqual(
        []
      );
      expect(
        collectEnvWarnings({ ...base, EMAIL_MAILKETING_API_VERSION: "v3" })
      ).toEqual([]);
      expect(
        validateEnv({ ...base, EMAIL_MAILKETING_V1_DEPRECATION_NOTICE: "yes" })
          .length
      ).toBeGreaterThan(0);
    });

    test("email on without EMAIL_RECIPIENT_HASH_KEYS warns (ADR-0179, Issue #1663) and is not an error; with the ring, or with email off, it is silent", () => {
      const { EMAIL_RECIPIENT_HASH_KEYS: _ring, ...withoutRing } = email;

      expect(validateEnv(withoutRing)).toEqual([]);
      expect(collectEnvWarnings(withoutRing).join(" ")).toMatch(
        /EMAIL_RECIPIENT_HASH_KEYS/
      );
      expect(collectEnvWarnings(email)).toEqual([]);
      expect(
        collectEnvWarnings({ ...withoutRing, EMAIL_ENABLED: "false" })
      ).toEqual([]);
    });

    test("owner decision of 2026-12-07 (ADR-0179 section 4.5 narrowed): outside production the missing ring is a WARNING that says security mail is not queued either (fail-closed, no unkeyed fallback); in production it is the config:validate ERROR, not a second warning", () => {
      const { EMAIL_RECIPIENT_HASH_KEYS: _ring, ...withoutRing } = email;
      const development = collectEnvWarnings({
        ...withoutRing,
        APP_ENV: "development"
      }).filter((warning) => warning.includes("EMAIL_RECIPIENT_HASH_KEYS"));

      expect(development).toHaveLength(1);
      expect(development[0]).toMatch(/security/i);
      expect(development[0]).toMatch(/tanpa fallback/i);

      // Staging-like and unset environments warn as well.
      for (const appEnv of [undefined, "staging", "test"]) {
        expect(
          collectEnvWarnings({ ...withoutRing, APP_ENV: appEnv }).some(
            (warning) => warning.includes("EMAIL_RECIPIENT_HASH_KEYS")
          )
        ).toBe(true);
      }

      const production = { ...withoutRing, APP_ENV: "production" };

      expect(
        collectEnvWarnings(production).some((warning) =>
          warning.includes("EMAIL_RECIPIENT_HASH_KEYS")
        )
      ).toBe(false);
      expect(
        validateEnv(production).some((problem) =>
          problem.includes("EMAIL_RECIPIENT_HASH_KEYS")
        ) ||
          emailRecipientKeyProblems(production).some((problem) =>
            problem.includes("EMAIL_RECIPIENT_HASH_KEYS")
          )
      ).toBe(true);
    });

    test("the acknowledgement silences the warning; v1 and unset never warn", () => {
      expect(
        collectEnvWarnings({
          ...email,
          EMAIL_MAILKETING_API_VERSION: "v2",
          EMAIL_MAILKETING_V2_VERIFIED: "true"
        })
      ).toEqual([]);
      expect(collectEnvWarnings(email)).toEqual([]);
      expect(
        collectEnvWarnings({ ...email, EMAIL_MAILKETING_API_VERSION: "v1" })
      ).toEqual([]);
    });

    test("EMAIL_MAILKETING_V2_AUTH_SCHEME: x-api-token and bearer are clean, anything else is rejected", () => {
      for (const ok of ["x-api-token", "bearer"]) {
        expect(
          validateEnv({ ...email, EMAIL_MAILKETING_V2_AUTH_SCHEME: ok })
        ).toEqual([]);
      }

      for (const bad of ["Bearer", "x_api_token", "basic", "1"]) {
        expect(
          validateEnv({
            ...email,
            EMAIL_MAILKETING_V2_AUTH_SCHEME: bad
          }).some((p) => p.startsWith("EMAIL_MAILKETING_V2_AUTH_SCHEME"))
        ).toBe(true);
      }
    });

    test("EMAIL_MAILKETING_V2_VERIFIED must be a boolean", () => {
      expect(
        validateEnv({ ...email, EMAIL_MAILKETING_V2_VERIFIED: "yes" }).some(
          (p) => p.startsWith("EMAIL_MAILKETING_V2_VERIFIED")
        )
      ).toBe(true);
    });

    test("v2 with email enabled requires the token; disabled email does not", () => {
      expect(
        validateEnv({ ...email, EMAIL_MAILKETING_API_VERSION: "v2" }).some(
          (p) => p.startsWith("EMAIL_MAILKETING_API_TOKEN")
        )
      ).toBe(true);
      expect(
        validateEnv({ ...base, EMAIL_MAILKETING_API_VERSION: "v2" })
      ).toEqual([]);
    });
  });
});

describe("multi-instance rate limiter (#1285)", () => {
  const has = (env: Record<string, string | undefined>) =>
    validateEnv({ ...base, ...env }).some(
      (p) =>
        p.includes("APP_INSTANCE_COUNT") &&
        !p.includes("AUTH_IP_HASH_SECRET") &&
        !p.includes("COMMENTS_TIMING_SECRET")
    );

  test("one instance (or unset) needs no Redis", () => {
    expect(has({})).toBe(false);
    expect(has({ APP_INSTANCE_COUNT: "1" })).toBe(false);
  });

  test("more than one instance without Redis is an error", () => {
    expect(has({ APP_INSTANCE_COUNT: "2" })).toBe(true);
    expect(has({ APP_INSTANCE_COUNT: "3", REDIS_ENABLED: "false" })).toBe(true);
    expect(has({ APP_INSTANCE_COUNT: "2", REDIS_ENABLED: "true" })).toBe(true);
  });

  test("more than one instance with Redis passes", () => {
    expect(
      has({
        APP_INSTANCE_COUNT: "2",
        REDIS_ENABLED: "true",
        REDIS_URL: "redis://redis:6379"
      })
    ).toBe(false);
  });

  test("a malformed or zero count is rejected by the int rule", () => {
    expect(has({ APP_INSTANCE_COUNT: "0" })).toBe(true);
    expect(has({ APP_INSTANCE_COUNT: "two" })).toBe(true);
  });
});

describe("IP hash secret with more than one effective instance (#1577)", () => {
  const redis = {
    REDIS_ENABLED: "true",
    REDIS_URL: "redis://redis:6379"
  };
  const has = (env: Record<string, string | undefined>) =>
    validateEnv({ ...base, ...env }).some((p) =>
      p.includes("AUTH_IP_HASH_SECRET kosong")
    );

  test("one effective instance does not need the secret", () => {
    expect(has({})).toBe(false);
    expect(has({ APP_INSTANCE_COUNT: "1" })).toBe(false);
  });

  test("more than one instance without the secret fails closed", () => {
    expect(has({ ...redis, APP_INSTANCE_COUNT: "2" })).toBe(true);
    expect(
      has({ ...redis, APP_INSTANCE_COUNT: "2", AUTH_IP_HASH_SECRET: "  " })
    ).toBe(true);
  });

  test("a documented placeholder counts as unset", () => {
    expect(
      has({
        ...redis,
        APP_INSTANCE_COUNT: "2",
        AUTH_IP_HASH_SECRET: "change-me"
      })
    ).toBe(true);
  });

  test("more than one instance with a real secret passes", () => {
    expect(
      has({
        ...redis,
        APP_INSTANCE_COUNT: "2",
        AUTH_IP_HASH_SECRET: "a-real-shared-secret-value"
      })
    ).toBe(false);
  });
});

describe("comments timing secret with more than one effective instance (#1578)", () => {
  const redis = {
    REDIS_ENABLED: "true",
    REDIS_URL: "redis://redis:6379"
  };
  const has = (env: Record<string, string | undefined>) =>
    validateEnv({ ...base, ...env }).some((p) =>
      p.includes("COMMENTS_TIMING_SECRET kosong")
    );

  test("one effective instance does not need the secret", () => {
    expect(has({})).toBe(false);
    expect(has({ APP_INSTANCE_COUNT: "1" })).toBe(false);
  });

  test("more than one instance without the secret fails closed", () => {
    expect(has({ ...redis, APP_INSTANCE_COUNT: "2" })).toBe(true);
    expect(
      has({ ...redis, APP_INSTANCE_COUNT: "2", COMMENTS_TIMING_SECRET: "  " })
    ).toBe(true);
  });

  test("every placeholder the runtime rejects counts as unset", () => {
    for (const value of ["change-me", "changeme", "secret", "Replace-Me"]) {
      expect(
        has({
          ...redis,
          APP_INSTANCE_COUNT: "2",
          COMMENTS_TIMING_SECRET: value
        })
      ).toBe(true);
    }
  });

  test("more than one instance with a real secret passes", () => {
    expect(
      has({
        ...redis,
        APP_INSTANCE_COUNT: "2",
        COMMENTS_TIMING_SECRET: "a-real-shared-secret-value"
      })
    ).toBe(false);
  });
});

describe("validateEnv: route rate limit (ADR-0193)", () => {
  test("the defaults and the documented mode values are valid", () => {
    expect(validateEnv({ ...base, ROUTE_RATE_LIMIT_MODE: "report" })).toEqual(
      []
    );
  });

  test("a mode typo, a zero budget and a bad deadline are refused", () => {
    expect(
      validateEnv({ ...base, ROUTE_RATE_LIMIT_MODE: "enfroce" }).length
    ).toBeGreaterThan(0);
    expect(
      validateEnv({ ...base, ROUTE_WRITE_RATE_LIMIT_MAX: "0" }).length
    ).toBeGreaterThan(0);
    expect(
      validateEnv({ ...base, ROUTE_RATE_LIMIT_REPORT_UNTIL: "soon" }).some(
        (p) => p.includes("ROUTE_RATE_LIMIT_REPORT_UNTIL")
      )
    ).toBe(true);
  });

  test("enforce is refused while factory-limited operations lack 429 (the fence), and accepted once none do", () => {
    setEnforceFenceGapForTests(3);
    try {
      const problems = validateEnv({
        ...base,
        ROUTE_RATE_LIMIT_MODE: "enforce"
      });
      expect(problems.some((p) => p.includes("429"))).toBe(true);
    } finally {
      setEnforceFenceGapForTests(null);
    }
    // The committed gap is zero after ADR-0193 step 3.
    expect(
      validateEnv({ ...base, ROUTE_RATE_LIMIT_MODE: "enforce" }).some((p) =>
        p.includes("429")
      )
    ).toBe(false);
  });

  test("the deadline is a strict date within 365 days", () => {
    const iso = (days: number) =>
      new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
    expect(
      validateEnv({ ...base, ROUTE_RATE_LIMIT_REPORT_UNTIL: iso(60) })
    ).toEqual([]);
    expect(
      validateEnv({ ...base, ROUTE_RATE_LIMIT_REPORT_UNTIL: "2027-3-1" }).length
    ).toBeGreaterThan(0);
    expect(
      validateEnv({ ...base, ROUTE_RATE_LIMIT_REPORT_UNTIL: iso(400) }).length
    ).toBeGreaterThan(0);
  });

  test("a costly_write ceiling above the write ceiling is refused", () => {
    expect(
      validateEnv({ ...base, ROUTE_COSTLY_WRITE_RATE_LIMIT_MAX: "500" }).some(
        (p) => p.includes("costly_write")
      )
    ).toBe(true);
  });
});
