/**
 * The per-source ceiling on the server-rendered public search pages.
 *
 * `/search` and `/blog/{tenantCode}/search` are `private, no-store`, so every
 * request reaches the database. Two things are asserted: the guard refuses past
 * the ceiling with `429` and `Retry-After`, and a structural test pins every
 * public search route under `src/pages` to a limiter so a new search route
 * cannot ship without one.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import {
  boundPublicSearchTerm,
  guardPublicSearchPage,
  PUBLIC_SEARCH_TERM_MAX_LENGTH
} from "../src/lib/security/public-search-guard";
import { MAX_QUERY_LENGTH } from "../src/modules/site-search/domain/search-query";
import { checkSharedRateLimit } from "../src/lib/security/rate-limit";

function request(): Request {
  return new Request("https://example.test/search?q=hello");
}

describe("guardPublicSearchPage", () => {
  test("allows requests under the ceiling and refuses past it", async () => {
    const address = "198.51.100.10";
    let refusedAt = -1;

    for (let i = 1; i <= 80; i += 1) {
      const refused = await guardPublicSearchPage(request(), address);

      if (refused) {
        refusedAt = i;
        break;
      }
    }

    // The default ceiling is 60 per window.
    expect(refusedAt).toBe(61);
  });

  test("the refusal is a no-store 429 with Retry-After and a fixed body", async () => {
    const address = "198.51.100.11";
    let refused: Response | null = null;

    for (let i = 0; i < 80 && !refused; i += 1) {
      refused = await guardPublicSearchPage(
        new Request("https://example.test/search?q=<script>alert(1)</script>"),
        address
      );
    }

    expect(refused).not.toBeNull();
    expect(refused!.status).toBe(429);
    expect(Number(refused!.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(refused!.headers.get("cache-control")).toBe("no-store");
    expect(refused!.headers.get("content-type")).toContain("text/html");

    const body = await refused!.text();

    expect(body).toContain("Too many search requests");
    expect(body).not.toContain("script");
  });

  test("one source does not spend another source's allowance", async () => {
    for (let i = 0; i < 80; i += 1) {
      await guardPublicSearchPage(request(), "198.51.100.12");
    }

    expect(await guardPublicSearchPage(request(), "198.51.100.13")).toBeNull();
  });

  test("addresses in one IPv6 /64 share an allowance, another /64 has its own", async () => {
    let allowed = 0;

    for (let i = 1; i <= 80; i += 1) {
      const address = `2001:db8:5ea:1::${i.toString(16)}`;

      if (!(await guardPublicSearchPage(request(), address))) allowed += 1;
    }

    expect(allowed).toBe(60);
    expect(
      await guardPublicSearchPage(request(), "2001:db8:5ea:2::1")
    ).toBeNull();
  });

  test("the pages have a bucket of their own, apart from the JSON endpoint", async () => {
    const address = "198.51.100.14";

    for (let i = 0; i < 80; i += 1) {
      await guardPublicSearchPage(request(), address);
    }

    expect(await guardPublicSearchPage(request(), address)).not.toBeNull();

    const api = await checkSharedRateLimit(`site-search:query:${address}`, {
      maxAttempts: 60,
      windowMs: 60_000
    });

    expect(api.allowed).toBe(true);
  });
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);

    return statSync(path).isDirectory()
      ? sourceFiles(path)
      : path.endsWith(".ts") || path.endsWith(".astro")
        ? [path]
        : [];
  });
}

describe("every public search route has a limiter", () => {
  const searchRoutes = sourceFiles("src/pages").filter((file) =>
    // The two pages, and the two anonymous JSON endpoints. The admin routes
    // under `site-search/` (settings, index) are authenticated and out of scope.
    /(^|[\\/])search\.(ts|astro)$|site-search[\\/](query|suggest)\.ts$/.test(
      file
    )
  );

  test("the scan finds the known search routes", () => {
    const names = searchRoutes.map((file) => file.replaceAll("\\", "/"));

    expect(names).toContain("src/pages/search.ts");
    expect(names).toContain("src/pages/blog/[tenantCode]/search.ts");
    expect(names).toContain("src/pages/api/v1/site-search/query.ts");
  });

  test("each one calls the page guard or its own shared limiter", () => {
    const unguarded = searchRoutes.filter((file) => {
      const source = readFileSync(file, "utf8");

      return !(
        source.includes("guardPublicSearchPage(") ||
        source.includes("checkSharedRateLimit(")
      );
    });

    expect(unguarded).toEqual([]);
  });

  test("both server-rendered pages use the page guard before any database work", () => {
    for (const file of [
      "src/pages/search.ts",
      "src/pages/blog/[tenantCode]/search.ts"
    ]) {
      const source = readFileSync(file, "utf8");
      const guardAt = source.indexOf("guardPublicSearchPage(");

      expect(guardAt).toBeGreaterThan(-1);
      expect(guardAt).toBeLessThan(source.indexOf("getDatabaseClient()"));
    }
  });

  test("the blog search page bounds the query with the neutral guard helper, not site_search", () => {
    const source = readFileSync(
      "src/pages/blog/[tenantCode]/search.ts",
      "utf8"
    );

    expect(source).toContain("boundPublicSearchTerm(");
    expect(source).not.toContain("modules/site-search");
  });
});

describe("boundPublicSearchTerm", () => {
  test("keeps the cap equal to the site-search MAX_QUERY_LENGTH", () => {
    expect(PUBLIC_SEARCH_TERM_MAX_LENGTH).toBe(MAX_QUERY_LENGTH);
  });

  test("missing and blank terms are an empty value, not a refusal", () => {
    expect(boundPublicSearchTerm(null)).toEqual({ ok: true, value: "" });
    expect(boundPublicSearchTerm("")).toEqual({ ok: true, value: "" });
    expect(boundPublicSearchTerm("  \t\n ")).toEqual({ ok: true, value: "" });
  });

  test("control characters and DEL become spaces, whitespace collapses", () => {
    const raw = `  a${String.fromCharCode(0)}b${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}c   d  `;
    expect(boundPublicSearchTerm(raw)).toEqual({ ok: true, value: "a b c d" });
  });

  test("accepts exactly 128 characters and refuses 129", () => {
    expect(boundPublicSearchTerm("a".repeat(128))).toEqual({
      ok: true,
      value: "a".repeat(128)
    });
    expect(boundPublicSearchTerm("a".repeat(129))).toEqual({
      ok: false,
      reason: "too_long"
    });
  });

  test("the cap applies after collapsing whitespace", () => {
    const spaced = `${"a".repeat(100)}${" ".repeat(50)}${"b".repeat(20)}`;
    expect(boundPublicSearchTerm(spaced)).toEqual({
      ok: true,
      value: `${"a".repeat(100)} ${"b".repeat(20)}`
    });
  });
});
