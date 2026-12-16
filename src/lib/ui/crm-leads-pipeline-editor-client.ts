/**
 * The browser half of the pipeline / revision editor (Issue #1670). Shared by
 * `/admin/crm-leads/settings/pipelines/new` and `.../{id}/revision`, so the two
 * scripts share one chunk on the measured client budget.
 *
 * It reads the rows of the form, builds the body with the pure functions of
 * `crm-leads-pipeline-editor.ts`, and sends it through the one mutation client
 * with an `Idempotency-Key`. Revising also sends the `expectedVersion` the page
 * was rendered with. The text it shows was translated by the server and handed
 * down in `data-messages` (a client script cannot translate).
 */
import {
  field,
  holdForNavigation,
  lockElement,
  messageBox,
  onSubmit,
  sendJsonRequest
} from "./admin-form-client";
import { createIdempotencyKeySource } from "./admin-idempotency-key";
import {
  buildDefinition,
  chosenStageMigrations,
  firstProblem,
  PIPELINE_CODE_PATTERN,
  removedStageKeys,
  suggestStageKey,
  type EditorEdge,
  type EditorStage
} from "./crm-leads-pipeline-editor";
import { failureText, readMessages } from "./crm-leads-write-client";

const SETTINGS_PATH = "/admin/crm-leads/settings";
const PIPELINE_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function all<T extends Element>(root: ParentNode, selector: string): T[] {
  return Array.from(root.querySelectorAll<T>(selector));
}

function stageRows(): HTMLElement[] {
  return all<HTMLElement>(document, "[data-stage-row]");
}

function readStages(): EditorStage[] {
  return stageRows().map((row) => ({
    key: row.querySelector<HTMLInputElement>("[data-stage-key]")!.value.trim(),
    name: row
      .querySelector<HTMLInputElement>("[data-stage-name]")!
      .value.trim(),
    category: row.querySelector<HTMLSelectElement>("[data-stage-category]")!
      .value
  }));
}

function readInitial(): string {
  const checked = document.querySelector<HTMLInputElement>(
    "[data-stage-initial]:checked"
  );

  return (
    checked
      ?.closest("[data-stage-row]")
      ?.querySelector<HTMLInputElement>("[data-stage-key]")
      ?.value.trim() ?? ""
  );
}

function readEdges(): EditorEdge[] {
  return all<HTMLElement>(document, "[data-edge-row]").map((row) => ({
    from: row.querySelector<HTMLSelectElement>("[data-edge-from]")!.value,
    to: row.querySelector<HTMLSelectElement>("[data-edge-to]")!.value,
    guards: all<HTMLInputElement>(row, "[data-edge-guard]")
      .filter((box) => box.checked)
      .map((box) => box.dataset.edgeGuard as string)
  }));
}

/**
 * Rows cloned from a `<template>` get unique ids: every `__n__` inside an
 * attribute (id, name, for, aria-*) becomes a fresh suffix. The row is cloned
 * as DOM (`template.content`), never re-parsed from an HTML string, and the
 * suffix is random rather than a module-level counter, so the script keeps no
 * process-wide mutable state.
 */
function cloneRow(templateId: string): HTMLElement | null {
  const template = document.getElementById(templateId);

  if (!(template instanceof HTMLTemplateElement)) return null;

  const fragment = template.content.cloneNode(true) as DocumentFragment;
  const root = fragment.firstElementChild;

  if (!(root instanceof HTMLElement)) return null;

  // Uniqueness within one page only, not a secret.
  const suffix = `n${Math.random().toString(36).slice(2, 10)}`;

  for (const element of [root, ...root.querySelectorAll("*")]) {
    for (const { name, value } of Array.from(element.attributes)) {
      if (value.includes("__n__")) {
        element.setAttribute(name, value.replaceAll("__n__", suffix));
      }
    }
  }

  return root;
}

function option(value: string, label: string): HTMLOptionElement {
  const element = document.createElement("option");

  element.value = value;
  element.textContent = label;

  return element;
}

/** `data-blank-label` on a select adds a leading empty choice (a migration target is optional until the endpoint asks). */
function refreshSelect(select: HTMLSelectElement, stages: EditorStage[]): void {
  const previous = select.value;
  const blank = select.dataset.blankLabel;

  select.replaceChildren(
    ...(blank === undefined ? [] : [option("", blank)]),
    ...stages
      .filter((stage) => stage.key !== "")
      .map((stage) => option(stage.key, stage.name || stage.key))
  );

  select.value = stages.some((stage) => stage.key === previous)
    ? previous
    : blank === undefined
      ? (select.options[0]?.value ?? "")
      : "";
}

/** Keeps every key-dependent control in step with the stage rows. */
function syncDependents(): void {
  const stages = readStages();

  for (const row of stageRows()) {
    const key = row.querySelector<HTMLInputElement>("[data-stage-key]")!.value;
    const radio = row.querySelector<HTMLInputElement>("[data-stage-initial]");

    if (radio) radio.value = key.trim();
  }

  for (const select of all<HTMLSelectElement>(
    document,
    "[data-edge-from], [data-edge-to], [data-migration-target]"
  )) {
    refreshSelect(select, stages);
  }

  const previous = readPreviousKeys();
  const removed = removedStageKeys(previous, stages);

  for (const row of all<HTMLElement>(document, "[data-migration-row]")) {
    row.hidden = !removed.includes(row.dataset.stageKey ?? "");
  }

  const section = document.getElementById("crm-pipeline-migrations");

  if (section) section.hidden = removed.length === 0;
}

function readPreviousKeys(): string[] {
  try {
    const parsed: unknown = JSON.parse(
      document.getElementById("crm-pipeline-form")?.dataset.previousKeys ?? "[]"
    );

    return Array.isArray(parsed)
      ? parsed.filter((key): key is string => typeof key === "string")
      : [];
  } catch {
    return [];
  }
}

