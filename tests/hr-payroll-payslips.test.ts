/**
 * Payslips without a database (Issue #961): the note input, the receipt, the
 * ownership basis of the employee routes and what the routes do before they
 * answer. The behaviour against PostgreSQL is in
 * `integration/hr-payroll-payslips.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { REPO_ROOT } from "../scripts/lib/repo-files";
import {
  PAYSLIP_NOTE_RECEIPT_KEYS,
  projectStoredPayslipNoteBody,
  toPayslipNoteReceipt
} from "../src/modules/hr-payroll/application/hr-payroll-payslip-receipt";
import {
  ownPayslipGrant,
  readMine
} from "../src/modules/hr-payroll/application/hr-payroll-payslip-route-support";
import { validatePayslipNote } from "../src/modules/hr-payroll/domain/hr-payroll-validation";
import { hrPayrollModule } from "../src/modules/hr-payroll/module";

const route = (file: string) =>
  readFileSync(
    `${REPO_ROOT}/src/pages/api/v1/hr-payroll/${file}`,
    "utf8"
  ).replace(/\s+/g, " ");

describe("a correction note", () => {
  test("is one line of 3 to 500 characters, kept as written", () => {
    for (const note of ["abc", "  Paid in March.  ", "é".repeat(500)]) {
      expect(validatePayslipNote({ note })).toEqual({
        valid: true,
        value: { note }
      });
    }
  });

  test.each([
    ["nothing", {}],
    ["too short", { note: "ab" }],
    ["blank", { note: "     " }],
    ["too long", { note: "a".repeat(501) }],
    ["two lines", { note: "first\nsecond" }],
    ["a control character", { note: "abc\u0000" }],
    ["not a string", { note: 12345 }],
    ["another key", { note: "abc def", amount: "1" }],
    ["not an object", "abc def"]
  ])("is refused when it is %s", (_name, body) => {
    expect(validatePayslipNote(body).valid).toBe(false);
  });
});

describe("the note receipt", () => {
  const full = {
    id: "n1",
    payslipId: "p1",
    createdAt: "2099-01-01T00:00:00.000Z",
    note: "Invented text",
    net: "98765.4321"
  };

  test("carries ids and a time, never the text, also from a stored body", () => {
    const receipt = toPayslipNoteReceipt(full);

    expect(Object.keys(receipt).sort()).toEqual(
      ["masked", ...PAYSLIP_NOTE_RECEIPT_KEYS].sort()
    );
    expect(
      projectStoredPayslipNoteBody({
        success: true,
        data: full,
        meta: { net: "98765.4321" }
      })
    ).toEqual({ success: true, data: receipt, meta: {} });

    for (const broken of [null, "text", {}, { data: 5 }]) {
      expect(projectStoredPayslipNoteBody(broken)).toEqual({
        success: true,
        data: { masked: true },
        meta: {}
      });
    }
  });
});

describe("the ownership basis of an employee's own payslips", () => {
  function fakeTx(rows: unknown[]) {
    const seen: { text: string; values: unknown[] }[] = [];
    const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      seen.push({ text: strings.join("?"), values });

      return Promise.resolve(rows);
    }) as unknown as Bun.TransactionSQL;

    return { tx, seen };
  }

  test("is a live employment linked to the caller, and nothing about the payslip asked for", async () => {
    const linked = fakeTx([{}]);

    expect(
      (
        await ownPayslipGrant({
          tx: linked.tx,
          tenantId: "t1",
          tenantUserId: "u1"
        })
      ).granted
    ).toBe(true);
    expect(linked.seen).toHaveLength(1);
    expect(linked.seen[0]!.values).toEqual(["t1", "u1"]);
    expect(linked.seen[0]!.text).toContain("deleted_at IS NULL");

    const unlinked = fakeTx([]);

    expect(
      (
        await ownPayslipGrant({
          tx: unlinked.tx,
          tenantId: "t1",
          tenantUserId: "u1"
        })
      ).granted
    ).toBe(false);
  });

  test("is used by the two reads of an employee only, never by a write", () => {
    for (const file of ["payslips/index.ts", "payslips/[id].ts"]) {
      expect(route(file), file).toContain("ownPayslipGrant(context)");
    }

    for (const file of [
      "payslips/[id]/acknowledge.ts",
      "payslips/export.ts",
      "payslips/[id]/notes.ts"
    ]) {
      expect(route(file), file).not.toContain("ownershipGrant");
    }
  });
});

describe("the list of one's own payslips", () => {
  const at = (query: string) =>
    readMine(new URL(`http://localhost/payslips${query}`));

  test("is asked for with mine=true and nothing else", () => {
    expect(at("")).toBe(false);
    expect(at("?mine=true")).toBe(true);

    for (const query of [
      "?mine=false",
      "?mine=1",
      "?mine=",
      "?mine=true&runId=6f1d7c1e-0b57-4c8e-9a53-0d6a3c1f7b21"
    ]) {
      expect((at(query) as Response).status, query).toBe(400);
    }
  });
});

describe("what a route does before it answers", () => {
  test.each([
    ["payslips/index.ts", "hr_payroll.payslips.read"],
    ["payslips/[id].ts", "hr_payroll.payslips.read"],
    ["payslips/export.ts", "hr_payroll.payslips.export"]
  ])("%s records the read as %s", (file, permission) => {
    const source = route(file);
    const recorded = source.indexOf("await recordSensitiveRead(tx, {");

    expect(recorded).toBeGreaterThan(0);
    expect(recorded).toBeLessThan(source.lastIndexOf("return ok("));
    expect(source).toContain(`permission: "${permission}",`);
  });

  const STEP_UP =
    "const stepUp = await requireStepUp(tx, tenantId, tokenHash, now); if (!stepUp.ok) return stepUp.denied;";

  test("the export asks for a recent step-up first, whoever calls: its permission needs an enrolled factor", () => {
    const source = route("payslips/export.ts");
    const at = source.indexOf(STEP_UP);

    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(source.indexOf("await exportRunPayslips("));
    expect(source).not.toContain("mfa.enabled");
    expect(
      hrPayrollModule.permissions?.find(
        (permission) =>
          permission.activityCode === "payslips" &&
          permission.action === "export"
      )?.requiresMfaEnrolment
    ).toBe(true);
  });

  test("a note asks a person with a factor for a recent step-up first", () => {
    const source = route("payslips/[id]/notes.ts");
    const at = source.indexOf(`if (mfa.enabled) { ${STEP_UP} }`);

    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(source.indexOf("return runIdempotent("));
  });
});
