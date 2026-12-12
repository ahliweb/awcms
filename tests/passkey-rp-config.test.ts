/**
 * ADR-0168 S3 prerequisite, item 5 (Issue #1608): `config:validate` refuses an
 * RP ID that is not a registrable-domain suffix of every configured origin.
 */
import { describe, expect, test } from "bun:test";
import {
  isWellFormedRpId,
  KNOWN_PUBLIC_SUFFIXES,
  passkeyRpConfigProblems,
  resolvePasskeyRpConfig
} from "../src/modules/identity-access/domain/passkey-rp-config";
import {
  passkeyRpConfigProblemsFromEnv,
  validateEnv
} from "../scripts/validate-env";

const ok = (rpId: string, origins: string[], appEnv = "production") =>
  passkeyRpConfigProblems({ rpId, origins, appEnv });

describe("accepted configurations", () => {
  test("the exact host, and a parent domain, of the origin", () => {
    expect(ok("admin.example.com", ["https://admin.example.com"])).toEqual([]);
    expect(ok("example.com", ["https://admin.example.com"])).toEqual([]);
    expect(
      ok("example.com", [
        "https://admin.example.com",
        "https://example.com",
        "https://a.b.example.com:8443"
      ])
    ).toEqual([]);
  });

  test("localhost over http outside production", () => {
    expect(ok("localhost", ["http://localhost:4321"], "development")).toEqual(
      []
    );
  });
});

describe("rejected configurations", () => {
  const rejects = (
    rpId: string,
    origins: string[],
    needle: RegExp,
    appEnv = "production"
  ) => {
    const problems = ok(rpId, origins, appEnv);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join("\n")).toMatch(needle);
  };

  test("an RP ID that is not a suffix of an origin host", () => {
    rejects(
      "other.com",
      ["https://admin.example.com"],
      /bukan host atau akhiran/
    );
    rejects(
      "example.org",
      ["https://admin.example.com"],
      /bukan host atau akhiran/
    );
  });

  test("a suffix that does not fall on a dot boundary", () => {
    // "ample.com" is a string suffix of "example.com", not a domain suffix.
    rejects("ample.com", ["https://example.com"], /bukan host atau akhiran/);
    rejects(
      "xample.com",
      ["https://admin.example.com"],
      /bukan host atau akhiran/
    );
  });

  test("a subdomain of the origin host (the RP ID is longer than the host)", () => {
    rejects(
      "sub.admin.example.com",
      ["https://admin.example.com"],
      /bukan host/
    );
  });

  test("one bad origin among several good ones fails", () => {
    rejects(
      "example.com",
      ["https://admin.example.com", "https://evil.test"],
      /evil\.test/
    );
  });

  test("a public suffix alone, single label or listed", () => {
    rejects("com", ["https://admin.example.com"], /satu label|public suffix/);
    rejects("id", ["https://admin.example.id"], /satu label|public suffix/);
    rejects("co.id", ["https://admin.example.co.id"], /public suffix/);
    rejects("github.io", ["https://me.github.io"], /public suffix/);
    for (const suffix of KNOWN_PUBLIC_SUFFIXES) {
      expect(ok(suffix, [`https://a.${suffix}`]).join("\n")).toMatch(
        /public suffix/
      );
    }
  });

  test("the registrable domain under a listed public suffix is fine", () => {
    expect(ok("example.co.id", ["https://admin.example.co.id"])).toEqual([]);
    expect(ok("me.github.io", ["https://me.github.io"])).toEqual([]);
  });

  test("malformed RP IDs", () => {
    for (const rpId of [
      "",
      "Example.com",
      "https://example.com",
      "example.com:443",
      "example.com/",
      "example.com.",
      "*.example.com",
      " example.com",
      "exa mple.com",
      "-example.com",
      "example..com",
      "127.0.0.1",
      "[::1]",
      "a".repeat(64) + ".com",
      "é.example.com"
    ]) {
      expect(ok(rpId, ["https://example.com"]).length).toBeGreaterThan(0);
    }
  });

  test("an empty or unusable origin list", () => {
    rejects("example.com", [], /kosong/);
    rejects("example.com", ["not a url"], /bukan URL/);
  });

  test("origins in a form the verifier's exact-string match could never accept", () => {
    for (const origin of [
      "https://admin.example.com/",
      "https://admin.example.com/path",
      "https://ADMIN.example.com",
      "https://admin.example.com:443",
      "https://user@admin.example.com"
    ]) {
      rejects("example.com", [origin], /harus berbentuk persis/);
    }
  });

  test("plain http, except localhost outside production", () => {
    rejects("example.com", ["http://admin.example.com"], /harus https/);
    rejects(
      "localhost",
      ["http://localhost:4321"],
      /harus https/,
      "production"
    );
    rejects(
      "example.com",
      ["http://admin.example.com"],
      /harus https/,
      "development"
    );
  });

  test("a single-label RP ID is accepted only when it is the origin host", () => {
    rejects("localhost", ["https://a.localhost"], /satu label/, "development");
  });
});

