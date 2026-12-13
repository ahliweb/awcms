/**
 * Issue #1980: facet counts are reused for a short TTL (tenant-first key,
 * invalidated by index writes) and `ts_headline` runs only for the rows of the
 * returned page, in a second step. A fake `tx` records the SQL; no database.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test
} from "bun:test";

import {
  buildSearchFacetCacheKey,
  invalidateSearchFacetCache,
  resetSearchFacetCacheForTests,
  SEARCH_FACET_CACHE_MAX_ENTRIES,
  SEARCH_FACET_CACHE_TTL_MS,
  searchFacetCacheSizeForTests
} from "../src/modules/site-search/application/search-facet-cache";
import {
  countSearchFacets,
  searchSiteContent
} from "../src/modules/site-search/application/search-service";

type Recorded = { sql: string; values: unknown[] };

function fakeTx(responses: unknown[][]): { tx: Bun.SQL; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const queue = [...responses];
  const run = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    calls.push({ sql: strings.join("?"), values });

    return queue.shift() ?? [];
  };
  const tx = Object.assign(run, {
    array: (items: unknown[]) => items
  }) as unknown as Bun.SQL;

  return { tx, calls };
}

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";
const OPTIONS = { query: "layanan", locale: "id" };

// A facet run is: the type counts, then the shared term pass.
const TYPES = [{ value: "blog_post", count: 3 }];
const TERMS = [
  { facet: "channel", value: "politik", label: "Politik", count: 2 }
];

describe("facet cache", () => {
  beforeEach(() => resetSearchFacetCacheForTests());
  afterEach(() => setSystemTime());

  test("a repeat of the same request is answered without touching the database", async () => {
    const first = fakeTx([TYPES, TERMS]);
    const one = await countSearchFacets(first.tx, TENANT_A, OPTIONS);

    expect(first.calls).toHaveLength(2);

    const second = fakeTx([]);
    const two = await countSearchFacets(second.tx, TENANT_A, OPTIONS);

    expect(second.calls).toHaveLength(0);
    expect(two).toEqual(one);
    expect(one.resourceTypes).toEqual([{ value: "blog_post", count: 3 }]);
    expect(one.terms.channel?.[0]?.label).toBe("Politik");
  });

  test("a cached answer cannot be mutated by the caller", async () => {
    const first = fakeTx([TYPES, TERMS]);
    const one = await countSearchFacets(first.tx, TENANT_A, OPTIONS);

    one.resourceTypes.length = 0;

    const two = await countSearchFacets(fakeTx([]).tx, TENANT_A, OPTIONS);

    expect(two.resourceTypes).toHaveLength(1);
  });

  test("another tenant never reads this tenant's counts", async () => {
    await countSearchFacets(fakeTx([TYPES, TERMS]).tx, TENANT_A, OPTIONS);

    const other = fakeTx([[], []]);
    const result = await countSearchFacets(other.tx, TENANT_B, OPTIONS);

    expect(other.calls).toHaveLength(2);
    expect(result.resourceTypes).toEqual([]);
  });

  test("locale, type filter, term filters and allow-list each change the key", () => {
    const base = buildSearchFacetCacheKey(TENANT_A, OPTIONS, "layanan:*");
    const variants = [
      buildSearchFacetCacheKey(
        TENANT_A,
        { ...OPTIONS, locale: "en" },
        "layanan:*"
      ),
      buildSearchFacetCacheKey(
        TENANT_A,
        { ...OPTIONS, resourceType: "blog_post" },
        "layanan:*"
      ),
      buildSearchFacetCacheKey(
        TENANT_A,
        { ...OPTIONS, termFilters: { channel: "politik" } },
        "layanan:*"
      ),
      buildSearchFacetCacheKey(
        TENANT_A,
        { ...OPTIONS, enabledResourceTypes: ["blog_post"] },
        "layanan:*"
      ),
      buildSearchFacetCacheKey(TENANT_A, OPTIONS, "kesehatan:*"),
      buildSearchFacetCacheKey(TENANT_B, OPTIONS, "layanan:*")
    ];

    expect(new Set([base, ...variants]).size).toBe(variants.length + 1);
  });

  test("term-filter and allow-list order do not matter", () => {
    expect(
      buildSearchFacetCacheKey(
        TENANT_A,
        {
          ...OPTIONS,
          termFilters: { a: "1", b: "2" },
          enabledResourceTypes: ["x", "y"]
        },
        "q"
      )
    ).toBe(
      buildSearchFacetCacheKey(
        TENANT_A,
        {
          ...OPTIONS,
          termFilters: { b: "2", a: "1" },
          enabledResourceTypes: ["y", "x"]
        },
        "q"
      )
    );
  });

  test("the answer expires after the TTL", async () => {
    setSystemTime(new Date("2026-12-11T00:00:00Z"));
    await countSearchFacets(fakeTx([TYPES, TERMS]).tx, TENANT_A, OPTIONS);

    setSystemTime(new Date(Date.now() + SEARCH_FACET_CACHE_TTL_MS - 1));
    expect(
      (await countSearchFacets(fakeTx([]).tx, TENANT_A, OPTIONS)).resourceTypes
    ).toHaveLength(1);

    setSystemTime(new Date(Date.now() + 2));
    const refetch = fakeTx([[], []]);
    await countSearchFacets(refetch.tx, TENANT_A, OPTIONS);

    expect(refetch.calls).toHaveLength(2);
  });

  test("an index write drops only that tenant's entries", async () => {
    await countSearchFacets(fakeTx([TYPES, TERMS]).tx, TENANT_A, OPTIONS);
    await countSearchFacets(fakeTx([TYPES, TERMS]).tx, TENANT_B, OPTIONS);

    invalidateSearchFacetCache(TENANT_A);

    const a = fakeTx([[], []]);
    await countSearchFacets(a.tx, TENANT_A, OPTIONS);
    expect(a.calls).toHaveLength(2);

    const b = fakeTx([]);
    await countSearchFacets(b.tx, TENANT_B, OPTIONS);
    expect(b.calls).toHaveLength(0);
  });

  test("the cache is bounded", async () => {
    for (
      let index = 0;
      index < SEARCH_FACET_CACHE_MAX_ENTRIES + 25;
      index += 1
    ) {
      await countSearchFacets(fakeTx([[], []]).tx, TENANT_A, {
        ...OPTIONS,
        query: `term${index}`
      });
    }

    expect(searchFacetCacheSizeForTests()).toBe(SEARCH_FACET_CACHE_MAX_ENTRIES);
  });

  test("an unusable query neither queries nor caches", async () => {
    const run = fakeTx([]);

    expect(
      await countSearchFacets(run.tx, TENANT_A, { ...OPTIONS, query: "!!" })
    ).toEqual({
      resourceTypes: [],
      terms: {}
    });
    expect(run.calls).toHaveLength(0);
    expect(searchFacetCacheSizeForTests()).toBe(0);
  });
});

describe("snippet step", () => {
  const row = (id: string, rank: number) => ({
    resource_type: "blog_post",
    resource_id: `r-${id}`,
    url: `/blog/acme/${id}`,
    title: `Title ${id}`,
    locale: "id",
    id_text: id,
    rank
  });

  test("the ranking query carries no ts_headline; a second query supplies the snippets", async () => {
    const run = fakeTx([
      [row("a", 0.9), row("b", 0.8)],
      [
        { id_text: "a", snippet: "alpha" },
        { id_text: "b", snippet: "beta" }
      ]
    ]);
    const result = await searchSiteContent(run.tx, TENANT_A, {
      ...OPTIONS,
      limit: 5
    });

    expect(run.calls).toHaveLength(2);
    expect(run.calls[0]!.sql).not.toContain("ts_headline");
    expect(run.calls[1]!.sql).toContain("ts_headline");
    expect(run.calls[1]!.sql).toContain("d.tenant_id = ?");
    expect(result.items.map((item) => item.snippet)).toEqual(["alpha", "beta"]);
    expect(result.items.map((item) => item.resourceId)).toEqual(["r-a", "r-b"]);
    expect(result.nextCursor).toBeNull();
  });

  test("the extra lookahead row gets no snippet and only page rows are requested", async () => {
    const run = fakeTx([
      [row("a", 0.9), row("b", 0.8), row("c", 0.7)],
      [
        { id_text: "a", snippet: "alpha" },
        { id_text: "b", snippet: "beta" }
      ]
    ]);
    const result = await searchSiteContent(run.tx, TENANT_A, {
      ...OPTIONS,
      limit: 2
    });

    expect(run.calls[1]!.values).toContainEqual(["a", "b"]);
    expect(result.items).toHaveLength(2);
    expect(result.nextCursor).not.toBeNull();
  });

  test("no rows means no second query", async () => {
    const run = fakeTx([[]]);
    const result = await searchSiteContent(run.tx, TENANT_A, {
      ...OPTIONS,
      limit: 5
    });

    expect(run.calls).toHaveLength(1);
    expect(result).toEqual({ items: [], nextCursor: null });
  });

  test("a row removed between the steps has an empty snippet, not an error", async () => {
    const run = fakeTx([[row("a", 0.9)], []]);
    const result = await searchSiteContent(run.tx, TENANT_A, {
      ...OPTIONS,
      limit: 5
    });

    expect(result.items[0]!.snippet).toBe("");
  });
});
