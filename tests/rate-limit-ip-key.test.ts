/**
 * The per-source rate-limit key of a client address.
 *
 * One IPv6 subscriber holds a whole /64, so a limiter keyed on the full address
 * gives that host a fresh bucket per address. `rateLimitKeyForIp` is the one
 * place that turns an address into a bucket identity; the structural tests
 * at the bottom keep every per-source limiter under `src` on it.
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
      : /\.(?:ts|astro)$/.test(path)
        ? [path]
        : [];
  });
}

/** Blanks whole-line comments and keeps the line numbers. */
function withoutComments(text: string): string {
  return text
    .split("\n")
    .map((line) => (/^\s*(?:\/\/|\/?\*)/.test(line) ? "" : line))
    .join("\n");
}

describe("every per-source limiter keys through the helper", () => {
  // A raw address is called `clientIp`, or `clientAddress` before the proxy
  // headers are read. It may become part of a text only through the key helper
  // or a hash. The rules run on every file under `src`, not only on the files
  // that name a limiter, because a key can be built in one file and charged in
  // another.
  const RAW = "(?:\\bclientIp\\b|\\bclientAddress\\b|\\bresolveClientIp\\()";
  const files = sourceFiles("src").map((file) => ({
    file,
    code: withoutComments(readFileSync(file, "utf8"))
  }));

  function find(
    pattern: RegExp,
    accept: (match: string) => boolean = () => false,
    sources = files
  ): string[] {
    return sources.flatMap(({ file, code }) =>
      [...code.matchAll(pattern)]
        .filter(([match]) => !accept(match))
        .map(
          (match) => `${file}:${code.slice(0, match.index).split("\n").length}`
        )
    );
  }

  const throughHelper = (match: string) =>
    /rateLimitKeyForIp\(|\w*(?:hash|Hash)\w*\(/.test(match);

  const RULES = {
    "interpolated into a text": (sources = files) =>
      find(
        new RegExp(`\\$\\{[^{}]*?${RAW}[^{}]*\\}`, "g"),
        throughHelper,
        sources
      ),
    "joined to a text": (sources = files) =>
      find(new RegExp(`["'\`]\\s*\\+\\s*${RAW}`, "g"), undefined, sources),
    "handed to a key builder": (sources = files) =>
      find(
        new RegExp(`\\w*(?:Bucket|Key)\\w*\\([^();]*?${RAW}`, "g"),
        throughHelper,
        sources
      ),
    // The webhook handlers pass their bucket identity around as `client`; a raw
    // address must not get another name than `clientIp`.
    "kept under another name": (sources = files) =>
      find(
        /\b(?:const|let)\s+(?!clientIp\b)\w+(?:\s*:[^=;]+)?\s*=\s*resolveClientIp\(/g,
        undefined,
        sources
      )
  };

  test("the scan reads the files it is meant to guard", () => {
    const names = files.map(({ file }) => file);

    expect(names).toContain("src/middleware.ts");
    expect(names).toContain("src/pages/admin/users.astro");
    expect(names).toContain("src/pages/api/v1/comments/index.ts");
  });

  for (const [title, rule] of Object.entries(RULES)) {
    test(`no raw client address is ${title}`, () => {
      expect(rule()).toEqual([]);
    });
  }

  const REFUSED: [keyof typeof RULES, string][] = [
    ["interpolated into a text", "limit(`list:${clientIp}`)"],
    ["interpolated into a text", "limit(`a:${input.clientIp}:b`)"],
    ["interpolated into a text", "limit(`a:${resolveClientIp(request, c)}`)"],
    ["interpolated into a text", 'limit(`a:${ctx.clientAddress ?? "none"}`)'],
    ["joined to a text", 'limit("list:" + clientIp)'],
    ["handed to a key builder", "limit(ipBucketKey(clientIp))"],
    ["handed to a key builder", "limit(attemptBucketKey(tenant, clientIp))"],
    ["kept under another name", "const ip = resolveClientIp(request, c);"],
    ["kept under another name", "const a: string =\n  resolveClientIp(r, c);"]
  ];

  test("the failed-credential count of the middleware uses the helper", () => {
    // It hands its key over as a function, which the rules above cannot follow.
    expect(
      files.find(({ file }) => file === "src/middleware.ts")!.code
    ).toMatch(/key: \(\) =>\s*rateLimitKeyForIp\(\s*resolveClientIp\(/);
  });

  test("each rule finds the shape it is written for", () => {
    for (const [title, code] of REFUSED) {
      expect({ code, found: RULES[title]([{ file: "x.ts", code }]) }).toEqual({
        code,
        found: ["x.ts:1"]
      });
    }
  });

  test("the helper, a hash and the plain name are accepted", () => {
    const code = [
      "limit(`list:${rateLimitKeyForIp(clientIp)}`)",
      "limit(`p:${rateLimitKeyForIp(resolveClientIp(request, c))}`)",
      "sql`${persistableClientIpHash(clientIp)}`",
      "const clientIp = resolveClientIp(request, clientAddress);",
      "const client = rateLimitKeyForIp(resolveClientIp(request, c));"
    ].join("\n");

    for (const rule of Object.values(RULES)) {
      expect(rule([{ file: "x.ts", code }])).toEqual([]);
    }
  });
});
