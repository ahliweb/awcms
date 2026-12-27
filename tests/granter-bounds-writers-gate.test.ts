/**
 * ADR-0191 section 4: every grant-creating path calls the granter bound, or is a
 * named exception. The real tree must pass; synthetic trees prove the gate
 * fails when a new writer appears without the call.
 */
import { describe, expect, test } from "bun:test";

import { stripComments } from "../scripts/lib/source-text";
import {
  causesGrant,
  findGrantWriterProblems,
  GRANTER_BOUNDS_FILE,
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

/** Reading the whole tree outlasts the 5 s default on a loaded host. */
const TREE_SCAN_TIMEOUT_MS = 60_000;

describe("access:granter-bounds:check", () => {
  test(
    "the real tree is fully classified",
    () => {
      expect(findGrantWriterProblems(loadSources())).toEqual([]);
    },
    TREE_SCAN_TIMEOUT_MS
  );

  test(
    "the scan finds every path ADR-0191 names, so it cannot pass by finding nothing",
    () => {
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
        "src/modules/identity-access/application/invitation-acceptance.ts",
        "src/modules/identity-access/application/delegated-access-redemption.ts",
        "src/modules/identity-access/application/business-scope-assignment-service.ts",
        "src/modules/tenant-admin/application/platform-bootstrap.ts"
      ]) {
        expect(writers).toContain(file);
      }
    },
    TREE_SCAN_TIMEOUT_MS
  );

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

  test("each grant table is caught, as INSERT and as UPDATE", () => {
    for (const table of [
      "awcms_access_policies",
      "awcms_user_group_members",
      "awcms_invitation_policies",
      "awcms_delegated_access_grants",
      "awcms_role_permissions",
      "awcms_business_scope_assignments"
    ]) {
      for (const verb of ["INSERT INTO", "UPDATE"]) {
        const source = `export const q = (tx) => tx\`${verb} ${table} (a) VALUES (1)\`;`;

        expect(
          findGrantWriterProblems(new Map([["src/a.ts", source]]), {}).filter(
            (problem) => problem.message.includes("causes a grant")
          )
        ).toHaveLength(1);
      }
    }
  });

  test("the writer pattern is case-insensitive and tolerates whitespace, a schema and quotes", () => {
    for (const statement of [
      "insert into awcms_access_policies (a) values (1)",
      "Insert\n    Into awcms_access_policies (a) values (1)",
      "INSERT   INTO public.awcms_access_policies (a) values (1)",
      'INSERT INTO "awcms_access_policies" (a) values (1)',
      'INSERT INTO "public"."awcms_access_policies" (a) values (1)',
      "update awcms_access_policies set status = 'active'",
      "UPDATE\tpublic.awcms_access_policies SET status = 'active'",
      "UPDATE ONLY awcms_access_policies SET status = 'active'",
      "MERGE INTO awcms_access_policies p USING x ON true WHEN NOT MATCHED THEN DO NOTHING"
    ]) {
      const source = `export const q = (tx) => tx\`${statement}\`;`;

      expect(causesGrant(source)).toBe(true);
    }
  });

  test("a DELETE or a read of a grant table is not a writer, and neither is a longer table name", () => {
    for (const statement of [
      "DELETE FROM awcms_access_policies WHERE id = 1",
      "SELECT * FROM awcms_access_policies",
      "INSERT INTO awcms_access_policy_events (a) VALUES (1)"
    ]) {
      expect(causesGrant(`export const q = (tx) => tx\`${statement}\`;`)).toBe(
        false
      );
    }
  });

  test("each grant-causing call is caught: grantRolePolicy, grantGroupRolePolicy, materializeMembership, approveDelegatedAccess, redeemDelegatedAccess", () => {
    for (const call of [
      "grantRolePolicy",
      "grantGroupRolePolicy",
      "materializeMembership",
      "approveDelegatedAccess",
      "redeemDelegatedAccess"
    ]) {
      const source = `export const f = (tx) => ${call}(tx, "t", {});`;

      expect(
        findGrantWriterProblems(new Map([["src/a.ts", source]]), {})
      ).toHaveLength(1);
    }
  });

  test("only the exact helper path is skipped, not any file ending in granter-bounds.ts", () => {
    const writer = NEW_WRITER;

    expect(
      findGrantWriterProblems(new Map([[GRANTER_BOUNDS_FILE, writer]]), {})
    ).toEqual([]);
    expect(
      findGrantWriterProblems(
        new Map([["src/modules/x/granter-bounds.ts", writer]]),
        {}
      )
    ).toHaveLength(1);
  });

  test("the pending-artifact window (decision B) is stated in every redemption exception", () => {
    for (const file of [
      "src/modules/identity-access/application/membership-materialization.ts",
      "src/modules/identity-access/application/invitation-acceptance.ts",
      "src/modules/identity-access/application/delegated-access-redemption.ts",
      "src/modules/identity-access/application/delegated-access-store.ts"
    ]) {
      expect(WRITER_CLASSIFICATION[file]!.reason).toContain("impact report");
      expect(WRITER_CLASSIFICATION[file]!.reason).toContain("reissue");
    }
  });

  test(
    "business-scope assignment is bounded, not excepted (ADR-0191 amendment 4)",
    () => {
      const file =
        "src/modules/identity-access/application/business-scope-assignment-service.ts";

      expect(WRITER_CLASSIFICATION[file]).toBeUndefined();

      // The real source without its call is a finding.
      const source = loadSources().get(file)!;
      const unbounded = source.replaceAll(
        "assertRolesWithinGranterBounds(",
        "skipped("
      );

      expect(unbounded).not.toBe(source);
      expect(
        findGrantWriterProblems(new Map([[file, unbounded]]), {})
      ).toHaveLength(1);
    },
    TREE_SCAN_TIMEOUT_MS
  );

  test("the expiry job stays excepted: a planned end is not a revocation, and nobody acts", () => {
    const { reason } =
      WRITER_CLASSIFICATION[
        "src/modules/identity-access/application/business-scope-expiry-job.ts"
      ]!;

    expect(reason).toContain("no acting administrator");
    expect(reason).toContain("set when the assignment was made");
    expect(reason).toContain("amendment 5");
    expect(reason).not.toContain("separate owner decision");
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

  test("a file that writes a scope assignment must also call the scope rule", () => {
    const writer = (calls: string) => `
      export async function g(tx) {
        ${calls}
        await tx\`INSERT INTO awcms_business_scope_assignments (a) VALUES (1)\`;
      }
    `;
    const problems = (calls: string) =>
      findGrantWriterProblems(new Map([["src/a.ts", writer(calls)]]), {});

    expect(
      problems("await assertRolesWithinGranterBounds(tx, {});")[0]?.message
    ).toContain("assertScopeWithinGranterBounds");
    expect(
      problems(
        "await assertRolesWithinGranterBounds(tx, {}); // assertScopeWithinGranterBounds(tx)"
      )
    ).toHaveLength(1);
    expect(
      problems(
        "await assertRolesWithinGranterBounds(tx, {}); await assertScopeWithinGranterBounds(tx, {});"
      )
    ).toEqual([]);
  });

  test("a file that updates a scope assignment must also call the last-confinement rule", () => {
    const writer = (calls: string, only: string) => `
      export async function g(tx) {
        await assertRolesWithinGranterBounds(tx, {});
        await assertScopeWithinGranterBounds(tx, {});
        ${calls}
        await tx\`UPDATE ${only}awcms_business_scope_assignments SET status = 'revoked'\`;
      }
    `;
    const problems = (calls: string, only = "") =>
      findGrantWriterProblems(new Map([["src/a.ts", writer(calls, only)]]), {});

    expect(problems("").map((p) => p.message)).toEqual([
      expect.stringContaining("assertLastConfinementKept")
    ]);
    expect(problems("", "ONLY ")).toHaveLength(1);
    expect(problems("// assertLastConfinementKept(tx, {})")).toHaveLength(1);
    expect(problems("await assertLastConfinementKept(tx, {});")).toEqual([]);
  });

  test(
    "the gate fails when revokeBusinessScopeAssignment loses the last-confinement rule",
    () => {
      const file =
        "src/modules/identity-access/application/business-scope-assignment-service.ts";
      const sources = loadSources();
      const source = sources.get(file)!;
      const call = "assertLastConfinementKept(tx, {";

      expect(source.split(call)).toHaveLength(2);
      sources.set(file, source.replace(call, "skipped(tx, {"));
      expect(findGrantWriterProblems(sources).map((p) => p.file)).toEqual([
        file
      ]);
    },
    TREE_SCAN_TIMEOUT_MS
  );

  test("no path may shorten, move or delete a scope assignment, not even an excepted one", () => {
    const table = "awcms_business_scope_assignments";
    const excepted: Record<string, WriterClassification> = {
      "src/a.ts": { reason: "a named exception for the test" }
    };
    const problems = (statement: string) =>
      findGrantWriterProblems(
        new Map([["src/a.ts", `export const q = (tx) => tx\`${statement}\`;`]]),
        excepted
      ).filter((problem) => problem.message.includes("no path may"));

    for (const statement of [
      `UPDATE ${table} SET effective_to = now() WHERE id = 1`,
      `update public."${table}" as a\n set updated_at = now(), "effective_to"=now()`,
      `UPDATE ${table} SET effective_from = now()`,
      `UPDATE ${table} SET tenant_user_id = 1`,
      `UPDATE ${table} SET scope_type = 'tenant'`,
      `UPDATE ${table} SET scope_id = 1`,
      `UPDATE ONLY ${table} SET effective_to = now()`,
      `UPDATE ${table} SET (effective_to, updated_at) = (now(), now())`,
      `UPDATE ${table} SET updated_at = now(), (updated_at,\n "scope_id" ) = (now(), 1)`,
      `MERGE INTO ${table} a USING x ON true WHEN MATCHED THEN DELETE`,
      `merge into only "public"."${table}" using x on true when matched then do nothing`,
      `INSERT INTO ${table} (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET effective_to = now()`,
      `DELETE FROM ${table} WHERE id = 1`,
      `DELETE FROM ONLY ${table}`,
      `delete from "public"."${table}"`
    ]) {
      expect(problems(statement)).toHaveLength(1);
    }

    for (const statement of [
      `UPDATE ${table} SET status = 'expired' WHERE effective_to <= now()`,
      `UPDATE ${table} SET status = 'expired' WHERE effective_to = now()`,
      `UPDATE ONLY ${table} SET (status, updated_at) = ('expired', now()) WHERE (effective_to) = now()`,
      `INSERT INTO ${table} (effective_to) VALUES (1) ON CONFLICT (id) DO UPDATE SET status = 'active' WHERE a.effective_to = now()`,
      `SELECT effective_to FROM ${table}`
    ]) {
      expect(problems(statement)).toEqual([]);
    }
  });

  test(
    "the gate fails when createBusinessScopeAssignment loses the scope rule",
    () => {
      const file =
        "src/modules/identity-access/application/business-scope-assignment-service.ts";
      const sources = loadSources();
      const source = sources.get(file)!;
      const call =
        "await assertScopeWithinGranterBounds(tx, { ...bounded, now });";

      expect(source).toContain(call);
      sources.set(file, source.replace(call, ""));
      expect(findGrantWriterProblems(sources).map((p) => p.file)).toEqual([
        file
      ]);
    },
    TREE_SCAN_TIMEOUT_MS
  );

  test("every recorded exception carries a reason", () => {
    for (const entry of Object.values(WRITER_CLASSIFICATION)) {
      expect(entry.reason.length).toBeGreaterThan(20);
    }
  });
});

/**
 * The gate is file-granular (see its header): a second writer function in an
 * already-wired file would pass it. These pins close that for the writers that
 * exist today by requiring the helper call INSIDE each named function.
 */
describe("each bounded function calls the helper by name", () => {
  const sources = loadSources();

  /** From the declaration to the next top-level `export`, comments stripped. */
  function bodyOf(file: string, declaration: string): string {
    const source = sources.get(file);

    expect(source).toBeDefined();

    const start = source!.indexOf(declaration);

    expect(start).toBeGreaterThanOrEqual(0);

    const next = source!.indexOf("\nexport ", start + declaration.length);

    return stripComments(source!.slice(start, next === -1 ? undefined : next));
  }

  const PINNED: Array<[string, string, string]> = [
    [
      "assignRole",
      "src/modules/identity-access/application/user-admin.ts",
      "export async function assignRole("
    ],
    [
      "assignRoleToGroup",
      "src/modules/identity-access/application/user-admin.ts",
      "export async function assignRoleToGroup("
    ],
    [
      "grantPermissionToRole",
      "src/modules/identity-access/application/role-admin.ts",
      "export async function grantPermissionToRole("
    ],
    [
      "addUserGroupMember",
      "src/modules/identity-access/application/user-group-admin.ts",
      "export async function addUserGroupMember("
    ],
    [
      "createInvitation",
      "src/modules/identity-access/application/invitation-admin.ts",
      "export async function createInvitation("
    ],
    [
      "resendInvitation",
      "src/modules/identity-access/application/invitation-admin.ts",
      "export async function resendInvitation("
    ],
    [
      "approveRegistrationRequest",
      "src/modules/identity-access/application/self-registration.ts",
      "export async function approveRegistrationRequest("
    ],
    [
      "restoreRole",
      "src/modules/identity-access/application/role-admin.ts",
      "export async function restoreRole("
    ],
    [
      "createBusinessScopeAssignment",
      "src/modules/identity-access/application/business-scope-assignment-service.ts",
      "export async function createBusinessScopeAssignment("
    ],
    [
      "delegated-grants POST",
      "src/pages/api/v1/access/delegated-grants/index.ts",
      "export const POST"
    ]
  ];

  for (const [name, file, declaration] of PINNED) {
    test(`${name} calls assertRolesWithinGranterBounds`, () => {
      expect(bodyOf(file, declaration)).toContain(
        "assertRolesWithinGranterBounds("
      );
    });
  }

  test("createBusinessScopeAssignment also calls the scope rule", () => {
    expect(
      bodyOf(
        "src/modules/identity-access/application/business-scope-assignment-service.ts",
        "export async function createBusinessScopeAssignment("
      )
    ).toContain("assertScopeWithinGranterBounds(");
  });

  test("revokeBusinessScopeAssignment calls the last-confinement rule", () => {
    expect(
      bodyOf(
        "src/modules/identity-access/application/business-scope-assignment-service.ts",
        "export async function revokeBusinessScopeAssignment("
      )
    ).toContain("assertLastConfinementKept(");
  });

  test("the pin helper fails on a function that lacks the call", () => {
    // Negative case: `removeUserGroupMember` is in a wired file and does not
    // (and must not need to) call the helper, so the same extraction finds none.
    expect(
      bodyOf(
        "src/modules/identity-access/application/user-group-admin.ts",
        "export async function removeUserGroupMember("
      )
    ).not.toContain("assertRolesWithinGranterBounds(");
  });
});
