/**
 * The screen and the marks of the restrictions of processing (Issue #2403,
 * ADR-0203). Source assertions: what a review would otherwise have to catch by
 * eye. The routes remain the authority and have their own integration tests.
 */
import { describe, expect, test } from "bun:test";

const PAGE = "src/pages/admin/subject-requests.astro";
const SECTION = "src/components/admin/ProcessingRestrictions.astro";
const MARKS =
  "src/modules/data-lifecycle/application/processing-restriction-marks.ts";
const LISTS = [
  "src/pages/admin/users.astro",
  "src/pages/admin/hr/workforce.astro"
];
const READ = "data_lifecycle.processing_restriction.read";

const read = (path: string) => Bun.file(path).text();

describe("notes and reasons stay with the readers", () => {
  test("the page lists only behind the read permission, and records the read", async () => {
    const page = await read(PAGE);

    expect(page).toMatch(
      /const restrictions = \(await can\(\{\s*moduleKey: "data_lifecycle",\s*activityCode: "processing_restriction",\s*action: "read"\s*\}\)\)\s*\? await listRestrictions\(/
    );
    expect(page).toContain(`permission: "${READ}"`);
  });

  test("names are read only with the profile read permission", async () => {
    expect(await read(PAGE)).toMatch(
      /const canReadNames = await can\(\{\s*moduleKey: "profile_identity",\s*activityCode: "profile_management",\s*action: "read"\s*\}\);\s*const names = canReadNames\s*\? await namesOfProfiles\(/
    );
  });

  test("the list route records the read too", async () => {
    const route = await read(
      "src/pages/api/v1/data-lifecycle/processing-restrictions/index.ts"
    );

    expect(route).toContain(`permission: "${READ}"`);
  });

  test("the marks read no free text", async () => {
    const marks = await read(MARKS);

    expect(marks).not.toMatch(/request_note|decision_reason|lift_reason/);
    for (const path of LISTS) {
      expect(await read(path)).not.toContain("listRestrictions");
    }
  });
});

describe("the screen", () => {
  test("never builds markup from a value", async () => {
    expect(await read(SECTION)).not.toMatch(/innerHTML|set:html/);
  });

  test("shows both lists of the coverage", async () => {
    const section = await read(SECTION);

    expect(section).toContain('t("Stops by itself")');
    expect(section).toContain('t("Stop this by hand")');
  });

  test("renders each step behind its own permission", async () => {
    const section = await read(SECTION);

    expect(section).toContain("{canRecord && (");
    expect(section).toContain('canDecide && row.status === "requested"');
    expect(section).toContain('canLift && row.status === "applied"');
  });

  test("the lists of people show the mark", async () => {
    for (const path of LISTS) {
      expect(await read(path)).toContain('t("Processing restricted")');
    }
  });
});
