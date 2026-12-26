/**
 * Finding a lead by part of its name (Issue #2339): the query validation, the
 * contract, and what the list screen shows. The behaviour against a database is
 * `tests/integration/crm-leads-name-filter.integration.test.ts`.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";
import { parse as parseYaml } from "yaml";

import { stripComments } from "../scripts/lib/source-text";
import {
  leadNameSearch,
  nameSearchText,
  validateExportLeadsQuery,
  validateListLeadsQuery,
  validateStageCountsQuery
} from "../src/modules/crm-leads/domain/crm-leads-validation";

const query = (name: string) => new URLSearchParams({ name });
const validators = [
  ["the list", validateListLeadsQuery],
  ["the stage counts", validateStageCountsQuery]
] as const;

describe.each(validators)("the name filter of %s", (_name, validate) => {
  test("is absent by default, trimmed and composed", () => {
    expect(validate(new URLSearchParams())).toMatchObject({
      valid: true,
      value: { name: null }
    });
    expect(validate(query("  Mari  "))).toMatchObject({
      valid: true,
      value: { name: "Mari" }
    });
    expect(validate(query("Rene\u0301e"))).toMatchObject({
      valid: true,
      value: { name: "Ren\u00e9e" }
    });
  });

  test("takes 3 to 120 characters, counted as people see them", () => {
    for (const name of ["abc", "x".repeat(120), "\u{1F600}".repeat(3)]) {
      expect(validate(query(name)).valid, name).toBe(true);
    }
  });

  test.each([
    ["an empty name", ""],
    ["blanks only", "     "],
    ["two characters", "Bo"],
    ["two characters and blanks", " Bo "],
    ["two characters outside the basic plane", "\u{1F600}\u{1F600}"],
    ["121 characters", "x".repeat(121)]
  ])("refuses %s, and does not repeat the value", (_case, name) => {
    const result = validate(query(name));

    expect(result).toEqual({
      valid: false,
      errors: [{ field: "name", message: "name must be 3-120 characters." }]
    });
  });

  test.each([
    ["a null character", "Mari\u0000gold", 5],
    ["a line break", " Mari\ngold", 6],
    ["a zero-width space", "\u{1F600}Mari\u200Bgold", 6],
    ["a direction override", "\u202Eab", 1]
  ])("names the rule and the place for %s", (_case, name, position) => {
    expect(validate(query(name))).toEqual({
      valid: false,
      errors: [
        {
          field: "name",
          message: `name must not contain a control or invisible character (position ${position}).`
        }
      ]
    });
  });

  test("keeps the joiners that Persian and Indic names need", () => {
    expect(validate(query("\u0645\u06cc\u200c\u0631\u0627"))).toMatchObject({
      valid: true
    });
  });
});

test("the export has no name filter: its file has no name either", () => {
  expect(validateExportLeadsQuery(query("Marigold"))).toEqual({
    valid: false,
    errors: [{ field: "name", message: "Unknown query parameter." }]
  });
});

test("leadNameSearch: what a screen may search for, or null", () => {
  expect(leadNameSearch(" Mari ")).toBe("Mari");
  for (const value of ["", "Bo", "x".repeat(121), "a\u0000bc"]) {
    expect(leadNameSearch(value)).toBeNull();
  }
});

test("nameSearchText: pasted text as a screen searches for it", () => {
  for (const [pasted, searched] of [
    ["Ann\tLee", "Ann Lee"],
    ["Mari\u200Bgold\uFEFF", "Marigold"],
    // The page cuts the text by UTF-16 units, which can split a character.
    ["Marigold\u{1F600}".slice(0, 9), "Marigold"]
  ] as const) {
    expect(leadNameSearch(nameSearchText(pasted))).toBe(searched);
  }
});

describe("the contract", () => {
  const spec = parseYaml(
    readFileSync("openapi/modules/crm-leads.openapi.yaml", "utf8")
  ) as any;
  const parameter = (path: string) =>
    spec.paths[path].get.parameters.find((p: any) => p.name === "name");

  test("the list and the counts declare it, the export does not", () => {
    for (const path of ["leads", "leads/stage-counts"]) {
      expect(parameter(`/api/v1/crm-leads/${path}`)).toMatchObject({
        in: "query",
        required: false,
        schema: { type: "string", minLength: 3, maxLength: 120 }
      });
    }
    expect(parameter("/api/v1/crm-leads/leads/export")).toBeUndefined();
  });
});

describe("the list screen", () => {
  const page = stripComments(
    readFileSync("src/pages/admin/crm-leads.astro", "utf8")
  );

  test("the search box goes to the query and never filters the loaded rows", () => {
    expect(page).toContain("leadNameSearch(nameSearchText(parsedQuery.q))");
    expect(page).toContain("filters: { ...query.filters, name: nameSearch }");
    expect(page).toContain('searchLabel={t("Search by name")}');
    expect(page).not.toMatch(/leads\.filter\(/);
    expect(page).not.toContain("the search covers only these");
  });

  test("a text that is not searched for says so and is not shown as applied", () => {
    expect(page).toContain('q: nameSearch ?? ""');
    expect(page).toContain("q={parsedQuery.q}");
    expect(page).toContain('id="crm-leads-name-too-short"');
  });
});
