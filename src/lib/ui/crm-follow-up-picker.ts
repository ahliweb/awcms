/**
 * Pure rules of the rule editor's pickers (Issue #1486): how a page of the
 * `rules/eligible-staff` or `rules/pipeline-options` endpoint becomes the
 * options of a `<select>`, and how the value the form already holds is kept
 * when the list does not (yet) contain it. No DOM, no network: unit-tested
 * without rendering.
 */

export type PickerKind = "staff" | "pipeline";

export type PickerOption = { value: string; label: string };

type StaffItem = { tenantUserId?: unknown; displayName?: unknown };
type PipelineItem = { id?: unknown; code?: unknown; name?: unknown };

/**
 * The options of one page. An item that is not the expected shape is dropped
 * (the endpoint is trusted, but a select never takes `undefined` as a value).
 * Labels are plain text, to be written with `textContent`, never as markup.
 */
export function pickerOptionsFrom(
  kind: PickerKind,
  items: readonly unknown[]
): PickerOption[] {
  const options: PickerOption[] = [];

  for (const item of items) {
    if (typeof item !== "object" || item === null) continue;

    if (kind === "staff") {
      const { tenantUserId, displayName } = item as StaffItem;

      if (typeof tenantUserId === "string" && typeof displayName === "string") {
        options.push({ value: tenantUserId, label: displayName });
      }
    } else {
      const { id, code, name } = item as PipelineItem;

      if (
        typeof id === "string" &&
        typeof code === "string" &&
        typeof name === "string"
      ) {
        options.push({ value: id, label: `${code} - ${name}` });
      }
    }
  }

  return options;
}

/**
 * Add `incoming` to `existing`, skipping a value already listed, so loading the
 * same person twice (a page boundary moved under a concurrent change) never
 * shows a duplicate.
 */
export function mergeOptions(
  existing: readonly PickerOption[],
  incoming: readonly PickerOption[]
): PickerOption[] {
  const seen = new Set(existing.map((option) => option.value));
  const merged = [...existing];

  for (const option of incoming) {
    if (seen.has(option.value)) continue;

    seen.add(option.value);
    merged.push(option);
  }

  return merged;
}

/**
 * The `current` value the form already holds (a saved rule's person or
 * pipeline) as a listed option. When the list has it, nothing is added; when it
 * does not (the person is no longer eligible, or sits on a later page), it is
 * kept under `fallbackLabel` so saving the form never drops it silently.
 */
export function keepCurrent(
  options: readonly PickerOption[],
  current: string,
  fallbackLabel: string
): PickerOption[] {
  if (current === "" || options.some((option) => option.value === current)) {
    return [...options];
  }

  return [{ value: current, label: fallbackLabel }, ...options];
}

/** A cursor-bearing query string; blank cursor means the first page. */
export function pageQuery(cursor: string | null): string {
  return cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
}
