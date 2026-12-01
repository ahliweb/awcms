import { describe, expect, test } from "bun:test";

import { TENANT_SCOPED_FOREIGN_KEY_LEDGER } from "../scripts/lib/tenant-scoped-fk-ledger";

describe("tenant-scoped foreign key ledger shape", () => {
  test("keys are unique and sorted", () => {
    const keys = TENANT_SCOPED_FOREIGN_KEY_LEDGER.map((e) => e.key);

    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual([...keys].sort());
  });

  test("deliberate cross-tenant entries carry a written reason", () => {
    for (const e of TENANT_SCOPED_FOREIGN_KEY_LEDGER) {
      if (e.classification === "cross-tenant-by-design") {
        expect((e.note ?? "").length).toBeGreaterThan(20);
      }
    }
  });
});
