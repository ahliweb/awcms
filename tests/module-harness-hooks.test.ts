/**
 * `ModuleDescriptor.harnessHooks` (Issue #1469): request hooks a module registers
 * with the integration harness, held under the central ceiling by
 * `scripts/lib/module-harness-hooks.ts` and bounded by the runner.
 *
 * Every refusal is driven with a planted declaration so each control has a test
 * that goes red when the control is removed.
 */
import { describe, expect, test } from "bun:test";

import { realFacts } from "../scripts/harness-hooks-check";
import {
  RESERVED_HARNESS_HOOK_KEYS,
  validateModuleHarnessHooks,
  type HarnessHookFacts
} from "../scripts/lib/module-harness-hooks";
import { moduleDirectory } from "../scripts/lib/module-environment";
import { listModules } from "../src/modules";
import {
  applyRequestHooks,
  matchesHookPath,
  type RegisteredHarnessHook
} from "./integration/harness-request-hooks";

const DIR = moduleDirectory("demo_mod");
const FILE = `${DIR}testing/harness-hook.ts`;
const REASON = "Every submission route of this module needs a solved proof.";

const facts = (over: Partial<HarnessHookFacts> = {}): HarnessHookFacts => ({
  fileExists: (file) => file === FILE,
  hookExport: () => () => null,
  fragmentPaths: () => new Set(["/api/v1/demo", "/api/v1/demo/{id}/join"]),
  ...over
});

const run = (
  hook: Partial<{
    key: string;
    file: string;
    paths: string[];
    reason: string;
  }>,
  over: Partial<HarnessHookFacts> = {},
  key = "demo_mod"
) =>
  validateModuleHarnessHooks(
    [
      {
        key,
        harnessHooks: [
          {
            key: "demo-proof",
            file: FILE,
            paths: ["/api/v1/demo"],
            reason: REASON,
            ...hook
          }
        ]
      }
    ],
    facts(over)
  );

describe("the central ceiling on a declared hook", () => {
  test("a clean declaration is accepted", () => {
    const { hooks, problems } = run({});

    expect(problems).toEqual([]);
    expect(hooks).toHaveLength(1);
  });

  test("nothing declared passes with zero hooks", () => {
    expect(validateModuleHarnessHooks([{ key: "demo_mod" }], facts())).toEqual({
      hooks: [],
      problems: []
    });
  });

  test("a reserved or malformed key is refused (a module cannot shadow a central hook)", () => {
    for (const key of [...RESERVED_HARNESS_HOOK_KEYS, "Bad_Key", "", "9x"]) {
      const { hooks, problems } = run({ key });

      expect(problems.length).toBeGreaterThan(0);
      expect(hooks).toEqual([]);
    }
  });

  test("a duplicate key across modules is refused", () => {
    const declared = {
      key: "demo-proof",
      file: FILE,
      paths: ["/api/v1/demo"],
      reason: REASON
    };
    const { hooks, problems } = validateModuleHarnessHooks(
      [
        { key: "demo_mod", harnessHooks: [declared] },
        {
          key: "demo_mod",
          harnessHooks: [declared]
        }
      ],
      facts()
    );

    expect(problems[0]!.message).toContain("more than once");
    expect(hooks).toHaveLength(1);
  });

  test("a short or blank reason is refused", () => {
    for (const reason of ["", "  ", "needed"]) {
      const { hooks, problems } = run({ reason });

      expect(problems[0]!.message).toContain("reason");
      expect(hooks).toEqual([]);
    }
  });

  test("a file outside the module's own testing/ directory, or a traversal, is refused", () => {
    for (const file of [
      "tests/integration/harness.ts",
      `${DIR}application/hook.ts`,
      `${DIR}testing/../../identity-access/module.ts`,
      `${DIR}testing/hook.js`,
      "src/modules/identity-access/testing/hook.ts"
    ]) {
      const { hooks, problems } = run({ file }, { fileExists: () => true });

      expect(problems[0]!.message).toContain("inside");
      expect(hooks).toEqual([]);
    }
  });

  test("a missing file, or a file without a harnessRequestHook function, is refused", () => {
    const missing = run({}, { fileExists: () => false });
    const noExport = run({}, { hookExport: () => undefined });
    const notFunction = run({}, { hookExport: () => "nope" });

    expect(missing.problems[0]!.message).toContain("does not exist");
    expect(noExport.problems[0]!.message).toContain("harnessRequestHook");
    expect(notFunction.problems[0]!.message).toContain("harnessRequestHook");
    expect(missing.hooks).toEqual([]);
    expect(noExport.hooks).toEqual([]);
    expect(notFunction.hooks).toEqual([]);
  });

  test("a path outside the module's own fragment, a wildcard, or no path is refused", () => {
    for (const paths of [
      ["/api/v1/other"],
      ["/api/v1/demo/*"],
      ["/api/v1/auth/login"],
      ["/other"],
      [],
      Array.from({ length: 11 }, (_, i) => `/api/v1/demo/${i}`)
    ]) {
      const { hooks, problems } = run({ paths });

      expect(problems.length).toBeGreaterThan(0);
      expect(hooks).toEqual([]);
    }
  });
});

