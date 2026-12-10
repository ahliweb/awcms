/**
 * ADR-0168 S3 prerequisite, item 5 (Issue #1608): `config:validate` refuses an
 * RP ID that is not a registrable-domain suffix of every configured origin.
 */
import { describe, expect, test } from "bun:test";
import {
  KNOWN_PUBLIC_SUFFIXES,
  passkeyRpConfigProblems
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

describe("config:validate wiring", () => {
  const base = {
    APP_ENV: "production",
    APP_URL: "https://admin.example.com",
    AUTH_PASSKEY_ENABLED: "true"
  };

  test("silent when passkeys are not enabled, whatever else is set", () => {
    for (const env of [
      {},
      { AUTH_PASSKEY_RP_ID: "other.com", APP_URL: "https://admin.example.com" },
      { ...base, AUTH_PASSKEY_ENABLED: "false", AUTH_PASSKEY_RP_ID: "com" }
    ]) {
      expect(passkeyRpConfigProblemsFromEnv(env)).toEqual([]);
    }
  });

  test("the RP ID defaults to the exact APP_URL host", () => {
    expect(passkeyRpConfigProblemsFromEnv(base)).toEqual([]);
  });

  test("a parent-domain RP ID and a matching extra origin are accepted", () => {
    expect(
      passkeyRpConfigProblemsFromEnv({
        ...base,
        AUTH_PASSKEY_RP_ID: "example.com",
        AUTH_PASSKEY_EXTRA_ORIGINS:
          "https://app.example.com, https://example.com"
      })
    ).toEqual([]);
  });

  test("an extra origin the exact-host RP ID does not cover is refused", () => {
    const problems = passkeyRpConfigProblemsFromEnv({
      ...base,
      AUTH_PASSKEY_EXTRA_ORIGINS: "https://app.example.com"
    });
    expect(problems.join("\n")).toMatch(/app\.example\.com/);
  });

  test("a foreign or public-suffix RP ID is refused", () => {
    for (const rpId of ["other.com", "com", "example.org"]) {
      expect(
        passkeyRpConfigProblemsFromEnv({ ...base, AUTH_PASSKEY_RP_ID: rpId })
          .length
      ).toBeGreaterThan(0);
    }
  });

  test("a missing or invalid APP_URL is reported, not thrown", () => {
    expect(
      passkeyRpConfigProblemsFromEnv({ AUTH_PASSKEY_ENABLED: "true" })
    ).toHaveLength(1);
    expect(
      passkeyRpConfigProblemsFromEnv({
        AUTH_PASSKEY_ENABLED: "true",
        APP_URL: "nonsense"
      })
    ).toHaveLength(1);
  });

  test("validateEnv surfaces it and stays clean for a valid setup", () => {
    const valid = validateEnv(
      { ...base, AUTH_PASSKEY_RP_ID: "example.org" },
      4
    );
    expect(valid.join("\n")).toMatch(/Passkey: RP ID "example\.org"/);
    const good = validateEnv({ ...base }, 4).filter((p) =>
      p.startsWith("Passkey")
    );
    expect(good).toEqual([]);
  });
});
