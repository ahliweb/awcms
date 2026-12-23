/**
 * Sidebar tools of the admin shell (Issue #1780, amends ADR-0120): a menu
 * filter, "Show all" and "Collapse all", and the folds a person CLOSED,
 * remembered per browser.
 *
 * ## Progressive enhancement
 *
 * The tools are rendered `hidden` by `AdminLayout.astro` and revealed only
 * here. Without this script the sidebar is exactly the `<details>` menu
 * ADR-0120 describes, every fold open.
 *
 * ## What is remembered, and why it is safe (ADR-0120 amendment)
 *
 * ADR-0120 refused to persist the folds because a remembered-collapsed section
 * hides screens from someone who does not know it collapses. The owner's
 * decision of 7 December 2026 allows it under four conditions, all enforced
 * here and in the pure helpers below:
 *
 *   - ONLY CLOSED folds are stored, so a section that appears later starts
 *     open, and a person who never closes anything stores nothing;
 *   - the fold holding the current page ALWAYS opens, whatever was stored, so a
 *     remembered fold never hides the screen in use;
 *   - while the filter has text every fold is open, and that is not a choice
 *     worth remembering, so nothing is stored then;
 *   - the value lives in this browser's `localStorage` under one versioned key.
 *     It never goes to the server, is never shared state, and holds menu keys
 *     only: no identity, no tenant, no personal data.
 *
 * Storage may be absent or throw (private window, blocked site data): every
 * read and write is guarded, and the menu then simply starts open.
 *
 * ## What the filter does not do
 *
 * It only hides links that are already rendered. Which links exist was decided
 * on the server from the caller's permissions, so the filter can never show
 * more than the menu does. Navigation stays server-side authorization's
 * business, never this file's.
 *
 * The pure helpers carry the rules and are unit-tested
 * (`tests/admin-sidebar-tools.test.ts`); `initAdminSidebarTools` only wires
 * them to the DOM.
 */

import { typingAnnouncer } from "./typing-announcer";

/** `localStorage` key of the closed folds. Bump the suffix if the shape changes. */
export const SIDEBAR_FOLDS_STORAGE_KEY = "awcms:admin-sidebar:closed:v1";

/** Upper bound on remembered keys, so a corrupted value cannot grow without end. */
export const MAX_REMEMBERED_FOLDS = 200;

const MAX_FOLD_KEY_LENGTH = 300;

/** Lower-case, accent-free, single-spaced text for matching. */
export function normaliseMenuText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Does a link match the query? Every word of the query must occur in the
 * link's own label or in the headings of the folds that hold it, so a section
 * name finds every link under it.
 */
export function menuItemMatches(
  query: string,
  label: string,
  groupLabels: readonly string[] = []
): boolean {
  const words = normaliseMenuText(query).split(" ").filter(Boolean);

  if (words.length === 0) {
    return true;
  }

  const haystack = normaliseMenuText([label, ...groupLabels].join(" "));

  return words.every((word) => haystack.includes(word));
}

/** Parse the stored value; anything that is not a list of short strings reads as "nothing closed". */
export function parseClosedFolds(raw: string | null): Set<string> {
  if (!raw) {
    return new Set();
  }

  try {
    const value: unknown = JSON.parse(raw);

    if (!Array.isArray(value)) {
      return new Set();
    }

    return new Set(
      value
        .filter(
          (key): key is string =>
            typeof key === "string" &&
            key.length > 0 &&
            key.length <= MAX_FOLD_KEY_LENGTH
        )
        .slice(0, MAX_REMEMBERED_FOLDS)
    );
  } catch {
    return new Set();
  }
}

/** Serialise the closed keys, sorted so an unchanged state writes the same text. */
export function serialiseClosedFolds(closed: Iterable<string>): string {
  return JSON.stringify([...closed].sort().slice(0, MAX_REMEMBERED_FOLDS));
}

/**
 * Should a fold start open on this page? Open unless the person closed it —
 * and ALWAYS open when it holds the current page.
 */
export function foldStartsOpen(
  closed: ReadonlySet<string>,
  key: string | undefined,
  holdsCurrentPage: boolean
): boolean {
  if (holdsCurrentPage) {
    return true;
  }

  return key === undefined || !closed.has(key);
}

/** The closed set after a person opens or closes one fold. Returns a new set. */
export function recordFoldState(
  closed: ReadonlySet<string>,
  key: string,
  open: boolean
): Set<string> {
  const next = new Set(closed);

  if (open) {
    next.delete(key);
  } else {
    next.add(key);
  }

  return next;
}

/** The state "Collapse all" and "Show all" give one fold; the current page's fold never closes. */
export function foldStateAfterBulk(
  open: boolean,
  holdsCurrentPage: boolean
): boolean {
  return open || holdsCurrentPage;
}

function readClosedFolds(): Set<string> {
  try {
    return parseClosedFolds(
      window.localStorage.getItem(SIDEBAR_FOLDS_STORAGE_KEY)
    );
  } catch {
    return new Set();
  }
}

