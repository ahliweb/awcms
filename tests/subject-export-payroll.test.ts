import { describe, expect, test } from "bun:test";

import {
  isPayrollBoundaryTable,
  type ExportedTable,
  storedRowIds,
  stripExportRows
} from "../src/modules/data-lifecycle/domain/subject-export-payroll";

describe("payroll-boundary classification of an export table (Issue #1018, L1)", () => {
  test("by NAME", () => {
    expect(
      isPayrollBoundaryTable({ tableName: "awcms_hr_commission_accruals" })
    ).toBe(true);
    expect(isPayrollBoundaryTable({ tableName: "awcms_hr_payslips" })).toBe(
      true
    );
  });

  test("by OWNER MODULE, for a table whose name the patterns do not know", () => {
    // A commission RULE names no person's pay, so no name pattern catches it,
    // yet it belongs to a payroll module.
    expect(
      isPayrollBoundaryTable({
        tableName: "awcms_hr_commission_rules",
        ownerModuleKey: "hr_commission"
      })
    ).toBe(true);
    // A table renamed to dodge the name patterns still has its owner.
    expect(
      isPayrollBoundaryTable({
        tableName: "awcms_hr_ledger_lines",
        ownerModuleKey: "hr_payroll"
      })
    ).toBe(true);
  });

  test("an ordinary table is not", () => {
    expect(
      isPayrollBoundaryTable({
        tableName: "awcms_hr_employments",
        ownerModuleKey: "hr_workforce"
      })
    ).toBe(false);
    expect(isPayrollBoundaryTable({})).toBe(false);
  });
});

describe("what the idempotency store may keep of an export (audit M2, Issue #2417)", () => {
  const tables = [
    {
      key: "hr_commission.accruals",
      tableName: "awcms_hr_commission_accruals",
      ownerModuleKey: "hr_commission",
      rows: [
        { id: "11111111-1111-4111-8111-111111111111", amount: "19.425" },
        { id: "22222222-2222-4222-8222-222222222222", amount: "2.5" }
      ]
    },
    {
      key: "hr_workforce.employments",
      tableName: "awcms_hr_employments",
      ownerModuleKey: "hr_workforce",
      rows: [{ id: "33333333-3333-4333-8333-333333333333", employee_no: "E-1" }]
    }
  ];

  test("every table keeps ids and a marker, never a row", () => {
    const stored = stripExportRows<ExportedTable>(tables);

    expect(JSON.stringify(stored)).not.toContain("19.425");
    expect(stored[0]!.rows).toEqual([]);
    expect(stored[0]!.rowsStripped).toBe(true);
    expect(storedRowIds(stored[0]!)).toEqual([
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222"
    ]);
    expect(JSON.stringify(stored)).not.toContain("E-1");
    expect(stored[1]!.rows).toEqual([]);
    expect(storedRowIds(stored[1]!)).toEqual([
      "33333333-3333-4333-8333-333333333333"
    ]);
  });

  test("the input is not mutated", () => {
    stripExportRows(tables);
    expect(tables[0]!.rows).toHaveLength(2);
  });

  test("a table with a row that has no id is marked as having no row ids", () => {
    const [stored] = stripExportRows<ExportedTable>([
      {
        key: "logging.sensitive_read_windows",
        tableName: "awcms_sensitive_read_windows",
        rows: [{ kind: "sensitive_read.example" }]
      }
    ]);

    expect(JSON.stringify(stored)).not.toContain("sensitive_read.example");
    expect(storedRowIds(stored!)).toBeNull();
  });

  test("an id that is not a UUID is not stored", () => {
    const [stored] = stripExportRows<ExportedTable>([
      { key: "x.y", rows: [{ id: "person@example.com" }] }
    ]);

    expect(JSON.stringify(stored)).not.toContain("person@example.com");
    expect(storedRowIds(stored!)).toBeNull();
  });

  test("a record stored before #2417 is only read for its ids", () => {
    const a = "44444444-4444-4444-8444-444444444444";
    const b = "55555555-5555-4555-8555-555555555555";

    expect(storedRowIds({ payrollRowIds: [a] })).toEqual([a]);
    expect(storedRowIds({ rows: [{ id: b, name: "x" }] })).toEqual([b]);
    expect(storedRowIds({ rows: [{ name: "x" }] })).toBeNull();
    expect(storedRowIds({ rows: [{ id: "x" }] })).toBeNull();
  });
});
