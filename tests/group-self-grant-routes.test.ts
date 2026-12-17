import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

/**
 * Contract: both routes map `SelfAssignmentError` to 409 `SELF_ASSIGN_DENIED`.
 * The handlers run behind the tenant wrapper, so this reads the route source
 * rather than booting the stack; the behavior itself is covered by the unit
 * and integration tests.
 */
function branch(source: string): string | undefined {
  return source.match(
    /instanceof SelfAssignmentError\)\s*\{\s*return fail\(\s*409,\s*"SELF_ASSIGN_DENIED"/
  )?.[0];
}

describe("SELF_ASSIGN_DENIED route mapping", () => {
  test("POST /user-groups/members maps SelfAssignmentError to 409", () => {
    const source = readFileSync(
      "src/pages/api/v1/user-groups/members.ts",
      "utf8"
    );
    expect(source).toContain("SelfAssignmentError");
    expect(branch(source)).toBeDefined();
  });

  test("POST /access/assignments maps SelfAssignmentError to 409 on the shared catch", () => {
    const source = readFileSync(
      "src/pages/api/v1/access/assignments.ts",
      "utf8"
    );
    expect(branch(source)).toBeDefined();
    // The catch wraps both the group and the person branch.
    expect(source.indexOf("assignRoleToGroup(")).toBeLessThan(
      source.indexOf("instanceof SelfAssignmentError")
    );
  });
});
