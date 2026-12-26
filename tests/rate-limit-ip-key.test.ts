/**
 * The per-source rate-limit key of a client address.
 *
 * One IPv6 subscriber holds a whole /64, so a limiter keyed on the full address
 * gives that host a fresh bucket per address. `rateLimitKeyForIp` is the one
 * place that turns an address into a bucket identity; the structural test at
 * the bottom keeps the auth routes on it.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import { checkAuthRateLimit } from "../src/lib/security/auth-rate-limit";
import { rateLimitKeyForIp } from "../src/lib/security/rate-limit";

describe("rateLimitKeyForIp", () => {
  test("IPv4 is keyed on the address itself", () => {
    expect(rateLimitKeyForIp("203.0.113.7")).toBe("203.0.113.7");
  });

  test("an IPv6 address is keyed on its /64 prefix", () => {
    expect(rateLimitKeyForIp("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe(
      "2001:0db8:0001:0002::/64"
    );
    expect(rateLimitKeyForIp("2001:db8:1:2:1111:2222:3333:4444")).toBe(
      "2001:0db8:0001:0002::/64"
    );
  });

  test("every spelling of the same prefix lands in one bucket", () => {
    const expected = "2001:0db8:0000:0000::/64";

    expect(rateLimitKeyForIp("2001:db8::1")).toBe(expected);
    expect(rateLimitKeyForIp("2001:0DB8:0:0:0:0:0:ffff")).toBe(expected);
    expect(rateLimitKeyForIp("2001:db8:0:0::")).toBe(expected);
    expect(rateLimitKeyForIp("[2001:db8::1]")).toBe(expected);
    expect(rateLimitKeyForIp("2001:db8::1%eth0")).toBe(expected);
    expect(rateLimitKeyForIp("  2001:db8::1  ")).toBe(expected);
  });

  test("a different /64 is a different bucket", () => {
    expect(rateLimitKeyForIp("2001:db8:0:1::1")).not.toBe(
      rateLimitKeyForIp("2001:db8:0:2::1")
    );
  });

  test("an IPv4-mapped IPv6 address is keyed on the IPv4 it carries", () => {
    expect(rateLimitKeyForIp("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(rateLimitKeyForIp("::FFFF:cb00:7107")).toBe("203.0.113.7");
    expect(rateLimitKeyForIp("0:0:0:0:0:ffff:203.0.113.7")).toBe("203.0.113.7");
  });

  test("loopback and unspecified addresses still parse as IPv6", () => {
    expect(rateLimitKeyForIp("::1")).toBe("0000:0000:0000:0000::/64");
    expect(rateLimitKeyForIp("::")).toBe("0000:0000:0000:0000::/64");
  });

  test("a zone id is dropped and a link-local address keys on its /64", () => {
    expect(rateLimitKeyForIp("fe80::1%eth0")).toBe("fe80:0000:0000:0000::/64");
    expect(rateLimitKeyForIp("fe80::2%eth1")).toBe("fe80:0000:0000:0000::/64");
  });

  test("an embedded dotted IPv4 tail is read as the low 32 bits of the same /64", () => {
    const expected = "2001:0db8:0001:0002::/64";

    expect(rateLimitKeyForIp("2001:db8:1:2::203.0.113.7")).toBe(expected);
    expect(rateLimitKeyForIp("2001:db8:1:2:0:0:203.0.113.7")).toBe(expected);
    expect(rateLimitKeyForIp("2001:db8:1:2::cb00:7107")).toBe(expected);
  });

  test("a value that is not an address is returned lower-cased and unchanged", () => {
    expect(rateLimitKeyForIp("unknown")).toBe("unknown");
    expect(rateLimitKeyForIp("UNKNOWN")).toBe("unknown");
    expect(rateLimitKeyForIp("")).toBe("");

    for (const malformed of [
      "2001:db8::1::2",
      "2001:db8:1:2:3:4:5:6:7",
      "2001:db8:1",
      "2001:zzzz::1",
      "::ffff:999.0.0.1",
      "1:2:3:4:5:6:7::8"
    ]) {
      expect(rateLimitKeyForIp(malformed)).toBe(malformed.toLowerCase());
    }
  });
});

describe("the auth source ceiling over IPv6", () => {
  test("addresses in the same /64 share one bucket", async () => {
    const previous = process.env.AUTH_SOURCE_RATE_LIMIT_MAX;

    process.env.AUTH_SOURCE_RATE_LIMIT_MAX = "5";

    try {
      let allowed = 0;

      for (let i = 0; i < 40; i += 1) {
        const result = await checkAuthRateLimit({
          clientIp: `2001:db8:5eed:1::${i.toString(16)}`,
          tenantId: `tenant-${i}`,
          scope: "login",
          config: { maxAttempts: 1000, windowMs: 60_000 }
        });

        if (result.allowed) allowed += 1;
      }

      expect(allowed).toBe(5);
    } finally {
      if (previous === undefined) delete process.env.AUTH_SOURCE_RATE_LIMIT_MAX;
      else process.env.AUTH_SOURCE_RATE_LIMIT_MAX = previous;
    }
  });

  test("another /64 has its own bucket", async () => {
    const previous = process.env.AUTH_SOURCE_RATE_LIMIT_MAX;

    process.env.AUTH_SOURCE_RATE_LIMIT_MAX = "1";

    try {
      const first = {
        tenantId: "t",
        scope: "login",
        config: { maxAttempts: 1000, windowMs: 60_000 }
      };

      expect(
        (await checkAuthRateLimit({ clientIp: "2001:db8:5eed:2::1", ...first }))
          .allowed
      ).toBe(true);
      expect(
        (await checkAuthRateLimit({ clientIp: "2001:db8:5eed:2::2", ...first }))
          .allowed
      ).toBe(false);
      expect(
        (await checkAuthRateLimit({ clientIp: "2001:db8:5eed:3::1", ...first }))
          .allowed
      ).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.AUTH_SOURCE_RATE_LIMIT_MAX;
      else process.env.AUTH_SOURCE_RATE_LIMIT_MAX = previous;
    }
  });
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);

    return statSync(path).isDirectory()
      ? sourceFiles(path)
      : path.endsWith(".ts")
        ? [path]
        : [];
  });
}

describe("every per-source limiter keys through the helper", () => {
  /** Files under `src` that charge or refund a limiter bucket. */
  const limiterFiles = sourceFiles("src")
    .map((file) => ({ file, text: readFileSync(file, "utf8") }))
    .filter(({ text }) =>
      /\b(?:check(?:Shared)?RateLimit|refundSharedRateLimit)\(/.test(text)
    );

  function offenders(pattern: RegExp): string[] {
    return limiterFiles.flatMap(({ file, text }) =>
      text
        .split("\n")
        .flatMap((line, index) =>
          pattern.test(line) && !/^\s*(?:\/\/|\*)/.test(line)
            ? [`${file}:${index + 1}`]
            : []
        )
    );
  }

  test("the scan reads the limiters it is meant to guard", () => {
    const files = limiterFiles.map(({ file }) => file);

    expect(files.length).toBeGreaterThan(40);
    expect(files).toContain("src/lib/security/public-search-guard.ts");
    expect(files).toContain("src/pages/api/v1/comments/index.ts");
    expect(files).toContain("src/pages/api/v1/auth/session.ts");
  });

  test("no template-literal key holds the raw client address", () => {
    // `comments:list:${clientIp}` or `omes-worker-poll-ip:${resolveClientIp(…)}`.
    expect(
      offenders(/`[^`]*\$\{\s*(?:[\w.]*\bclientIp\b|resolveClientIp\()/)
    ).toEqual([]);
  });

  test("the raw address is only ever held under the name `clientIp`", () => {
    // The webhook handlers pass their bucket identity around as `client`, which
    // the pattern above cannot follow. A raw address must not get that name.
    expect(
      offenders(/\b(?:const|let)\s+(?!clientIp\b)\w+\s*=\s*resolveClientIp\(/)
    ).toEqual([]);
  });
});
