/**
 * Issue #2184 (ADR-0092 amendment, ADR-0193 step 4): the machine-credential
 * WRITE posture, DB-free.
 *
 * Three things are pinned here:
 *
 * 1. the guard rule (`isMachineWriteRefusedByRoute`) and where it sits in the
 *    access guard (the SAME gate as the ADR-0092 refusal, above the permission
 *    lookup, so it is a deny row decided before anything is charged);
 * 2. the factory option (`assertMachineWritePosture`, and that
 *    `defineTenantRoute` forwards it to the guard);
 * 3. the migration gate in `api:tenant-route:check`, in BOTH directions and
 *    failing closed on whatever it cannot read.
 *
 * The behavior through the real handlers is in
 * `tests/integration/machine-write-posture.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  MACHINE_CREDENTIAL_WRITE_ALLOWED_ACTIONS,
  isMachineWriteRefusedByRoute
} from "../src/modules/identity-access/domain/machine-credential";
import type { AccessAction } from "../src/modules/identity-access/domain/access-control";
import { assertMachineWritePosture } from "../src/modules/_shared/tenant-route";
import {
  buildGuardIndex,
  evaluateMachineWritePosture,
  extractMachineWritePostures
} from "../scripts/lib/machine-write-posture-gate";

const read = (relative: string) => readFileSync(relative, "utf8");

describe("isMachineWriteRefusedByRoute", () => {
  const actions: AccessAction[] = [
    "read",
    "create",
    "update",
    "delete",
    "approve"
  ];

  test("refuse refuses every action beyond read, and never read", () => {
    for (const action of actions) {
      expect(isMachineWriteRefusedByRoute({ action, posture: "refuse" })).toBe(
        action !== "read"
      );
    }
  });

  test("admit and an absent posture refuse nothing: today's behavior is the default", () => {
    for (const action of actions) {
      expect(
        isMachineWriteRefusedByRoute({
          action,
          posture: { admit: "plain business data for integrations" }
        })
      ).toBe(false);
      expect(isMachineWriteRefusedByRoute({ action, posture: undefined })).toBe(
        false
      );
    }
  });

  test("the whole write ceiling is covered, derived from the live constant", () => {
    for (const action of MACHINE_CREDENTIAL_WRITE_ALLOWED_ACTIONS) {
      expect(isMachineWriteRefusedByRoute({ action, posture: "refuse" })).toBe(
        true
      );
    }
  });
});

describe("the posture is evaluated INSIDE the access guard, at the machine-credential gate", () => {
  const source = read(
    "src/modules/identity-access/application/access-guard.ts"
  );
  const body = source.slice(
    source.indexOf("export async function authorizeInTransaction")
  );

  test("it shares the ADR-0092 `if`, above the permission lookup, so a refusal is a deny row decided first", () => {
    const gateAt = body.indexOf("isMachineCredentialWriteRefused({");
    const postureAt = body.indexOf("isMachineWriteRefusedByRoute({");
    const fetchAt = body.indexOf("const accountPermissionKeys =");
    const logAt = body.indexOf('"machine_credential_write_forbidden"');

    expect(gateAt).toBeGreaterThan(-1);
    expect(postureAt).toBeGreaterThan(gateAt);
    expect(postureAt).toBeLessThan(logAt);
    expect(logAt).toBeLessThan(fetchAt);
  });

  test("there is ONE write-forbidden sentinel site: the posture reuses it, it does not mint a new one", () => {
    expect(body.split('"machine_credential_write_forbidden"')).toHaveLength(2);
    expect(body.split('"machine_credential_readonly"')).toHaveLength(2);
  });

  test("only a machine credential reaches the posture: a session never does", () => {
    const at = body.indexOf("isMachineWriteRefusedByRoute({");
    const before = body.slice(Math.max(0, at - 400), at);

    expect(before).toContain("machine &&");
  });
});

describe("defineTenantRoute forwards the posture, and rejects an unexplained admit", () => {
  const source = read("src/modules/_shared/tenant-route.ts");

  test("the posture reaches authorizeInTransaction on the one path that has a guard", () => {
    expect(source).toContain("machineWrite: config.machineWrite");
  });

  test("assertMachineWritePosture accepts refuse, a reasoned admit and nothing", () => {
    expect(() => assertMachineWritePosture(undefined)).not.toThrow();
    expect(() => assertMachineWritePosture("refuse")).not.toThrow();
    expect(() =>
      assertMachineWritePosture({ admit: "plain business data" })
    ).not.toThrow();
  });

  test("an admit with a missing or blank reason, or any other value, throws at definition time", () => {
    expect(() => assertMachineWritePosture({ admit: "" })).toThrow();
    expect(() => assertMachineWritePosture({ admit: "   " })).toThrow();
    expect(() =>
      assertMachineWritePosture({ admit: undefined } as never)
    ).toThrow();
    expect(() => assertMachineWritePosture("admit" as never)).toThrow();
    expect(() => assertMachineWritePosture(null as never)).toThrow();
  });
});

const REASON =
  "plain business data that ADR-0092 write credentials are meant to maintain";

const route = (config: string, name = "POST") =>
  `import { defineTenantRoute } from "x";\n` +
  `const CREATE_GUARD = { moduleKey: "m", activityCode: "a", action: "create" as const };\n` +
  `const READ_GUARD = { moduleKey: "m", activityCode: "a", action: "read" as const };\n` +
  `export const ${name} = defineTenantRoute({ workClass: "interactive", ${config} handler: h });\n`;

const evaluate = (
  content: string,
  extra: { path: string; content: string }[] = []
) =>
  evaluateMachineWritePosture([
    { path: "src/pages/api/v1/x/index.ts", content },
    ...extra
  ]);

describe("api:tenant-route:check: the machine-write posture gate fails in both directions", () => {
  test("a create guard with NO posture fails", () => {
    const result = evaluate(route("authorize: CREATE_GUARD,"));

    expect(result.missing).toHaveLength(1);
    expect(result.missing[0]).toContain("src/pages/api/v1/x/index.ts:");
    expect(result.missing[0]).toContain("(POST)");
  });

  test("an update guard (inline literal) with no posture fails; `as const` is read through", () => {
    const result = evaluate(
      route(
        'authorize: { moduleKey: "m", activityCode: "a", action: "update" as const },',
        "PATCH"
      )
    );

    expect(result.missing).toHaveLength(1);
  });

  test('`machineWrite: "refuse"` passes', () => {
    const result = evaluate(
      route('machineWrite: "refuse", authorize: CREATE_GUARD,')
    );

    expect(result.missing).toEqual([]);
    expect(result.needless).toEqual([]);
    expect(result.badReason).toEqual([]);
    expect(result.unparseable).toEqual([]);
    expect(result.refused).toBe(1);
  });

  test("a reasoned admit passes", () => {
    const result = evaluate(
      route(`machineWrite: { admit: "${REASON}" }, authorize: CREATE_GUARD,`)
    );

    expect(result.missing).toEqual([]);
    expect(result.badReason).toEqual([]);
    expect(result.admitted).toBe(1);
  });

  test("an admit reason that is short, empty, a placeholder, or not a literal fails", () => {
    for (const reason of [
      '"business data"',
      '""',
      '"temporary: to be decided by somebody with more time later"',
      "REASON_CONSTANT"
    ]) {
      const result = evaluate(
        route(`machineWrite: { admit: ${reason} }, authorize: CREATE_GUARD,`)
      );

      expect(result.badReason).toHaveLength(1);
    }
  });

  test("an admit written as a concatenation of literals is read whole", () => {
    const result = evaluate(
      route(
        `machineWrite: { admit: "plain business data that ADR-0092 " + "write credentials are meant to maintain" }, authorize: CREATE_GUARD,`
      )
    );

    expect(result.badReason).toEqual([]);
    expect(result.missing).toEqual([]);
  });

  test("a read-only route needs no posture", () => {
    const result = evaluate(route("authorize: READ_GUARD,", "GET"));

    expect(result.missing).toEqual([]);
    expect(result.needless).toEqual([]);
  });

  test("the reverse direction: a posture on a route whose guards are all KNOWN non-writes fails as needless", () => {
    for (const posture of [
      'machineWrite: "refuse",',
      `machineWrite: { admit: "${REASON}" },`
    ]) {
      const result = evaluate(
        route(`${posture} authorize: READ_GUARD,`, "GET")
      );

      expect(result.needless).toHaveLength(1);
    }
  });

  test("an action outside the ADR-0092 ceiling needs no posture either (the guard refuses it anyway)", () => {
    const result = evaluate(
      route(
        'authorize: { moduleKey: "m", activityCode: "a", action: "delete" as const },',
        "DELETE"
      )
    );

    expect(result.missing).toEqual([]);
  });

  test("the array form is a write when ANY candidate is a create or update", () => {
    const missing = evaluate(route("authorize: [READ_GUARD, CREATE_GUARD],"));

    expect(missing.missing).toHaveLength(1);

    const fine = evaluate(
      route("authorize: [READ_GUARD, READ_GUARD], machineWrite: " + '"refuse",')
    );

    expect(fine.needless).toHaveLength(1);
  });

  test("a spread guard counts only when an explicit action follows the spread", () => {
    const after = evaluate(
      route(
        'authorize: { ...BASE, action: "create" },' // the key that wins at runtime
      )
    );

    expect(after.missing).toHaveLength(1);

    const before = evaluate(
      route('authorize: { action: "read", ...BASE },') // the spread may override it
    );

    // Not a literal: unresolved, so it must declare.
    expect(before.missing).toHaveLength(1);
  });

  test("a guard the lexer cannot resolve fails closed and must declare: a function, an unknown import, a member of an unknown object", () => {
    for (const authorize of [
      "authorize: ({ prepared }) => (prepared.x ? CREATE_GUARD : READ_GUARD),",
      "authorize: IMPORTED_GUARD,",
      "authorize: UNKNOWN_GUARDS.resources.read,",
      "authorize: pick(CREATE_GUARD),"
    ]) {
      expect(evaluate(route(authorize)).missing).toHaveLength(1);
    }
  });

  test("an unresolvable guard WITH a declaration passes (it cannot be called needless)", () => {
    const result = evaluate(
      route('machineWrite: "refuse", authorize: IMPORTED_GUARD,')
    );

    expect(result.missing).toEqual([]);
    expect(result.needless).toEqual([]);
  });

  test("a guard imported from another file resolves through the guard index, member path included", () => {
    const guards = {
      path: "src/modules/x/domain/x-permissions.ts",
      content: `export const X_GUARDS = {
  things: {
    read: { moduleKey: "x", activityCode: "things", action: "read" as const },
    create: { moduleKey: "x", activityCode: "things", action: "create" as const }
  }
};`
    };

    const read = evaluate(route("authorize: X_GUARDS.things.read,", "GET"), [
      guards
    ]);

    expect(read.missing).toEqual([]);
    expect(read.needless).toEqual([]);

    const create = evaluate(route("authorize: X_GUARDS.things.create,"), [
      guards
    ]);

    expect(create.missing).toHaveLength(1);

    const declared = evaluate(
      route('machineWrite: "refuse", authorize: X_GUARDS.things.create,'),
      [guards]
    );

    expect(declared.missing).toEqual([]);
    expect(declared.needless).toEqual([]);
  });

  test("a constant defined in two files is ambiguous and therefore unresolved", () => {
    const a = {
      path: "src/modules/a/domain/p.ts",
      content: `export const DUP_GUARD = { moduleKey: "a", activityCode: "t", action: "read" as const };`
    };
    const b = {
      path: "src/modules/b/domain/p.ts",
      content: `export const DUP_GUARD = { moduleKey: "b", activityCode: "t", action: "create" as const };`
    };

    expect(
      evaluate(route("authorize: DUP_GUARD,", "GET"), [a, b]).missing
    ).toHaveLength(1);
  });

  test("a config the gate cannot read fails closed: a spread, a non-literal config, a malformed or repeated machineWrite", () => {
    const cases = [
      `export const POST = defineTenantRoute({ ...base, authorize: CREATE_GUARD, handler: h });`,
      `export const POST = defineTenantRoute(buildConfig());`,
      `export const POST = defineTenantRoute({ machineWrite: POSTURE, authorize: CREATE_GUARD, handler: h });`,
      `export const POST = defineTenantRoute({ machineWrite, authorize: CREATE_GUARD, handler: h });`,
      `export const POST = defineTenantRoute({ machineWrite: "admit", authorize: CREATE_GUARD, handler: h });`,
      `export const POST = defineTenantRoute({ machineWrite: { refuse: true }, authorize: CREATE_GUARD, handler: h });`,
      `export const POST = defineTenantRoute({ machineWrite: "refuse", machineWrite: "refuse", authorize: CREATE_GUARD, handler: h });`
    ];

    for (const config of cases) {
      const result = evaluate(
        `import { defineTenantRoute } from "x";\nconst CREATE_GUARD = { moduleKey: "m", activityCode: "a", action: "create" as const };\n${config}\n`
      );

      expect(result.unparseable.length).toBeGreaterThan(0);
    }
  });

  test("a file that cannot be tokenized fails closed", () => {
    const result = evaluate(
      `import { defineTenantRoute } from "x";\nexport const POST = defineTenantRoute({ a: "unterminated`
    );

    expect(result.unparseable).toHaveLength(1);
  });

  test("a mention in a comment or a string is not a declaration, and not a route", () => {
    const result = evaluate(
      `// machineWrite: "refuse" and defineTenantRoute({ authorize: CREATE_GUARD })\n` +
        `const note = 'defineTenantRoute({ authorize: CREATE_GUARD })';\n` +
        route("authorize: CREATE_GUARD,")
    );

    // One real route, undeclared: the comment's "refuse" does not satisfy it.
    expect(result.inspected).toBe(1);
    expect(result.missing).toHaveLength(1);
  });

  test("the factory's own definition and a generic call are handled", () => {
    const definition = evaluate(
      `export function defineTenantRoute<T>(config: Config<T>): Route { return r; }\n`
    );

    expect(definition.inspected).toBe(0);

    const generic = evaluate(
      `import { defineTenantRoute } from "x";\n` +
        `const CREATE_GUARD = { moduleKey: "m", activityCode: "a", action: "create" as const };\n` +
        `export const POST = defineTenantRoute<{ id: string; fn: () => void }>({ workClass: "interactive", authorize: CREATE_GUARD, handler: h });\n`
    );

    expect(generic.inspected).toBe(1);
    expect(generic.missing).toHaveLength(1);
  });
});

describe("the real tree", () => {
  test("every defineTenantRoute call in src is read and none is missing, needless or unparseable", async () => {
    const { Glob } = await import("bun");
    const files: { path: string; content: string }[] = [];

    for await (const path of new Glob("src/**/*.ts").scan(".")) {
      files.push({ path, content: readFileSync(path, "utf8") });
    }

    const result = evaluateMachineWritePosture(files);

    expect(result.missing).toEqual([]);
    expect(result.needless).toEqual([]);
    expect(result.badReason).toEqual([]);
    expect(result.unparseable).toEqual([]);
    // A gate that walked nothing would also report nothing.
    expect(result.inspected).toBeGreaterThan(400);
    expect(result.refused).toBeGreaterThan(0);
    expect(result.admitted).toBeGreaterThan(0);
  });

  test("the handler-level helper is gone: no source refuses a machine write by hand through it", () => {
    expect(() =>
      readFileSync("src/modules/_shared/machine-write-refusal.ts", "utf8")
    ).toThrow();
  });

  test("the routes this change moved onto the option declare refuse", () => {
    const moved: [string, string][] = [
      ["analytics/settings.ts", "PATCH"],
      ["email/announcements/index.ts", "POST"],
      ["email/announcements/preview.ts", "POST"],
      ["email/suppressions/index.ts", "POST"],
      ["email/templates/[id].ts", "PATCH"],
      ["email/templates/index.ts", "POST"],
      ["settings/index.ts", "PATCH"],
      ["site-search/settings.ts", "PUT"],
      ["tenant/modules/[moduleKey]/settings.ts", "PATCH"],
      ["auth/sso-providers/index.ts", "POST"],
      ["auth/sso-providers/[id].ts", "PATCH"]
    ];

    for (const [file, method] of moved) {
      const path = `src/pages/api/v1/${file}`;
      const found = extractMachineWritePostures(path, read(path)).routes.find(
        (candidate) => candidate.where.endsWith(`(${method})`)
      );

      expect(found?.declaration?.kind).toBe("refuse");
      // And the hand-written refusals are gone from the handler.
      expect(read(path)).not.toContain("refuseMachineWrite");
      expect(read(path)).not.toContain("MACHINE_WRITE_REFUSAL");
    }
  });

  test("the sensitive routes that admit write credentials today are labelled as pending an owner decision, not argued as business data", () => {
    const pending: [string, string][] = [
      ["access/machine-credentials/index.ts", "POST"],
      ["invitations/index.ts", "POST"],
      ["invitations/[id]/resend.ts", "POST"],
      ["user-groups/index.ts", "POST"],
      ["user-groups/[id].ts", "PATCH"],
      ["partners/index.ts", "POST"],
      ["tenants/index.ts", "POST"],
      ["whatsapp/consents/index.ts", "POST"],
      ["whatsapp/suppressions/index.ts", "POST"],
      ["site-profile/index.ts", "PUT"]
    ];

    for (const [file, method] of pending) {
      const path = `src/pages/api/v1/${file}`;
      const found = extractMachineWritePostures(path, read(path)).routes.find(
        (candidate) => candidate.where.endsWith(`(${method})`)
      );

      expect(found?.declaration?.kind).toBe("admit");
      expect(
        found?.declaration?.kind === "admit" && found.declaration.reason
      ).toContain("pending owner decision (#2184)");
    }
  });
});

describe("buildGuardIndex", () => {
  test("only files that can define a guard are lexed", () => {
    const index = buildGuardIndex([
      { path: "a.ts", content: "export const NOT_A_GUARD = { a: 1 };" },
      {
        path: "b.ts",
        content:
          'export const G = { moduleKey: "m", activityCode: "a", action: "read" };'
      }
    ]);

    expect([...index.keys()]).toEqual(["G"]);
  });
});