describe("resolvePasskeyRpConfig: the RP ID is the exact APP_URL host (ADR-0168 Q2)", () => {
  const base = {
    APP_ENV: "production",
    APP_URL: "https://admin.example.com"
  };

  test("RP ID and origin come from APP_URL, lower-cased by the URL parser", () => {
    expect(resolvePasskeyRpConfig(base)).toEqual({
      ok: true,
      rpId: "admin.example.com",
      origins: ["https://admin.example.com"]
    });
    expect(
      resolvePasskeyRpConfig({
        ...base,
        APP_URL: "https://ADMIN.Example.com/x"
      })
    ).toEqual({
      ok: true,
      rpId: "admin.example.com",
      origins: ["https://admin.example.com"]
    });
    expect(
      resolvePasskeyRpConfig({
        ...base,
        APP_URL: "https://admin.example.com:8443"
      })
    ).toMatchObject({ ok: true, rpId: "admin.example.com" });
  });

  test("extra origins are trimmed, empty entries dropped, order kept", () => {
    const r = resolvePasskeyRpConfig({
      ...base,
      AUTH_PASSKEY_EXTRA_ORIGINS:
        " https://app.admin.example.com ,, https://admin.example.com:8443 ,"
    });
    expect(r).toEqual({
      ok: true,
      rpId: "admin.example.com",
      origins: [
        "https://admin.example.com",
        "https://app.admin.example.com",
        "https://admin.example.com:8443"
      ]
    });
  });

  test("there is no RP ID override: a set AUTH_PASSKEY_RP_ID is refused, never ignored", () => {
    for (const value of [
      "admin.example.com",
      "example.com",
      "com",
      "other.org"
    ]) {
      const r = resolvePasskeyRpConfig({ ...base, AUTH_PASSKEY_RP_ID: value });
      expect(r.ok).toBe(false);
      if (!r.ok)
        expect(r.problems.join("\n")).toMatch(
          /AUTH_PASSKEY_RP_ID tidak didukung/
        );
    }
    // Blank is the same as unset.
    expect(
      resolvePasskeyRpConfig({ ...base, AUTH_PASSKEY_RP_ID: "  " }).ok
    ).toBe(true);
  });

  test("a parent-domain origin is refused: the RP ID never widens to cover it", () => {
    for (const extra of [
      "https://example.com",
      "https://other.admin.example.com.evil.test",
      "https://xadmin.example.com",
      "http://admin.example.com"
    ]) {
      const r = resolvePasskeyRpConfig({
        ...base,
        AUTH_PASSKEY_EXTRA_ORIGINS: extra
      });
      expect(r.ok).toBe(false);
    }
  });

  test("a subdomain origin of the exact host is accepted", () => {
    expect(
      resolvePasskeyRpConfig({
        ...base,
        AUTH_PASSKEY_EXTRA_ORIGINS: "https://a.b.admin.example.com"
      }).ok
    ).toBe(true);
  });

  test("a missing or invalid APP_URL is reported, not thrown", () => {
    for (const APP_URL of [undefined, "", "nonsense"]) {
      const r = resolvePasskeyRpConfig({ APP_URL });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.problems).toHaveLength(1);
    }
  });

  test("an APP_URL host that is a known public suffix is refused (defence in depth)", () => {
    expect(
      resolvePasskeyRpConfig({
        APP_ENV: "production",
        APP_URL: "https://co.id"
      }).ok
    ).toBe(false);
    expect(
      resolvePasskeyRpConfig({
        APP_ENV: "production",
        APP_URL: "https://github.io"
      }).ok
    ).toBe(false);
  });

  test("localhost over http outside production only", () => {
    expect(
      resolvePasskeyRpConfig({
        APP_ENV: "development",
        APP_URL: "http://localhost:4321"
      })
    ).toMatchObject({ ok: true, rpId: "localhost" });
    expect(
      resolvePasskeyRpConfig({
        APP_ENV: "production",
        APP_URL: "http://localhost:4321"
      }).ok
    ).toBe(false);
  });
});

