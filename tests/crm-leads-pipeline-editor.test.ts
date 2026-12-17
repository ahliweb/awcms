import { describe, expect, test } from "bun:test";

import {
  buildDefinition,
  chosenStageMigrations,
  firstProblem,
  removedStageKeys,
  suggestStageKey,
  type EditorDefinition
} from "../src/lib/ui/crm-leads-pipeline-editor";
import { validateCreatePipeline } from "../src/modules/crm-leads/domain/crm-leads-validation";

const stages = [
  { key: "new", name: "New", category: "new" },
  { key: "won", name: "Won", category: "converted" },
  { key: "lost", name: "Lost", category: "lost" }
];

function definition(
  overrides: Partial<EditorDefinition> = {}
): EditorDefinition {
  return {
    initialStageKey: "new",
    stages,
    transitions: [{ from: "new", to: "won", guards: [] }],
    ...overrides
  };
}

describe("the pipeline editor's pure decisions (Issue #1670)", () => {
  test("a stage key is suggested from a name, never empty-leading", () => {
    expect(suggestStageKey("Contacted by phone")).toBe("contacted_by_phone");
    expect(suggestStageKey("  Négociation  ")).toBe("negociation");
    expect(suggestStageKey("2nd contact")).toBe("s_2nd_contact");
    expect(suggestStageKey("***")).toBe("");
    expect(suggestStageKey("a".repeat(80)).length).toBe(40);
  });

  test("the definition keeps the closed guard order and trims", () => {
    const built = buildDefinition({
      initialStageKey: "new",
      stages: [{ key: " new ", name: " New ", category: "new" }],
      edges: [
        {
          from: "new",
          to: "new",
          guards: ["reason_required", "owner_assigned", "bogus"]
        }
      ]
    });

    expect(built.stages[0]).toEqual({
      key: "new",
      name: "New",
      category: "new"
    });
    expect(built.transitions[0]!.guards).toEqual([
      "owner_assigned",
      "reason_required"
    ]);
  });

  test("removed stages are the previous keys the new rows no longer have", () => {
    expect(removedStageKeys(["new", "old", "won"], stages)).toEqual(["old"]);
    expect(removedStageKeys([], stages)).toEqual([]);
  });

  test("only chosen migrations of really removed stages are sent", () => {
    expect(
      chosenStageMigrations(["old", "gone"], {
        old: "new",
        gone: "",
        notRemoved: "new"
      })
    ).toEqual({ old: "new" });
  });

  test("a valid definition has no problem, and the server validator agrees", () => {
    expect(firstProblem(definition())).toBeNull();
    expect(
      validateCreatePipeline({
        code: "sales",
        name: "Sales",
        definition: definition()
      }).valid
    ).toBe(true);
  });

  test.each([
    ["no_stage", definition({ stages: [], initialStageKey: "" })],
    [
      "bad_stage_key",
      definition({
        stages: [{ key: "Bad Key", name: "x", category: "new" }],
        initialStageKey: "Bad Key",
        transitions: []
      })
    ],
    [
      "duplicate_stage_key",
      definition({ stages: [...stages, { ...stages[0]! }] })
    ],
    [
      "empty_stage_name",
      definition({
        stages: [{ key: "new", name: "", category: "new" }],
        transitions: []
      })
    ],
    ["bad_initial", definition({ initialStageKey: "ghost" })],
    ["initial_converted", definition({ initialStageKey: "won" })],
    [
      "edge_incomplete",
      definition({ transitions: [{ from: "new", to: "ghost", guards: [] }] })
    ],
    [
      "edge_same_stage",
      definition({ transitions: [{ from: "new", to: "new", guards: [] }] })
    ],
    [
      "edge_duplicate",
      definition({
        transitions: [
          { from: "new", to: "won", guards: [] },
          { from: "new", to: "won", guards: ["owner_assigned"] }
        ]
      })
    ]
  ] as const)(
    "%s is found before sending, and the server refuses it too",
    (problem, bad) => {
      expect(firstProblem(bad)).toBe(problem);
      expect(
        validateCreatePipeline({
          code: "sales",
          name: "Sales",
          definition: bad
        }).valid
      ).toBe(false);
    }
  );
});
