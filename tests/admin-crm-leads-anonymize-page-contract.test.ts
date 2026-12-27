/**
 * `/admin/crm-leads/[id]/anonymize` gates against the endpoint it drives
 * (Issue #1671, ADR-0153 section 7, ADR-0094).
 *
 * Pure: no database. The loader's behaviour (tenant isolation, a count and
 * never a value) is measured in
 * `tests/integration/crm-leads-write-screens.integration.test.ts`.
 *
 * - the entry guard is `crm_leads.leads.anonymize`, the permission the anonymise
 *   endpoint enforces, and the edit page links to this screen;
 * - the request carries an `Idempotency-Key` and is preceded by BOTH an
 *   acknowledgement box and a confirm dialog (it is irreversible);
 * - the page never renders or selects a contact value, a masked form, a hash or
 *   a customer reference, writes the result as text, and does not repeat the
 *   display name after the erasure;
 * - the endpoint behind it was not changed (no `expectedVersion`, no body).
 */
import { existsSync, readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { stripComments } from "../scripts/lib/source-text";
import { CRM_LEADS_GUARDS } from "../src/modules/crm-leads/domain/crm-leads-constants";

const PAGE = "src/pages/admin/crm-leads/[id]/anonymize.astro";
const read = (path: string) => stripComments(readFileSync(path, "utf8"));
const page = read(PAGE);
const script = page.slice(page.indexOf("<script>"));
const loader = read(
  "src/modules/crm-leads/application/screen-write-loaders.ts"
);

describe("the erasure screen", () => {
  test("its entry guard is the endpoint's own permission", () => {
    const match =
      /const ANONYMIZE_GUARD = \{\s*moduleKey: "([a-z_]+)",\s*activityCode: "([a-z_]+)",\s*action: "([a-z_]+)"\s*\} as const;/.exec(
        page
      );

    expect(match).not.toBeNull();
    expect({
      moduleKey: match![1],
      activityCode: match![2],
      action: match![3]
    }).toEqual(CRM_LEADS_GUARDS.anonymizeLeads);
    expect(page).toContain("authorize: ANONYMIZE_GUARD");
    expect(
      read("src/pages/api/v1/crm-leads/leads/[id]/anonymize.ts")
    ).toContain("CRM_LEADS_GUARDS.anonymizeLeads");
  });

  test("the page is real and the edit page links to it", () => {
    expect(existsSync(PAGE)).toBe(true);
    expect(read("src/pages/admin/crm-leads/[id]/edit.astro")).toContain(
      "/anonymize"
    );
  });

  test("it reads through the module's loader, never SQL in the page", () => {
    expect(page).toContain("loadLeadAnonymize(");
    expect(page).not.toMatch(/\bSELECT\b/);
  });

  test("an irreversible act needs an acknowledgement AND a confirm dialog, and is idempotent", () => {
    expect(page).toContain('id="crm-lead-anonymize-ack"');
    expect(page).toMatch(/js-lead-anonymize[\s\S]{0,80}disabled/);
    expect(script).toContain("confirmAction(");
    expect(script).toContain('"Idempotency-Key"');
    expect(script).toContain("/anonymize`");
    expect(script).toContain("createIdempotencyKeySource");
    expect(script).not.toContain("localStorage");
    expect(script).not.toContain("sessionStorage");
    expect(script).not.toContain("innerHTML");
  });

  test("a step-up is asked for IN the page, only when the endpoint asks, and the retry keeps the idempotency key (Issue #1761)", () => {
    expect(page).toContain('id="crm-lead-anonymize-stepup"');
    expect(page).toContain('id="crm-lead-anonymize-stepup-code"');
    expect(script).toContain('"/api/v1/auth/mfa/step-up"');
    expect(script).toContain('"STEP_UP_REQUIRED"');
    // An empty field asks for the code; it is not reported as a cancellation.
    expect(script).toContain("messages.stepUpEmpty");
    expect(script).not.toContain("stepUpCancelled");
    // A recovery code is accepted by the step-up endpoint and offered to it.
    expect(script).toContain("recoveryCode: code");
    expect(script).not.toContain("window.prompt");
    expect(script).not.toContain("prompt(");
    // The one key source serves both attempts.
    expect(script.match(/createIdempotencyKeySource\(\)/g)).toHaveLength(1);
    expect(script.match(/keyFor\(/g)).toHaveLength(1);
  });

  test("both erasing screens say that a legal hold stops the erasure", () => {
    const detail = readFileSync("src/pages/admin/crm-leads/[id].astro", "utf8");
    const sentence = /LEGAL_HOLD_ACTIVE: t\(\s*"A legal hold is in force/;

    expect(page).toMatch(sentence);
    expect(detail).toMatch(sentence);
  });

  test("no contact value, masked form, hash or customer reference reaches the page", () => {
    for (const forbidden of [
      "masked",
      "valueHash",
      "value_hash",
      "valueEncrypted",
      "externalCustomerRef",
      "evidenceRef"
    ]) {
      expect(page).not.toContain(forbidden);
    }

    // The loader hands the page a COUNT of live contact points, not the points.
    const fn = loader.slice(
      loader.indexOf("export async function loadLeadAnonymize")
    );

    expect(fn.slice(0, fn.indexOf("\n}\n"))).toContain("liveContactPoints");
    expect(fn.slice(0, fn.indexOf("\n}\n"))).not.toContain("contactPoints:");
  });

  test("the result is written as text and never repeats the name", () => {
    expect(script).toContain("textContent");
    const showResult = script.slice(script.indexOf("function showResult"));

    expect(showResult.slice(0, showResult.indexOf("onAction("))).not.toContain(
      "displayName"
    );
  });
});