function readMigrationChoices(): Record<string, string> {
  const chosen: Record<string, string> = {};

  for (const row of all<HTMLElement>(document, "[data-migration-row]")) {
    const select = row.querySelector<HTMLSelectElement>(
      "[data-migration-target]"
    );

    if (select && !row.hidden)
      chosen[row.dataset.stageKey ?? ""] = select.value;
  }

  return chosen;
}

export function mountPipelineEditor(): void {
  const form = document.getElementById("crm-pipeline-form");

  if (!(form instanceof HTMLFormElement)) return;

  const mode = form.dataset.mode === "revise" ? "revise" : "create";
  const messages = readMessages("crm-pipeline-editor");
  const error = messageBox("crm-pipeline-error-box");
  const keyFor = createIdempotencyKeySource();

  form.addEventListener("input", (event) => {
    const target = event.target;

    if (!(target instanceof HTMLInputElement)) return;

    // A new stage's key follows its name until the person edits the key.
    if (target.hasAttribute("data-stage-name")) {
      const row = target.closest("[data-stage-row]");
      const key = row?.querySelector<HTMLInputElement>("[data-stage-key]");

      if (key && !key.readOnly && key.dataset.touched !== "true") {
        key.value = suggestStageKey(target.value);
      }
    }

    if (target.hasAttribute("data-stage-key")) target.dataset.touched = "true";

    syncDependents();
  });
  form.addEventListener("change", syncDependents);

  form.addEventListener("click", (event) => {
    const target = event.target;

    if (!(target instanceof HTMLElement)) return;

    const remove = target.closest("[data-remove-row]");

    if (remove) {
      const row = remove.closest("[data-stage-row], [data-edge-row]");
      const wasInitial = row?.querySelector<HTMLInputElement>(
        "[data-stage-initial]:checked"
      );

      row?.remove();

      if (wasInitial) {
        const first = document.querySelector<HTMLInputElement>(
          "[data-stage-initial]"
        );

        if (first) first.checked = true;
      }

      syncDependents();
      return;
    }

    if (target.closest("#crm-pipeline-add-stage")) {
      const row = cloneRow("crm-pipeline-stage-template");

      if (row) {
        document.getElementById("crm-pipeline-stages")?.append(row);

        if (document.querySelector("[data-stage-initial]:checked") === null) {
          row.querySelector<HTMLInputElement>("[data-stage-initial]")!.checked =
            true;
        }

        syncDependents();
        row.querySelector<HTMLInputElement>("[data-stage-name]")?.focus();
      }
    }

    if (target.closest("#crm-pipeline-add-edge")) {
      const row = cloneRow("crm-pipeline-edge-template");

      if (row) {
        document.getElementById("crm-pipeline-edges")?.append(row);
        syncDependents();
        row.querySelector<HTMLSelectElement>("[data-edge-from]")?.focus();
      }
    }
  });

  syncDependents();

  onSubmit("crm-pipeline-form", async ({ data, submit }) => {
    error.clear();

    const stages = readStages();
    const definition = buildDefinition({
      initialStageKey: readInitial(),
      stages,
      edges: readEdges()
    });
    const problem = firstProblem(definition);

    if (problem) {
      error.show(messages[`problem_${problem}`] ?? messages.fallback ?? "");
      return;
    }

    let url = "/api/v1/crm-leads/pipelines";
    let body: Record<string, unknown>;

    if (mode === "create") {
      const code = field(data, "code").trim();
      const name = field(data, "name").trim();

      if (!PIPELINE_CODE_PATTERN.test(code) || name === "") {
        error.show(messages.problem_header ?? messages.fallback ?? "");
        return;
      }

      body = {
        code,
        name,
        timeZone: field(data, "timeZone").trim() || "UTC",
        definition
      };
    } else {
      if (data.get("confirm") === null) {
        error.show(messages.CONFIRM_REQUIRED ?? "");
        return;
      }

      const removed = removedStageKeys(readPreviousKeys(), stages);
      const reason = field(data, "reason").trim();

      url = `/api/v1/crm-leads/pipelines/${form.dataset.pipelineId ?? ""}/revisions`;
      body = {
        expectedVersion: Number(form.dataset.version),
        definition,
        stageMigrations: chosenStageMigrations(removed, readMigrationChoices()),
        ...(reason ? { reason } : {})
      };
    }

    const unlock = submit ? lockElement(submit, messages.busy ?? "") : () => {};
    const result = await sendJsonRequest("POST", url, body, {
      "Idempotency-Key": keyFor({ url, body })
    });
    const created = result.payload?.data as { id?: string } | undefined;

    if (result.ok) {
      const id =
        mode === "create" ? created?.id : (form.dataset.pipelineId ?? "");

      holdForNavigation();
      window.location.assign(
        typeof id === "string" && PIPELINE_ID.test(id)
          ? `${SETTINGS_PATH}?pipeline=${id}`
          : SETTINGS_PATH
      );
      return;
    }

    let text = failureText(messages, result.errorCode);

    // The stage keys the endpoint names are stage keys of this pipeline, never
    // a lead: name them and open their migration rows.
    const details = result.payload?.error?.details as
      { stageKeys?: unknown } | undefined;
    const named = Array.isArray(details?.stageKeys)
      ? details.stageKeys.filter(
          (key): key is string => typeof key === "string"
        )
      : [];

    if (named.length > 0) {
      text = `${text} ${named.join(", ")}`;

      for (const row of all<HTMLElement>(document, "[data-migration-row]")) {
        row.toggleAttribute(
          "data-required",
          named.includes(row.dataset.stageKey ?? "")
        );
      }
    }

    error.show(text);
    unlock();
  });
}
