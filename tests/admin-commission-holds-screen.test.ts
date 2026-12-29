/**
 * The approver screen for waiting commission steps (Issue #2494, ADR-0203).
 * Source assertions: what a review would otherwise have to catch by eye. The
 * routes remain the authority and have their own integration tests.
 */
import { describe, expect, test } from "bun:test";

import { listModules } from "../src/modules";
import {
  INTAKE_LIVE_WARNING_ROWS,
  INTAKE_MAX_LIVE_PER_TENANT
} from "../src/modules/hr-commission/domain/hr-commission-intake";

const PAGE = "src/pages/admin/hr/commission-holds.astro";

const read = () => Bun.file(PAGE).text();

describe("the gates are those of the API", () => {
  test("the menu entry asks for the permission of the list", () => {
    const entry = listModules()
      .flatMap((module) => module.navigation ?? [])
      .find((candidate) => candidate.path === "/admin/hr/commission-holds");

    expect(entry?.requiredPermission).toBe("hr_commission.accruals.read");
  });

  test("the list and the form are limited to the offices of each permission", async () => {
    const page = await read();

    expect(page).toContain(
      "await coveredOfficeIds(caller, HR_COMMISSION_GUARDS.accruals.read)"
    );
    expect(page).toContain("await coveredOfficeIds(caller, APPROVE)");
    expect(page).toContain(
      'hold.state === "waiting" && person?.decidable === true'
    );
    expect(page).toContain("{mayDecide && !person.own && (");
  });

  test("the approve and intake gates name the permissions of the routes", async () => {
    const page = await read();

    expect(page).toMatch(
      /const APPROVE = \{\s*moduleKey: "hr_commission",\s*activityCode: "accruals",\s*action: "approve"/
    );
    expect(page).toMatch(
      /const INTAKE_READ = \{\s*moduleKey: "hr_commission",\s*activityCode: "intake",\s*action: "read"/
    );
  });

  test("the queue is read only with the intake permission", async () => {
    expect(await read()).toMatch(
      /if \(await can\(INTAKE_READ\)\) \{[\s\S]*summarizeIntake\(/
    );
  });

  test("the read of the list is recorded", async () => {
    expect(await read()).toContain('permission: "hr_commission.accruals.read"');
  });
});

describe("the screen", () => {
  test("shows no amount and never builds markup from a value", async () => {
    const page = await read();

    expect(page).not.toMatch(/formatCurrency|\.amount\b/);
    expect(page).not.toMatch(/innerHTML|set:html/);
  });

  test("posts the decision, so no reason lands in a URL", async () => {
    expect(await read()).toMatch(/<form\s+method="post"/);
  });
});

test("the queue warning starts below the cap", () => {
  expect(INTAKE_LIVE_WARNING_ROWS).toBe(8_000);
  expect(INTAKE_LIVE_WARNING_ROWS).toBeLessThan(INTAKE_MAX_LIVE_PER_TENANT);
});
