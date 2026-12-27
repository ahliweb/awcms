/**
 * Pure-unit tests for the tenant-user admin write validators (Issue #171). No
 * database — the DB-backed behaviour (audit, 23505 → 409, existence checks)
 * belongs to a real-PostgreSQL suite; here we pin the input contract the routes
 * rely on before they ever open a transaction.
 */
import { describe, expect, test } from "bun:test";

import {
  setTenantUserStatus,
  validateAssignmentInput,
  validateSetStatusInput
} from "../src/modules/identity-access/application/user-admin";

const UUID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_UUID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

describe("validateSetStatusInput", () => {
  test("accepts active / inactive", () => {
    expect(validateSetStatusInput({ status: "active" })).toEqual({
      valid: true,
      value: { status: "active" }
    });
    expect(validateSetStatusInput({ status: "inactive" }).valid).toBe(true);
  });

  test("rejects an unknown or missing status", () => {
    for (const body of [{}, { status: "deleted" }, { status: 1 }, null]) {
      const result = validateSetStatusInput(body);
      expect(result.valid).toBe(false);
      if (!result.valid) expect(result.errors[0]!.field).toBe("status");
    }
  });
});

describe("validateAssignmentInput", () => {
  const GROUP_UUID = "22222222-2222-4222-8222-222222222222";

  test("accepts a person subject", () => {
    expect(
      validateAssignmentInput({ tenantUserId: UUID, roleId: UUID })
    ).toEqual({
      valid: true,
      value: { subject: "tenant_user", tenantUserId: UUID, roleId: UUID }
    });
  });

  test("accepts a group subject (ADR-0081)", () => {
    expect(
      validateAssignmentInput({ userGroupId: GROUP_UUID, roleId: UUID })
    ).toEqual({
      valid: true,
      value: {
        subject: "user_group",
        userGroupId: GROUP_UUID,
        roleId: UUID
      }
    });
  });

  test("refuses BOTH subjects, and refuses neither", () => {
    // The XOR the database enforces on `awcms_access_policies`, restated at the
    // edge where a client can actually get it wrong. Accepting both and picking
    // one would grant a role to a subject the caller did not name.
    const both = validateAssignmentInput({
      tenantUserId: UUID,
      userGroupId: GROUP_UUID,
      roleId: UUID
    });
    expect(both.valid).toBe(false);

    const neither = validateAssignmentInput({ roleId: UUID });
    expect(neither.valid).toBe(false);
  });

  test("rejects a non-UUID tenantUserId or roleId", () => {
    const missingRole = validateAssignmentInput({ tenantUserId: UUID });
    expect(missingRole.valid).toBe(false);

    const badUser = validateAssignmentInput({
      tenantUserId: "not-a-uuid",
      roleId: UUID
    });
    expect(badUser.valid).toBe(false);
    if (!badUser.valid) {
      expect(badUser.errors.map((e) => e.field)).toContain("tenantUserId");
    }

    const badGroup = validateAssignmentInput({
      userGroupId: "not-a-uuid",
      roleId: UUID
    });
    expect(badGroup.valid).toBe(false);
    if (!badGroup.valid) {
      expect(badGroup.errors.map((e) => e.field)).toContain("userGroupId");
    }
  });
});

describe("setTenantUserStatus self-deactivation guard", () => {
  // A `tx` that throws if touched — proves the self-block short-circuits BEFORE
  // any database access (no oracle, no write).
  const explodingTx = new Proxy(
    () => {
      throw new Error("tx must not be called on the self-block path");
    },
    {
      get() {
        throw new Error("tx must not be accessed on the self-block path");
      }
    }
  ) as unknown as Bun.SQL;

  test("refuses to deactivate the actor's own account without hitting the DB", async () => {
    const result = await setTenantUserStatus(
      explodingTx,
      UUID,
      OTHER_UUID, // actor
      OTHER_UUID, // target === actor
      "inactive"
    );
    expect(result).toEqual({ outcome: "self_blocked" });
  });

  test("ids are compared in normalized form", async () => {
    const actor = "abcdef01-2345-4678-9abc-def012345678";

    for (const target of [actor.toUpperCase(), actor.replaceAll("-", "")]) {
      expect(
        await setTenantUserStatus(explodingTx, UUID, actor, target, "inactive")
      ).toEqual({ outcome: "self_blocked" });
    }
  });
});
