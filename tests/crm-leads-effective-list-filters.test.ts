/**
 * The filters the admin lead list SHOWS are the filters its query APPLIED
 * (Issue #1830, audit L7). The loader dropped an unknown value silently, and the
 * page echoed the raw URL value, so a chip, a selection and the "filtered"
 * summary described a filter that did nothing.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { stripComments } from "../scripts/lib/source-text";
import {
  effectiveLeadListFilters,
  sourceKindOrNull
} from "../src/modules/crm-leads/application/screen-loaders";

const PIPELINE = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";

describe("effectiveLeadListFilters", () => {
  test("keeps each known value, normalised", () => {
    expect(
      effectiveLeadListFilters({
        pipeline: PIPELINE,
        category: "working",
        owner: "unassigned",
        source: "api"
      })
    ).toEqual({
      pipeline: PIPELINE.toLowerCase(),
      category: "working",
      owner: "unassigned",
      source: "api"
    });
    expect(effectiveLeadListFilters({ owner: "me" })).toEqual({ owner: "me" });
  });

  test("drops every value the closed lists do not know, so none is shown", () => {
    expect(
      effectiveLeadListFilters({
        pipeline: "not-a-uuid",
        category: "nope",
        owner: "someone-else",
        source: "carrier-pigeon"
      })
    ).toEqual({});
    expect(effectiveLeadListFilters({})).toEqual({});
  });

  test("agrees with the query's own source parser", () => {
    for (const value of ["api", "manual", "carrier-pigeon", ""]) {
      expect(effectiveLeadListFilters({ source: value }).source ?? null).toBe(
        sourceKindOrNull(value)
      );
    }
  });

  test("the page renders its parsed filters through it", () => {
    const page = stripComments(
      readFileSync("src/pages/admin/crm-leads.astro", "utf8")
    );

    expect(page).toContain(
      "filters: effectiveLeadListFilters(parsedQuery.filters)"
    );
    expect(page).not.toMatch(/const query = parseDataPageQuery\(/);
  });
});
