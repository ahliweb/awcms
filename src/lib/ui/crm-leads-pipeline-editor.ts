/**
 * The pure half of the pipeline / revision editor (Issue #1670, ADR-0153
 * section 3): the decisions the form script makes, as functions, so a test runs
 * the real code instead of matching source text.
 *
 * The server stays the judge. Everything here only shapes the request body the
 * two existing endpoints take (`POST /pipelines`, `POST /pipelines/{id}/revisions`)
 * and helps the person see a problem before sending; the endpoint's own
 * validation, the database triggers and the revision rules decide.
 */

/** The closed lists, mirrored from the module's constants (a test holds them equal). */
export const EDITOR_STAGE_CATEGORIES = [
  "new",
  "working",
  "qualified",
  "converted",
  "lost",
  "disqualified"
] as const;

export const EDITOR_GUARDS = [
  "owner_assigned",
  "contact_point_present",
  "reason_required"
] as const;

export const STAGE_KEY_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
export const PIPELINE_CODE_PATTERN = /^[a-z][a-z0-9_-]{1,39}$/;

export type EditorStage = { key: string; name: string; category: string };
export type EditorEdge = { from: string; to: string; guards: string[] };

export type EditorDefinition = {
  initialStageKey: string;
  stages: EditorStage[];
  transitions: EditorEdge[];
};

/** A stage key suggested from a stage name: lower case, underscores, never empty-leading. */
export function suggestStageKey(name: string): string {
  const base = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);

  if (base === "") return "";

  return /^[a-z]/.test(base) ? base : `s_${base}`.slice(0, 40);
}

/** Builds the `definition` of a request body from the rows of the form. */
export function buildDefinition(input: {
  initialStageKey: string;
  stages: EditorStage[];
  edges: EditorEdge[];
}): EditorDefinition {
  return {
    initialStageKey: input.initialStageKey,
    stages: input.stages.map((stage) => ({
      key: stage.key.trim(),
      name: stage.name.trim(),
      category: stage.category
    })),
    transitions: input.edges.map((edge) => ({
      from: edge.from,
      to: edge.to,
      guards: EDITOR_GUARDS.filter((guard) => edge.guards.includes(guard))
    }))
  };
}

/** The keys of the previous revision the new definition no longer has, in the previous order. */
export function removedStageKeys(
  previousKeys: readonly string[],
  stages: readonly EditorStage[]
): string[] {
  const kept = new Set(stages.map((stage) => stage.key));

  return previousKeys.filter((key) => !kept.has(key));
}

/** Only the migrations the person chose, and only for a stage that is really removed. */
export function chosenStageMigrations(
  removed: readonly string[],
  chosen: Readonly<Record<string, string>>
): Record<string, string> {
  const out: Record<string, string> = {};

  for (const key of removed) {
    const target = chosen[key];

    if (target) out[key] = target;
  }

  return out;
}

export type EditorProblem =
  | "no_stage"
  | "bad_stage_key"
  | "duplicate_stage_key"
  | "empty_stage_name"
  | "bad_initial"
  | "initial_converted"
  | "edge_incomplete"
  | "edge_same_stage"
  | "edge_duplicate";

/**
 * The first problem the person can fix before sending, or `null`. The same
 * rules the endpoint enforces, in the same order of importance; it is advice
 * (the request is sent when this finds nothing, and the endpoint answers
 * `VALIDATION_ERROR` for whatever this did not foresee).
 */
export function firstProblem(
  definition: EditorDefinition
): EditorProblem | null {
  const { stages, transitions } = definition;

  if (stages.length === 0) return "no_stage";

  const keys = new Set<string>();

  for (const stage of stages) {
    if (!STAGE_KEY_PATTERN.test(stage.key)) return "bad_stage_key";
    if (keys.has(stage.key)) return "duplicate_stage_key";
    if (stage.name === "") return "empty_stage_name";

    keys.add(stage.key);
  }

  if (!keys.has(definition.initialStageKey)) return "bad_initial";

  const initial = stages.find(
    (stage) => stage.key === definition.initialStageKey
  );

  if (initial?.category === "converted") return "initial_converted";

  const seen = new Set<string>();

  for (const edge of transitions) {
    if (!keys.has(edge.from) || !keys.has(edge.to)) return "edge_incomplete";
    if (edge.from === edge.to) return "edge_same_stage";

    const id = `${edge.from}>${edge.to}`;

    if (seen.has(id)) return "edge_duplicate";

    seen.add(id);
  }

  return null;
}
