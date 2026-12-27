/**
 * `ModuleDescriptor.registerAfter` (Issue #1465): registry order declared on the
 * descriptor, resolved by a pure non-throwing function and checked by
 * `modules:dag:check`.
 */
import { describe, expect, test } from "bun:test";

import {
  orderByRegisterAfter,
  validateRegisterAfter
} from "../src/modules/_shared/module-registry-order";
import { listBaseModules, listModules } from "../src/modules";

const m = (key: string, registerAfter?: string) =>
  registerAfter === undefined ? { key } : { key, registerAfter };
const keys = (list: readonly { key: string }[]) => list.map((x) => x.key);

describe("orderByRegisterAfter", () => {
  test("a registry that declares nothing is returned in input order", () => {
    expect(keys(orderByRegisterAfter([m("a"), m("b"), m("c")]))).toEqual([
      "a",
      "b",
      "c"
    ]);
  });

  test("a module is placed immediately after its anchor, wherever it sits in the input", () => {
    expect(
      keys(orderByRegisterAfter([m("x", "a"), m("a"), m("b"), m("c")]))
    ).toEqual(["a", "x", "b", "c"]);
  });

  test("anchors may be anchored, and several followers keep input order", () => {
    expect(
      keys(
        orderByRegisterAfter([
          m("a"),
          m("z", "y"),
          m("y", "a"),
          m("b"),
          m("w", "a")
        ])
      )
    ).toEqual(["a", "y", "z", "w", "b"]);
  });

  test("an unknown anchor or a cycle is kept, last, never thrown and never dropped", () => {
    expect(
      keys(
        orderByRegisterAfter([m("a"), m("u", "nope"), m("p", "q"), m("q", "p")])
      )
    ).toEqual(["a", "u", "p", "q"]);
  });
});

describe("validateRegisterAfter", () => {
  test("a clean registry has no problems", () => {
    expect(validateRegisterAfter([m("a"), m("b", "a")])).toEqual([]);
  });

  test("unknown anchor, self anchor, blank anchor and cycle each fail", () => {
    expect(validateRegisterAfter([m("a", "ghost")]).join("\n")).toContain(
      "not a registered module"
    );
    expect(validateRegisterAfter([m("a", "a")]).join("\n")).toContain(
      "the module itself"
    );
    expect(validateRegisterAfter([m("a", " ")]).join("\n")).toContain("blank");
    expect(
      validateRegisterAfter([m("p", "q"), m("q", "p")]).join("\n")
    ).toContain("cycle");
  });
});

describe("the live registry", () => {
  test("every declaration resolves", () => {
    expect(validateRegisterAfter(listModules())).toEqual([]);
  });

  test("the moved modules keep their old trailing order, and the base list equals the effective list", () => {
    const order = keys(listModules());

    expect(order.slice(-3)).toEqual([
      "telegram_engagement",
      "crm_follow_up",
      "omnichannel_inbox"
    ]);
    expect(order[order.indexOf("telegram_engagement") - 1]).toBe("crm_leads");
    expect(keys(listBaseModules())).toEqual(order);
  });

  test("the declared anchors are the ones the descriptors state", () => {
    const anchors = Object.fromEntries(
      listModules()
        .filter((module) => module.registerAfter !== undefined)
        .map((module) => [module.key, module.registerAfter])
    );

    expect(anchors).toEqual({
      hr_payroll: "hr_commission",
      telegram_engagement: "crm_leads",
      crm_follow_up: "telegram_engagement",
      omnichannel_inbox: "crm_follow_up"
    });
  });
});

describe("the gate", () => {
  test("modules:dag:check passes against the repo as committed", () => {
    const result = Bun.spawnSync(["bun", "scripts/validate-module-graph.ts"]);

    expect(result.exitCode).toBe(0);
  });
});
