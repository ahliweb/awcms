/**
 * ADR-0191 section 4: every grant-creating path calls the granter bound, or is a
 * named exception. The real tree must pass; synthetic trees prove the gate
 * fails when a new writer appears without the call.
 */
import { describe, expect, test } from "bun:test";

import {
  causesGrant,
  findGrantWriterProblems,
  loadSources,
  WRITER_CLASSIFICATION,
  type WriterClassification
} from "../scripts/granter-bounds-writers-check";

const CALLING_WRITER = `
  import { assertRolesWithinGranterBounds } from "./granter-bounds";
  export async function g(tx) {
    await assertRolesWithinGranterBounds(tx, {});
    await grantRolePolicy(tx, "t", {});
  }
`;

const NEW_WRITER = `
  export async function g(tx) {
    await tx\`INSERT INTO awcms_access_policies (a) VALUES (1)\`;
  }
`;

describe("access:granter-bounds:check", () => {
  test("the real tree is fully classified", () => {
    expect(findGrantWriterProblems(loadSources())).toEqual([]);
  });

  test("the scan finds every path ADR-0191 names, so it cannot pass by finding nothing", () => {
    const writers = [...loadSources()]
      .filter(([, source]) => causesGrant(source))
      .map(([file]) => file);

    for (const file of [
      "src/modules/identity-access/application/user-admin.ts",
      "src/modules/identity-access/application/role-admin.ts",
      "src/modules/identity-access/application/user-group-admin.ts",
      "src/modules/identity-access/application/invitation-admin.ts",
      "src/modules/identity-access/application/self-registration.ts",
      "src/modules/identity-access/application/delegated-access-store.ts",
      "src/modules/identity-access/application/access-policy-writer.ts",
      "src/modules/identity-access/application/membership-materialization.ts",
      "src/modules/tenant-admin/application/platform-bootstrap.ts"
    ]) {
      expect(writers).toContain(file);
    }
  });

  test("a new writer without the call fails the gate", () => {
    const problems = findGrantWriterProblems(
      new Map([["src/modules/x/application/new-writer.ts", NEW_WRITER]]),
      {}
    );

    expect(problems).toHaveLength(1);
    expect(problems[0]!.file).toBe("src/modules/x/application/new-writer.ts");
    expect(problems[0]!.message).toContain("assertRolesWithinGranterBounds");
  });

  test("a new writer that calls the bound passes", () => {
    expect(
      findGrantWriterProblems(
        new Map([["src/modules/x/application/ok.ts", CALLING_WRITER]]),
        {}
      )
    ).toEqual([]);
  });

  test("a mention in a comment is not a call", () => {
    const commentOnly = `
      // assertRolesWithinGranterBounds( is called elsewhere
      /* assertRolesWithinGranterBounds( */
      export const f = (tx) => grantRolePolicy(tx, "t", {});
    `;

    expect(
      findGrantWriterProblems(new Map([["src/a.ts", commentOnly]]), {})
    ).toHaveLength(1);
  });

  test("a membership writer and an invitation-policy writer are caught too", () => {
    for (const marker of [
      "INSERT INTO awcms_user_group_members",
      "INSERT INTO awcms_invitation_policies",
      "INSERT INTO awcms_delegated_access_grants",
      "INSERT INTO awcms_role_permissions"
    ]) {
      const source = `export const q = (tx) => tx\`${marker} (a) VALUES (1)\`;`;

      expect(
        findGrantWriterProblems(new Map([["src/a.ts", source]]), {})
      ).toHaveLength(1);
    }
  });

  test("a named exception passes, and a stale one fails", () => {
    const classification: Record<string, WriterClassification> = {
      "src/a.ts": { reason: "seeds the root" }
    };

    expect(
      findGrantWriterProblems(
        new Map([["src/a.ts", NEW_WRITER]]),
        classification
      )
    ).toEqual([]);

    const stale = findGrantWriterProblems(
      new Map([["src/a.ts", "export const x = 1;"]]),
      classification
    );

    expect(stale).toHaveLength(1);
    expect(stale[0]!.message).toContain("remove the entry");
  });

  test("a writer checked elsewhere fails when the other file does not call the bound", () => {
    const classification: Record<string, WriterClassification> = {
      "src/store.ts": { checkedIn: "src/route.ts", reason: "route checks" }
    };

    expect(
      findGrantWriterProblems(
        new Map([
          ["src/store.ts", NEW_WRITER],
          ["src/route.ts", "export const r = 1;"]
        ]),
        classification
      )
    ).toHaveLength(1);

    expect(
      findGrantWriterProblems(
        new Map([
          ["src/store.ts", NEW_WRITER],
          ["src/route.ts", CALLING_WRITER]
        ]),
        classification
      )
    ).toEqual([]);
  });

  test("every recorded exception carries a reason", () => {
    for (const entry of Object.values(WRITER_CLASSIFICATION)) {
      expect(entry.reason.length).toBeGreaterThan(20);
    }
  });
});
