/**
 * Client half of `src/components/CheckboxChoiceList.astro` (Issue #1724).
 *
 * Two jobs, both optional on top of plain checkboxes that already submit:
 *
 * 1. {@link initChoiceLists} wires the filter field (only rendered for long
 *    lists). Filtering HIDES rows with the `hidden` attribute; it never
 *    unticks anything, so a ticked row that is filtered out is still submitted.
 * 2. {@link requireChoice} answers "did the person pick at least one?" for a
 *    list rendered with `required` — a checkbox group has no native `required`.
 *
 * The values themselves are read with `FormData.getAll(name)` by the page, so
 * the request body stays an array of ids exactly as it was with
 * `<select multiple>`.
 */

function items(list: Element): HTMLElement[] {
  return [...list.querySelectorAll<HTMLElement>("[data-choice-item]")];
}

function applyFilter(list: Element, query: string): void {
  const needle = query.trim().toLowerCase();
  const rows = items(list);
  let shown = 0;

  for (const row of rows) {
    const match = needle === "" || (row.dataset.search ?? "").includes(needle);
    row.hidden = !match;
    if (match) shown += 1;
  }

  // A group whose rows are all hidden would leave a bare legend behind.
  for (const group of list.querySelectorAll<HTMLElement>(
    "[data-choice-group]"
  )) {
    group.hidden = !items(group).some((row) => !row.hidden);
  }

  const status = list.querySelector<HTMLElement>("[data-choice-status]");
  const template = (list as HTMLElement).dataset.statusTemplate ?? "";
  if (status && template) {
    status.textContent = template
      .replace("{shown}", String(shown))
      .replace("{total}", String(rows.length));
  }
}

/** Wires every filter field under `root`. Safe to call on a page with none. */
export function initChoiceLists(root: ParentNode = document): void {
  for (const list of root.querySelectorAll("[data-choice-list]")) {
    const filter = list.querySelector<HTMLInputElement>("[data-choice-filter]");
    if (!filter) continue;

    filter.addEventListener("input", () => applyFilter(list, filter.value));
    // Enter in the filter must not submit the surrounding form.
    filter.addEventListener("keydown", (event) => {
      if (event.key === "Enter") event.preventDefault();
    });
    applyFilter(list, filter.value);
  }
}

/**
 * `null` when the list is satisfied (or is not `required`); otherwise the
 * already-translated message to show, after moving focus to the first row the
 * person can see so a keyboard or screen-reader user lands where the fix is.
 */
export function requireChoice(listId: string): string | null {
  const list = document.getElementById(listId);
  const message = (list as HTMLElement | null)?.dataset.requiredMessage;
  if (!list || !message) return null;

  const boxes = [
    ...list.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
  ];
  if (boxes.some((box) => box.checked)) return null;

  boxes.find((box) => !box.closest("[hidden]"))?.focus();
  return message;
}
