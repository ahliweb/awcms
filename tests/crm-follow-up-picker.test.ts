import { describe, expect, test } from "bun:test";
import {
  keepCurrent,
  mergeOptions,
  pageQuery,
  pickerOptionsFrom
} from "../src/lib/ui/crm-follow-up-picker";

describe("pickerOptionsFrom (Issue #1486)", () => {
  test("a staff page becomes value=tenantUserId, label=displayName", () => {
    expect(
      pickerOptionsFrom("staff", [
        { tenantUserId: "u1", displayName: "Ayu" },
        { tenantUserId: "u2", displayName: "<b>Budi</b>" }
      ])
    ).toEqual([
      { value: "u1", label: "Ayu" },
      { value: "u2", label: "<b>Budi</b>" }
    ]);
  });

  test("a pipeline page becomes value=id, label=code - name", () => {
    expect(
      pickerOptionsFrom("pipeline", [
        { id: "p1", code: "sales", name: "Sales" }
      ])
    ).toEqual([{ value: "p1", label: "sales - Sales" }]);
  });

  test("a malformed item is dropped, never an undefined option", () => {
    expect(
      pickerOptionsFrom("staff", [null, 3, {}, { tenantUserId: "u1" }])
    ).toEqual([]);
    expect(pickerOptionsFrom("pipeline", [{ id: "p1", code: "x" }])).toEqual(
      []
    );
  });
});

describe("mergeOptions and keepCurrent", () => {
  test("a value listed twice appears once", () => {
    const a = [{ value: "u1", label: "Ayu" }];

    expect(mergeOptions(a, [{ value: "u1", label: "Ayu" }])).toEqual(a);
    expect(mergeOptions(a, [{ value: "u2", label: "Budi" }])).toHaveLength(2);
  });

  test("the saved value is kept when the list lacks it, and not duplicated when it has it", () => {
    const listed = [{ value: "u1", label: "Ayu" }];

    expect(keepCurrent(listed, "u9", "Saved person")[0]).toEqual({
      value: "u9",
      label: "Saved person"
    });
    expect(keepCurrent(listed, "u1", "Saved person")).toEqual(listed);
    expect(keepCurrent(listed, "", "Saved person")).toEqual(listed);
  });

  test("pageQuery encodes the cursor and is empty for the first page", () => {
    expect(pageQuery(null)).toBe("");
    expect(pageQuery("a b/=")).toBe("?cursor=a%20b%2F%3D");
  });
});
