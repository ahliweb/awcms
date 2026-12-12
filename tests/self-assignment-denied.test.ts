import { describe, expect, test } from "bun:test";

import {
  SelfAssignmentError,
  assignRole
} from "../src/modules/identity-access/application/user-admin";

const TENANT = "00000000-0000-4000-8000-000000000001";
const ACTOR = "00000000-0000-4000-8000-0000000000a1";
const OTHER = "00000000-0000-4000-8000-0000000000a2";
const ROLE = "00000000-0000-4000-8000-0000000000b1";

describe("assignRole: a role is never assigned to the acting tenant user", () => {
  test("refuses the actor as target before any query runs", async () => {
    let queries = 0;
    const tx = ((): Promise<unknown[]> => {
      queries += 1;
      return Promise.resolve([]);
    }) as unknown as Bun.TransactionSQL;

    await expect(assignRole(tx, TENANT, ACTOR, ACTOR, ROLE)).rejects.toThrow(
      SelfAssignmentError
    );
    expect(queries).toBe(0);
  });

  test("another target is not refused for this reason", async () => {
    let queries = 0;
    const tx = ((): Promise<unknown[]> => {
      queries += 1;
      // user_exists / role_exists / role_is_system: report a missing target.
      return Promise.resolve([
        { user_exists: false, role_exists: false, role_is_system: false }
      ]);
    }) as unknown as Bun.TransactionSQL;

    await expect(assignRole(tx, TENANT, ACTOR, OTHER, ROLE)).rejects.toThrow(
      "does not reference a live record"
    );
    expect(queries).toBe(1);
  });
});
