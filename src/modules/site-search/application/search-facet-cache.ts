/**
 * A short, in-process cache of the public search FACET counts (Issue #1980).
 *
 * A facet request re-scans the whole matching set of a tenant's documents
 * (one pass for the type counts, one for the term facets, one more per active
 * term filter), and the reader's next click repeats it with the same inputs.
 * The counts only need to be roughly current, so one answer is reused for a
 * short TTL.
 *
 * ## What keeps it safe
 *
 * - The key starts with the TENANT and carries every input the counts depend
 *   on: locale, the built tsquery text, the type filter, the term filters
 *   (order-independent) and the tenant's admitted-type allow-list. Two inputs
 *   that could produce different counts never share a key.
 * - It stores counts that the very same query already returned to a public,
 *   anonymous caller; nothing here is read from a principal.
 * - It is bounded (entries and TTL), per process, and never an authorization
 *   source. Another process refetches within the TTL.
 * - Writers to the index drop the tenant's entries (`invalidateSearchFacetCache`)
 *   so a process that indexes a document does not keep serving the old counts;
 *   a write on another process is visible after at most the TTL.
 */
import type { FacetCountOptions, SearchFacets } from "./search-service";

/** How long one answer is reused. Short on purpose: counts may lag the index by this much. */
export const SEARCH_FACET_CACHE_TTL_MS = 30_000;

/** Upper bound on cached answers per process; the oldest entry is evicted first. */
export const SEARCH_FACET_CACHE_MAX_ENTRIES = 500;

type Entry = { expiresAt: number; facets: SearchFacets };

const entries = new Map<string, Entry>();

/** The tenant comes FIRST so a tenant's entries share a prefix and can be dropped together. */
export function buildSearchFacetCacheKey(
  tenantId: string,
  options: FacetCountOptions,
  tsQueryText: string
): string {
  const terms = Object.entries(options.termFilters ?? {})
    .filter(([, value]) => typeof value === "string" && value.length > 0)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const allowed =
    options.enabledResourceTypes == null
      ? null
      : [...options.enabledResourceTypes].sort();

  return JSON.stringify([
    tenantId,
    options.locale,
    tsQueryText,
    options.resourceType ?? null,
    terms,
    allowed
  ]);
}

export function getCachedSearchFacets(
  key: string,
  now: number = Date.now()
): SearchFacets | null {
  const entry = entries.get(key);

  if (!entry) return null;

  if (entry.expiresAt <= now) {
    entries.delete(key);

    return null;
  }

  return structuredClone(entry.facets);
}

export function storeSearchFacets(
  key: string,
  facets: SearchFacets,
  now: number = Date.now()
): void {
  entries.delete(key);

  while (entries.size >= SEARCH_FACET_CACHE_MAX_ENTRIES) {
    const oldest = entries.keys().next();

    if (oldest.done) break;
    entries.delete(oldest.value);
  }

  entries.set(key, {
    expiresAt: now + SEARCH_FACET_CACHE_TTL_MS,
    facets: structuredClone(facets)
  });
}

/** Drops every cached answer of one tenant (called when its index changes). */
export function invalidateSearchFacetCache(tenantId: string): void {
  const prefix = `[${JSON.stringify(tenantId)},`;

  for (const key of entries.keys()) {
    if (key.startsWith(prefix)) entries.delete(key);
  }
}

export function resetSearchFacetCacheForTests(): void {
  entries.clear();
}

export function searchFacetCacheSizeForTests(): number {
  return entries.size;
}
