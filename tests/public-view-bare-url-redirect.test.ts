/**
 * What a BARE public URL still costs, and that nothing else about a public view
 * moved (Issue #1632).
 *
 * Owner decision of 2 December 2026 on #1632: the locale `307` is KEPT
 * (ADR-0098: the locale lives in the path, so the cache key carries it, and the
 * selection by cookie / tenant default / `Accept-Language` happens by redirect,
 * never by variation). What #1632 removed is the SECOND transaction of a served
 * view, and what it must not do is change a URL. This file pins the redirect
 * side of that bargain:
 *
 * - a bare URL of every cacheable HTML view redirects, to the PREFIXED spelling
 *   of the same path;
 * - the prefixed spelling is served, never redirected again (no loop, no hop on
 *   the page that is actually cached);
 * - the machine surfaces and the search page never redirect;
 * - the redirect itself is a `307` that no shared cache may keep
 *   (`private, no-store`), and its tenant lookup is skipped when the reader
 *   already has a valid locale cookie and fails OPEN when the lookup throws.
 *
 * `src/middleware.ts` imports the `astro:middleware` virtual module, so the
 * response shape is pinned on its source, as `localised-public-routes.test.ts`
 * does for the same file.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { stripComments } from "../scripts/lib/source-text";
import { resolvePublicLocaleRoute } from "../src/lib/i18n/public-locale-path";

const middleware = stripComments(
  readFileSync(path.resolve(import.meta.dir, "../src/middleware.ts"), "utf8")
);

/** The five HTML view routes that #1632 merged into one transaction. */
const VIEWS = [
  "/blog/acme",
  "/blog/acme/hello-world",
  "/blog/acme/category/news",
  "/blog/acme/tag/bun",
  "/blog/acme/pages/about"
];

describe("a bare public view URL still redirects to its prefixed spelling", () => {
  for (const view of VIEWS) {
    test(`${view}: redirect to /{locale}${view}, and the prefixed URL is served`, () => {
      const bare = resolvePublicLocaleRoute(view);

      expect(bare.action).toBe("redirect");

      if (bare.action !== "redirect") return;

      expect(bare.target("id")).toBe(`/id${view}`);
      expect(bare.target("en")).toBe(`/en${view}`);

      const served = resolvePublicLocaleRoute(`/id${view}`);

      expect(served).toEqual({
        action: "serve",
        locale: "id",
        servePathname: view
      });
    });
  }

  test("the search page and the machine surfaces never redirect", () => {
    for (const path of [
      "/blog/acme/search",
      "/blog/acme/feed.xml",
      "/blog/acme/sitemap-blog.xml"
    ]) {
      expect(resolvePublicLocaleRoute(path).action).toBe("ignore");
    }
  });
});

describe("the redirect response and its locale choice (src/middleware.ts)", () => {
  test("a 307 that is private, no-store, with a path-only Location", () => {
    const body = /function buildLocaleSelectionRedirect[\s\S]*?\n}\n/.exec(
      middleware
    )?.[0];

    expect(body).toBeDefined();
    expect(body).toContain("status: 307");
    expect(body).toContain('"Cache-Control": "private, no-store"');
    expect(body).toContain("Location: target.pathname + target.search");
    expect(body).not.toMatch(/\bVary\b/i);
  });

  test("the redirect branch runs before the page is served, and only for a bare URL", () => {
    const redirect = middleware.indexOf('localeRoute.action === "redirect"');
    const serve = middleware.indexOf('localeRoute.action === "serve"');

    expect(redirect).toBeGreaterThan(-1);
    expect(serve).toBeGreaterThan(redirect);
    expect(middleware).toContain(
      "resolvePublicLocaleRoute(context.url.pathname)"
    );
  });

  test("the tenant default is looked up only without a valid cookie, and a failed lookup fails open", () => {
    const body = /async function resolvePublicRedirectLocale[\s\S]*?\n}\n/.exec(
      middleware
    )?.[0];

    expect(body).toBeDefined();
    expect(body).toContain("if (tenantCode && !coerceLocale(cookieValue))");
    expect(body).toMatch(
      /try \{[\s\S]*resolvePublicTenantByCode[\s\S]*\} catch/
    );
    expect(body).toContain("tenant_default_unavailable");
    // Served pages never take this path: the lookup lives only in this function.
    expect(middleware.match(/resolvePublicTenantByCode\(/g)?.length ?? 0).toBe(
      1
    );
  });
});
