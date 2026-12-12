/**
 * Issue #1981 — the blog feed resolves the media of all its items with ONE
 * `MediaLibraryPort.resolveMediaReferences` call instead of one per post, and
 * every item keeps exactly the image the single-post form picks for it.
 */
import { describe, expect, test } from "bun:test";

import {
  resolveNewsArticlePreviewImage,
  resolveNewsArticlePreviewImages
} from "../src/modules/blog-content/application/news-article-seo-metadata";
import type {
  MediaLibraryPort,
  ResolvedMediaReferenceDTO
} from "../src/modules/_shared/ports/media-library-port";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function media(n: number): ResolvedMediaReferenceDTO {
  return {
    publicUrl: `https://cdn.example.test/m${n}.jpg`,
    altText: `alt ${n}`,
    mimeType: "image/jpeg",
    width: 800,
    height: 600,
    sizeBytes: 1000 + n
  } as ResolvedMediaReferenceDTO;
}

function fakePort(resolvable: number[]) {
  const calls: (readonly string[])[] = [];
  const port = {
    resolveMediaReferences: async (
      _tx: unknown,
      _tenantId: string,
      ids: readonly string[]
    ) => {
      calls.push(ids);

      return new Map(
        resolvable
          .filter((n) => ids.includes(id(n)))
          .map((n) => [id(n), media(n)] as const)
      );
    }
  } as unknown as MediaLibraryPort;

  return { port, calls };
}

function post(featured: number | null, seo: number | null) {
  return {
    featuredMediaId: featured === null ? null : id(featured),
    seoImageMediaId: seo === null ? null : id(seo),
    bodyPortableText: null,
    contentJson: {}
  } as never;
}

function settings(fallback: number | null) {
  return {
    socialPreviewFallbackImageMediaId: fallback === null ? null : id(fallback),
    socialPreviewContentImageFallbackEnabled: true
  } as never;
}

const TX = {} as Bun.SQL;

describe("resolveNewsArticlePreviewImages (Issue #1981)", () => {
  test("a feed of 50 posts makes exactly one media resolution call", async () => {
    const posts = Array.from({ length: 50 }, (_, i) => post(i + 1, null));
    const { port, calls } = fakePort(posts.map((_, i) => i + 1));

    const images = await resolveNewsArticlePreviewImages(
      TX,
      TENANT_ID,
      port,
      settings(null),
      posts
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(50);
    expect(images).toHaveLength(50);
    expect(images[7]?.url).toBe("https://cdn.example.test/m8.jpg");
  });

  test("every item matches what the single-post form returns (same fixture)", async () => {
    const posts = [
      post(1, null), // featured resolves
      post(2, 3), // explicit SEO image wins over featured
      post(4, null), // featured does not resolve -> tenant fallback
      post(null, null), // nothing but the tenant fallback
      post(null, 9) // SEO image does not resolve -> tenant fallback
    ];
    const resolvable = [1, 2, 3, 5];
    const bulk = fakePort(resolvable);
    const images = await resolveNewsArticlePreviewImages(
      TX,
      TENANT_ID,
      bulk.port,
      settings(5),
      posts
    );

    for (const [index, entry] of posts.entries()) {
      const single = await resolveNewsArticlePreviewImage(
        TX,
        TENANT_ID,
        fakePort(resolvable).port,
        settings(5),
        entry
      );

      expect(images[index]).toEqual(single);
    }

    expect(bulk.calls).toHaveLength(1);
    expect(images.map((image) => image?.url)).toEqual([
      "https://cdn.example.test/m1.jpg",
      "https://cdn.example.test/m3.jpg",
      "https://cdn.example.test/m5.jpg",
      "https://cdn.example.test/m5.jpg",
      "https://cdn.example.test/m5.jpg"
    ]);
  });

  test("no posts means no media call; posts with no candidates make no call either", async () => {
    const empty = fakePort([]);

    expect(
      await resolveNewsArticlePreviewImages(
        TX,
        TENANT_ID,
        empty.port,
        settings(null),
        []
      )
    ).toEqual([]);
    expect(
      await resolveNewsArticlePreviewImages(
        TX,
        TENANT_ID,
        empty.port,
        settings(null),
        [post(null, null)]
      )
    ).toEqual([null]);
    expect(empty.calls).toHaveLength(0);
  });
});
