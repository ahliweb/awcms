/**
 * Source-level pins of the conditional step-up on `POST /leads/{id}/anonymize`
 * (Issue #1761, ADR-0058, ADR-0141 section 4). The behaviour is measured through
 * the real handler in `tests/integration/crm-leads-anonymize-step-up.integration.test.ts`;
 * these pins hold the SHAPE that behaviour depends on, so a refactor that keeps
 * the call but moves it, or makes it unconditional, goes red without a database.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { stripComments } from "../scripts/lib/source-text";

const read = (path: string) => stripComments(readFileSync(path, "utf8"));
const route = read("src/pages/api/v1/crm-leads/leads/[id]/anonymize.ts");
const support = read("src/modules/crm-leads/application/route-support.ts");
const helper = support.slice(
  support.indexOf("export async function requireConditionalStepUp")
);

describe("anonymize: conditional step-up", () => {
  test("the route asks for it, before the scope refusal and before the idempotent runner", () => {
    const step = route.indexOf("requireConditionalStepUp(context)");
    const scope = route.indexOf("refuseUnlessLeadVisible(");
    const runner = route.indexOf("runIdempotent(");

    expect(step).toBeGreaterThan(-1);
    // Before the lead id is looked up: the answer must not depend on the id.
    expect(step).toBeLessThan(scope);
    // Before the runner: a replay never returns a stored success to a stale session.
    expect(step).toBeLessThan(runner);
  });

  test("the machine-credential refusal comes before the step-up (a credential is never asked for a code)", () => {
    const refusal = route.indexOf("mutationRefusal(context.auth)");
    const step = route.indexOf("requireConditionalStepUp(context)");

    expect(refusal).toBeGreaterThan(-1);
    expect(refusal).toBeLessThan(step);
  });

  test("the route never calls requireStepUp itself (unconditional step-up locks out everyone without a factor)", () => {
    expect(route).not.toContain("requireStepUp(");
    expect(route).not.toContain("mfa-session-assurance");
  });

  test("the helper is conditional: it returns before requireStepUp when the person has no factor", () => {
    const body = helper.slice(0, helper.indexOf("\n}\n"));
    const gate = body.indexOf("if (!mfa.enabled) return null;");

    expect(body).toContain("getMfaStatus(");
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(body.indexOf("requireStepUp("));
  });
});
