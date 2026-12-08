/**
 * Issue #1713 — links that still name the bare public URL point straight at the
 * locale-prefixed one, so normal navigation skips the ADR-0098 307 hop.
 *
 * Pure (no database). The second half pins what must NOT move: canonical,
 * hreflang and the bare-path redirect are produced by the same helpers as
 * before, and the feed/sitemap/search surfaces are never prefixed.
 */
import { describe, expect, test } from "bun:test";

import { buildCommentableResourceUrl } from "../src/modules/comments/application/commentable-resource-engine";
import {
  buildHreflangAlternates,
  buildLocalisedPublicUrls,
  localizePublicLink,
  resolvePublicLocaleRoute
} from "../src/lib/i18n/public-locale-path";
import type { CommentableResourceDescriptor } from "../src/modules/_shared/module-contract";
import { listModules } from "../src/modules";

describe("localizePublicLink", () => {
  test("prefixes a post, a page and a tenant index with the given locale", () => {
    expect(localizePublicLink("/blog/acme/hello", "id")).toBe(
      "/id/blog/acme/hello"
    );
    expect(localizePublicLink("/blog/acme/pages/redaksi", "en")).toBe(
      "/en/blog/acme/pages/redaksi"
    );
    expect(localizePublicLink("/blog/acme", "id")).toBe("/id/blog/acme");
  });

  test("keeps the query string and fragment", () => {
    expect(localizePublicLink("/blog/acme/hello?x=1#c", "id")).toBe(
      "/id/blog/acme/hello?x=1#c"
    );
  });

  test("is idempotent: an already prefixed link is re-stated, never nested", () => {
    expect(localizePublicLink("/en/blog/acme/hello", "id")).toBe(
      "/id/blog/acme/hello"
    );
    expect(
      localizePublicLink(localizePublicLink("/blog/acme/hello", "id"), "id")
    ).toBe("/id/blog/acme/hello");
  });

  test("leaves non-prefixed surfaces untouched", () => {
    for (const path of [
      "/blog/acme/search",
      "/blog/acme/feed.xml",
      "/blog/acme/sitemap-blog.xml",
      "/robots.txt",
      "/admin/blog"
    ]) {
      expect(localizePublicLink(path, "id")).toBe(path);
    }
  });

  test("absent or unsupported locale, absolute and protocol-relative URLs stay as they were", () => {
    expect(localizePublicLink("/blog/acme/hello", null)).toBe(
      "/blog/acme/hello"
    );
    expect(localizePublicLink("/blog/acme/hello", undefined)).toBe(
      "/blog/acme/hello"
    );
    expect(localizePublicLink("/blog/acme/hello", "xx")).toBe(
      "/blog/acme/hello"
    );
    expect(localizePublicLink("https://e.example/blog/a/b", "id")).toBe(
      "https://e.example/blog/a/b"
    );
    expect(localizePublicLink("//e.example/blog/a/b", "id")).toBe(
      "//e.example/blog/a/b"
    );
  });

  test("a tenant code or slug that merely starts with a locale is not mistaken for one", () => {
    expect(localizePublicLink("/blog/idn/entrepreneurship", "en")).toBe(
      "/en/blog/idn/entrepreneurship"
    );
  });
});

describe("comments URL builder", () => {
  const descriptor: CommentableResourceDescriptor = {
    key: "blog_content.post",
    ownerModuleKey: "blog_content",
    resourceType: "blog_post",
    tableName: "awcms_blog_posts",
    localeColumn: "locale",
    slugColumn: "slug",
    urlTemplate: "/blog/:tenantCode/:slug",
    publicationFilter: { equals: { status: "published" } },
    defaultPolicy: "moderated-anonymous"
  };

  test("uses the request locale when given, bare path otherwise", () => {
    const parts = { resourceId: "1", slug: "hello", tenantCode: "acme" };

    expect(buildCommentableResourceUrl(descriptor, parts)).toBe(
      "/blog/acme/hello"
    );
    expect(
      buildCommentableResourceUrl(descriptor, { ...parts, locale: "id" })
    ).toBe("/id/blog/acme/hello");
  });

  test("the registered blog_content descriptor is still the bare template (the builder, not the template, prefixes)", () => {
    const blog = listModules().find((m) => m.key === "blog_content");

    expect(
      blog?.commentableResources?.find((r) => r.resourceType === "blog_post")
        ?.urlTemplate
    ).toBe("/blog/:tenantCode/:slug");
  });
});

describe("canonical, hreflang and the bare redirect are unchanged", () => {
  test("canonical and hreflang still come from buildLocalisedPublicUrls", () => {
    const urls = buildLocalisedPublicUrls(
      "https://cms.example",
      "/blog/acme/hello",
      "id",
      "en"
    );

    expect(urls.canonicalUrl).toBe("https://cms.example/id/blog/acme/hello");
    expect(urls.hreflangAlternates.map((a) => a.href)).toEqual([
      "https://cms.example/en/blog/acme/hello",
      "https://cms.example/id/blog/acme/hello",
      "https://cms.example/en/blog/acme/hello"
    ]);
    expect(buildHreflangAlternates("/blog/acme/search")).toEqual([]);
  });

  test("the bare path still redirects (ADR-0098: the 307 is kept)", () => {
    expect(resolvePublicLocaleRoute("/blog/acme/hello").action).toBe(
      "redirect"
    );
  });

  test("sitemap/feed code does not use the link localiser", async () => {
    for (const file of [
      "src/pages/blog/[tenantCode]/sitemap-blog.xml.ts",
      "src/pages/blog/[tenantCode]/feed.xml.ts",
      "src/lib/seo/canonical.ts"
    ]) {
      const f = Bun.file(`${import.meta.dir}/../${file}`);

      if (await f.exists()) {
        expect(await f.text()).not.toContain("localizePublicLink");
      }
    }
  });
});
