import { describe, expect, test } from "bun:test";

import {
  SelfAssignmentError,
  assignRole
} from "../src/modules/identity-access/application/user-admin";

/** The audit writer binds the row array through `sql.json`; read the row back. */
function auditRow(bound: unknown): Record<string, unknown> {
  const rows = (typeof bound === "string" ? JSON.parse(bound) : bound) as Array<
    Record<string, unknown>
  >;
  return rows[0]!;
}

const TENANT = "00000000-0000-4000-8000-000000000001";
const ACTOR = "00000000-0000-4000-8000-0000000000a1";
const OTHER = "00000000-0000-4000-8000-0000000000a2";
const ROLE = "00000000-0000-4000-8000-0000000000b1";

describe("assignRole: a role is never assigned to the acting tenant user", () => {
  test("refuses the actor as target before any read, recording one audit row", async () => {
    const queries: string[] = [];
    const audits: Array<Record<string, unknown>> = [];
    const tx = ((
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<unknown[]> => {
      queries.push(strings.join("?"));
      if (strings.join("?").includes("INSERT INTO awcms_audit_events")) {
        audits.push(auditRow(values[0]));
      }
      return Promise.resolve([]);
    }) as unknown as Bun.TransactionSQL;

    await expect(assignRole(tx, TENANT, ACTOR, ACTOR, ROLE)).rejects.toThrow(
      SelfAssignmentError
    );
    expect(queries).toHaveLength(1);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "grant_self_assign_refused",
      severity: "warning",
      actor_tenant_user_id: ACTOR,
      resource_type: "tenant_user",
      resource_id: ACTOR,
      attributes: { rule: "self_assign", path: "assign_role", roleId: ROLE }
    });
  });

  test("ids are compared in normalized form", async () => {
    for (const target of [ACTOR.toUpperCase(), ACTOR.replaceAll("-", "")]) {
      const audits: Array<Record<string, unknown>> = [];
      const tx = ((
        strings: TemplateStringsArray,
        ...values: unknown[]
      ): Promise<unknown[]> => {
        if (strings.join("?").includes("INSERT INTO awcms_audit_events")) {
          audits.push(auditRow(values[0]));
        }
        return Promise.resolve([]);
      }) as unknown as Bun.TransactionSQL;

      await expect(assignRole(tx, TENANT, ACTOR, target, ROLE)).rejects.toThrow(
        SelfAssignmentError
      );
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ resource_id: ACTOR });
    }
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