function writeClosedFolds(closed: ReadonlySet<string>): void {
  try {
    window.localStorage.setItem(
      SIDEBAR_FOLDS_STORAGE_KEY,
      serialiseClosedFolds(closed)
    );
  } catch {
    // Storage unavailable: the fold still works on this page.
  }
}

const COLLAPSIBLE =
  "details.admin-sidebar-group, details.admin-sidebar-subgroup";

function textOf(element: Element | null | undefined): string {
  return element?.textContent ?? "";
}

type Item = { li: HTMLElement; label: string; groups: string[] };

export function initAdminSidebarTools(root: Document = document): void {
  const tools = root.querySelector<HTMLElement>("[data-sidebar-tools]");
  const nav = root.querySelector<HTMLElement>("[data-sidebar-nav]");

  if (!tools || !nav) {
    return;
  }

  const input = tools.querySelector<HTMLInputElement>("[data-sidebar-filter]");
  const expand = tools.querySelector<HTMLButtonElement>(
    "[data-sidebar-expand]"
  );
  const collapse = tools.querySelector<HTMLButtonElement>(
    "[data-sidebar-collapse]"
  );
  const empty = tools.querySelector<HTMLElement>("[data-sidebar-empty]");
  const announce = typingAnnouncer(
    root.querySelector<HTMLElement>("#admin-sidebar-status")
  );
  const folds = Array.from(
    nav.querySelectorAll<HTMLDetailsElement>(COLLAPSIBLE)
  );
  const holdsCurrent = (details: HTMLDetailsElement) =>
    details.querySelector('a[aria-current="page"]') !== null;

  const items: Item[] = Array.from(
    nav.querySelectorAll<HTMLAnchorElement>(".admin-sidebar-links a")
  ).flatMap((link) => {
    const li = link.closest("li");

    if (!li) {
      return [];
    }

    const module = link.closest(".admin-sidebar-module");
    const type = link.closest(".admin-sidebar-group");

    return [
      {
        li,
        label:
          textOf(link.querySelector(".admin-sidebar-link-label")) ||
          textOf(link),
        groups: [
          textOf(
            module?.querySelector(
              ".admin-sidebar-subgroup-label-text, .admin-sidebar-module-label"
            )
          ),
          textOf(type?.querySelector(".admin-sidebar-group-label-text"))
        ]
      }
    ];
  });

  // Keys this page does not render are kept, so a fold closed on a screen with
  // more sections survives a page with fewer.
  let closed = readClosedFolds();
  let filtering = false;

  for (const details of folds) {
    details.open = foldStartsOpen(
      closed,
      details.dataset.sidebarKey,
      holdsCurrent(details)
    );
  }

  // Programmatic `open` changes fire `toggle` too (asynchronously), so the
  // handler is the single place that records a state, and it records nothing
  // while the filter is forcing every fold open.
  for (const details of folds) {
    details.addEventListener("toggle", () => {
      const key = details.dataset.sidebarKey;

      if (filtering || !key) {
        return;
      }

      closed = recordFoldState(closed, key, details.open);
      writeClosedFolds(closed);
    });
  }

  // The open/closed state the person chose, restored when the filter empties.
  let savedOpen: boolean[] | null = null;

  const setAll = (open: boolean) => {
    for (const details of folds) {
      details.open = foldStateAfterBulk(open, holdsCurrent(details));
    }
  };

  const applyFilter = () => {
    const query = input?.value ?? "";
    const active = normaliseMenuText(query) !== "";

    if (active && savedOpen === null) {
      savedOpen = folds.map((details) => details.open);
    }

    let shown = 0;

    for (const item of items) {
      const match = menuItemMatches(query, item.label, item.groups);

      item.li.hidden = !match;
      shown += match ? 1 : 0;
    }

    // A module block or a whole type with nothing left to show goes too.
    for (const container of Array.from(
      nav.querySelectorAll<HTMLElement>(
        ".admin-sidebar-module, .admin-sidebar-groups > li"
      )
    )) {
      container.hidden = !Array.from(
        container.querySelectorAll<HTMLElement>(".admin-sidebar-links > li")
      ).some((li) => !li.hidden);
    }

    if (active) {
      filtering = true;

      for (const details of folds) {
        details.open = true;
      }
    } else if (savedOpen !== null) {
      const restore = savedOpen;

      savedOpen = null;
      filtering = false;
      folds.forEach((details, index) => {
        details.open = restore[index] ?? true;
      });
    }

    if (empty) {
      empty.hidden = !active || shown > 0;
      announce(empty.hidden ? null : empty.textContent);
    }
  };

  input?.addEventListener("input", applyFilter);
  input?.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && input.value !== "") {
      event.preventDefault();
      input.value = "";
      applyFilter();
    }
  });

  const clearFilter = () => {
    if (input && input.value !== "") {
      input.value = "";
      applyFilter();
    }

    savedOpen = null;
    filtering = false;
  };

  expand?.addEventListener("click", () => {
    clearFilter();
    setAll(true);
  });
  collapse?.addEventListener("click", () => {
    clearFilter();
    setAll(false);
  });

  tools.hidden = false;
}