describe("the runner bounds every hook", () => {
  const hook = (
    key: string,
    paths: readonly string[] | null,
    added: unknown
  ): RegisteredHarnessHook => ({
    key,
    paths,
    run: () => added as Record<string, unknown> | null
  });
  const request = {
    method: "POST",
    pathname: "/api/v1/demo",
    tenantHeader: null
  };

  test("a hook's fields are merged UNDER the caller's own fields", async () => {
    const body = await applyRequestHooks(
      [hook("a", null, { proof: "solved", name: "from-hook" })],
      request,
      { name: "from-test" },
      {}
    );

    expect(body).toEqual({ proof: "solved", name: "from-test" });
  });

  test("an opt-out by key skips exactly that hook", async () => {
    const hooks = [hook("a", null, { a: 1 }), hook("b", null, { b: 2 })];

    expect(await applyRequestHooks(hooks, request, {}, { a: false })).toEqual({
      b: 2
    });
  });

  test("a module hook runs only for the paths it declared", async () => {
    const hooks = [hook("a", ["/api/v1/demo/{id}/join"], { a: 1 })];

    expect(await applyRequestHooks(hooks, request, {}, {})).toEqual({});
    expect(
      await applyRequestHooks(
        hooks,
        { ...request, pathname: "/api/v1/demo/7/join" },
        {},
        {}
      )
    ).toEqual({ a: 1 });
    expect(
      matchesHookPath("/api/v1/demo/{id}/join", "/api/v1/demo//join")
    ).toBe(false);
  });

  test("a GET, a non-object body or an array is never touched", async () => {
    const hooks = [hook("a", null, { a: 1 })];

    expect(
      await applyRequestHooks(hooks, { ...request, method: "GET" }, {}, {})
    ).toEqual({});
    expect(await applyRequestHooks(hooks, request, undefined, {})).toBe(
      undefined
    );
    expect(await applyRequestHooks(hooks, request, "text", {})).toBe("text");
    expect(await applyRequestHooks(hooks, request, [1], {})).toEqual([1]);
  });

  test("a hook that returns a non-object is a loud failure, and cannot mutate the request", async () => {
    await expect(
      applyRequestHooks([hook("a", null, "oops")], request, {}, {})
    ).rejects.toThrow("must return an object or null");

    let frozen = false;

    await applyRequestHooks(
      [
        {
          key: "m",
          paths: null,
          run: (seen) => {
            frozen = Object.isFrozen(seen);

            return null;
          }
        }
      ],
      request,
      {},
      {}
    );

    expect(frozen).toBe(true);
  });

  test("a hook returning null leaves the body as it was", async () => {
    expect(
      await applyRequestHooks([hook("a", null, null)], request, { x: 1 }, {})
    ).toEqual({ x: 1 });
  });
});

describe("the real registry", () => {
  test("every declared hook passes the ceiling", async () => {
    const modules = listModules();
    const { problems } = validateModuleHarnessHooks(
      modules,
      await realFacts(modules)
    );

    expect(problems).toEqual([]);
  });
});