describe("isWellFormedRpId", () => {
  test("accepts exact lower-case hosts, refuses everything else", () => {
    for (const ok of [
      "a.example.com",
      "localhost",
      "xn--e1afmkfd.example",
      "a-b.c1.test"
    ])
      expect(isWellFormedRpId(ok)).toBe(true);
    for (const bad of [
      "",
      "A.example.com",
      "a.example.com.",
      "a.example.com:443",
      "https://a.example.com",
      "1.2.3.4",
      " a.example.com",
      "a_b.example.com",
      null,
      undefined,
      42
    ])
      expect(isWellFormedRpId(bad)).toBe(false);
  });
});

describe("config:validate wiring (F4: the validator and the resolver agree)", () => {
  const base = {
    APP_ENV: "production",
    APP_URL: "https://admin.example.com",
    AUTH_PASSKEY_ENABLED: "true"
  };

  test("silent when passkeys are not enabled, whatever else is set", () => {
    for (const env of [
      {},
      {
        AUTH_PASSKEY_EXTRA_ORIGINS: "https://evil.test",
        APP_URL: "https://admin.example.com"
      },
      { ...base, AUTH_PASSKEY_ENABLED: "false", AUTH_PASSKEY_RP_ID: "com" }
    ]) {
      expect(passkeyRpConfigProblemsFromEnv(env)).toEqual([]);
    }
  });

  const cases: Record<string, string | undefined>[] = [
    base,
    { ...base, AUTH_PASSKEY_EXTRA_ORIGINS: "https://app.admin.example.com" },
    { ...base, AUTH_PASSKEY_EXTRA_ORIGINS: "https://example.com" },
    { ...base, AUTH_PASSKEY_EXTRA_ORIGINS: "https://a.test, https://b.test" },
    { ...base, AUTH_PASSKEY_RP_ID: "example.com" },
    { ...base, AUTH_PASSKEY_RP_ID: " " },
    { ...base, APP_URL: "nonsense" },
    { ...base, APP_URL: undefined },
    { ...base, APP_URL: "https://co.id" },
    { ...base, APP_URL: "http://admin.example.com" },
    { ...base, APP_ENV: "development", APP_URL: "http://localhost:4321" },
    { ...base, APP_URL: "https://203.0.113.7" }
  ];

  test("for every case the validator reports exactly the resolver's problems", () => {
    for (const env of cases) {
      const resolved = resolvePasskeyRpConfig(env);

      expect(passkeyRpConfigProblemsFromEnv(env)).toEqual(
        resolved.ok ? [] : resolved.problems
      );
    }
  });

  test("when the resolver accepts, the RP ID is the APP_URL host and every origin is covered", () => {
    for (const env of cases) {
      const resolved = resolvePasskeyRpConfig(env);

      if (!resolved.ok) continue;
      expect(resolved.rpId).toBe(new URL(env.APP_URL as string).hostname);
      for (const origin of resolved.origins) {
        const host = new URL(origin).hostname;

        expect(
          host === resolved.rpId || host.endsWith(`.${resolved.rpId}`)
        ).toBe(true);
      }
    }
  });

  test("validateEnv surfaces the problems and stays clean for a valid setup", () => {
    const bad = validateEnv(
      { ...base, AUTH_PASSKEY_EXTRA_ORIGINS: "https://example.com" },
      4
    );
    expect(bad.join("\n")).toMatch(/Passkey: RP ID "admin\.example\.com"/);
    const good = validateEnv({ ...base }, 4).filter((p) =>
      p.startsWith("Passkey")
    );
    expect(good).toEqual([]);
  });
});
