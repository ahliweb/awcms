/**
 * `hr_workforce.employments.assign` requires an ENROLLED second factor
 * (ADR-0141 section 9, owner decision 2027-01-02, Issue #961): the account link
 * is the payslip key. Database-free; the HTTP path is proven in
 * tests/integration/hr-workforce-api.integration.test.ts.
 *
 * Mutations that must turn this file red: drop `requiresMfaEnrolment` from the
 * `employments.assign` descriptor, or flag another hr_workforce permission.
 */
import { describe, expect, test } from "bun:test";

import { hrWorkforceModule } from "../src/modules/hr-workforce/module";
import { checkMfaEnrolmentRequirement } from "../src/modules/identity-access/application/mfa-enrolment-gate";
import { collectMfaRequiredPermissionKeys } from "../src/modules/identity-access/domain/mfa-required-permissions";

const KEY = "hr_workforce.employments.assign";

/** Answers every read with no rows: the acting person has no active factor. */
const noFactorTx = (() => Promise.resolve([])) as unknown as Bun.SQL;

describe("employments.assign requires an enrolled factor", () => {
  test("it is the only hr_workforce permission that does", () => {
    expect([...collectMfaRequiredPermissionKeys([hrWorkforceModule])]).toEqual([
      KEY
    ]);
  });

  test("an unenrolled holder is refused at the chokepoint gate", async () => {
    const refusal = await checkMfaEnrolmentRequirement(
      noFactorTx,
      "00000000-0000-4000-8000-000000000001",
      { identityId: "00000000-0000-4000-8000-000000000002" },
      KEY,
      { viaMachineCredential: false }
    );

    expect(refusal?.outcome).toBe("refused");
  });

  test("a machine credential is refused without reading any factor", async () => {
    const refusal = await checkMfaEnrolmentRequirement(
      noFactorTx,
      "00000000-0000-4000-8000-000000000001",
      { identityId: "00000000-0000-4000-8000-000000000002" },
      KEY,
      { viaMachineCredential: true }
    );

    expect(refusal?.reason).toBe("machine_credential");
  });
});
