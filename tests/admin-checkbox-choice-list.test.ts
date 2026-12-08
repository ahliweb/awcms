/**
 * Issue #1724: roles (`/admin/invitations`) and permissions
 * (`/admin/machine-credentials`) are chosen from a checkbox choice list, not a
 * `<select multiple>`.
 *
 * Two halves, both pure (no database, no browser):
 *
 * 1. SOURCE CONTRACT. The two screens use `CheckboxChoiceList`, carry no
 *    `multiple` select, and read the values with `FormData.getAll`, so the
 *    request body is still an array of ids. The component is a fieldset with a
 *    legend and one labelled checkbox per option.
 * 2. BEHAVIOUR of `checkbox-choice-list-client.ts` against a minimal DOM
 *    stand-in: the filter hides rows (and empty groups) without unticking
 *    anything, and `requireChoice` reports "none ticked" and passes otherwise.
 */
import { readFile } from "node:fs/promises";

import { describe, expect, test } from "bun:test";

import {
  initChoiceLists,
  requireChoice
} from "../src/lib/ui/checkbox-choice-list-client";

const read = (path: string) => readFile(path, "utf8");

describe("source contract: the two screens use the choice list", () => {
  test("neither screen renders a multi-select", async () => {
    for (const path of [
      "src/pages/admin/invitations.astro",
      "src/pages/admin/machine-credentials.astro"
    ]) {
      const page = await read(path);
      // Markup only: a `<select multiple>` mentioned in a comment is fine.
      expect(page).not.toMatch(/^\s*<select\b[^>]*\smultiple\b/m);
      expect(page).not.toMatch(/^\s*multiple\s*$/m);
      expect(page).not.toContain("selectedOptions");
      expect(page).toContain("<CheckboxChoiceList");
    }
  });

  test("the submitted shape is still an array of ids, read with getAll", async () => {
    const invitations = await read("src/pages/admin/invitations.astro");
    const credentials = await read("src/pages/admin/machine-credentials.astro");

    expect(invitations).toContain('name="roleIds"');
    expect(invitations).toContain('data.getAll("roleIds")');
    expect(credentials).toContain('name="allowedPermissionKeys"');
    expect(credentials).toContain('data.getAll("allowedPermissionKeys")');
  });

  test("permissions are required and the page checks it before posting", async () => {
    const credentials = await read("src/pages/admin/machine-credentials.astro");

    expect(credentials).toMatch(/<CheckboxChoiceList[\s\S]*?\brequired\b/);
    expect(credentials).toContain(
      'requireChoice("issue-credential-keys-list")'
    );
  });

  test("the component is a fieldset + legend with a label per checkbox", async () => {
    const component = await read("src/components/CheckboxChoiceList.astro");

    expect(component).toContain("<fieldset");
    expect(component).toContain("<legend>{legend}</legend>");
    expect(component).toContain('type="checkbox"');
    // The checkbox is INSIDE its <label>, so the whole row is the click target
    // and the accessible name is the row text.
    expect(component).toMatch(/<label[\s\S]*?<input[\s\S]*?type="checkbox"/);
    expect(component).toContain("data-choice-name={name}");
    expect(component).toContain("searchThreshold = 8");
    // The filter has an accessible name and announces how many rows remain.
    expect(component).toContain('aria-label={t("Filter the list")}');
    expect(component).toContain('role="status"');
  });

  test("every string the component and the pages added is in both catalogues", async () => {
    for (const locale of ["en", "id"]) {
      const po = await read(`locales/${locale}.po`);
      for (const msgid of [
        "Filter the list",
        "{shown} of {total} shown",
        "Choose at least one permission."
      ]) {
        expect(po).toContain(`msgid "${msgid}"`);
      }
    }
  });
});

// --- a minimal DOM stand-in ------------------------------------------------

class El {
  dataset: Record<string, string> = {};
  hidden = false;
  checked = false;
  textContent = "";
  focused = false;
  parent: El | null = null;
  children: El[] = [];
  listeners: Record<string, ((event: unknown) => void)[]> = {};

  constructor(
    public kind: string,
    dataset: Record<string, string> = {}
  ) {
    this.dataset = dataset;
  }

  add(child: El): El {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  all(): El[] {
    return this.children.flatMap((child) => [child, ...child.all()]);
  }

  querySelectorAll(selector: string): El[] {
    return this.all().filter((el) => el.matches(selector));
  }

  querySelector(selector: string): El | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  matches(selector: string): boolean {
    if (selector === 'input[type="checkbox"]') return this.kind === "checkbox";
    if (selector === "[data-choice-item]") return this.kind === "item";
    if (selector === "[data-choice-group]") return this.kind === "group";
    if (selector === "[data-choice-status]") return this.kind === "status";
    if (selector === "[data-choice-filter]") return this.kind === "filter";
    if (selector === "[data-choice-list]") return this.kind === "list";
    throw new Error(`stand-in does not know ${selector}`);
  }

  closest(selector: string): El | null {
    if (selector !== "[hidden]") throw new Error(selector);
    for (let el: El | null = this; el; el = el.parent) if (el.hidden) return el;
    return null;
  }

  addEventListener(type: string, fn: (event: unknown) => void): void {
    (this.listeners[type] ??= []).push(fn);
  }

  fire(type: string, event: unknown = {}): void {
    for (const fn of this.listeners[type] ?? []) fn(event);
  }

  focus(): void {
    this.focused = true;
  }
}

function build(): {
  root: El;
  list: El;
  filter: El;
  status: El;
  groups: El[];
  boxes: Record<string, El>;
  rows: Record<string, El>;
} {
  const root = new El("root");
  const list = root.add(
    new El("list", {
      statusTemplate: "{shown} of {total} shown",
      requiredMessage: "Choose at least one permission."
    })
  );
  const filter = list.add(new El("filter"));
  filter.value = "";
  const status = list.add(new El("status"));
  const groups: El[] = [];
  const boxes: Record<string, El> = {};
  const rows: Record<string, El> = {};

  for (const [group, keys] of [
    ["access", ["access.read", "access.assign"]],
    ["blog", ["blog.read"]]
  ] as const) {
    const g = list.add(new El("group"));
    groups.push(g);
    for (const key of keys) {
      const row = g.add(
        new El("item", { search: `${group} ${key}`.toLowerCase() })
      );
      rows[key] = row;
      boxes[key] = row.add(new El("checkbox"));
    }
  }

  return { root, list, filter, status, groups, boxes, rows };
}

// `value` is a real property on an <input>; the stand-in grows it here.
declare module "bun:test" {}
interface El {
  value: string;
}

function typeInto(filter: El, text: string): void {
  filter.value = text;
  filter.fire("input");
}

describe("behaviour: the filter", () => {
  test("hides non-matching rows, keeps matches, and reports the count", () => {
    const { root, filter, status, rows, groups } = build();
    initChoiceLists(root as unknown as ParentNode);

    expect(status.textContent).toBe("3 of 3 shown");

    typeInto(filter, "ASSIGN");
    expect(rows["access.assign"]?.hidden).toBe(false);
    expect(rows["access.read"]?.hidden).toBe(true);
    expect(rows["blog.read"]?.hidden).toBe(true);
    expect(status.textContent).toBe("1 of 3 shown");

    // The `blog` group has no visible row left, so its legend goes too.
    expect(groups[0]?.hidden).toBe(false);
    expect(groups[1]?.hidden).toBe(true);

    typeInto(filter, "");
    expect(rows["blog.read"]?.hidden).toBe(false);
    expect(groups[1]?.hidden).toBe(false);
    expect(status.textContent).toBe("3 of 3 shown");
  });

  test("filtering never unticks a box", () => {
    const { root, filter, boxes } = build();
    initChoiceLists(root as unknown as ParentNode);
    (boxes["blog.read"] as El).checked = true;

    typeInto(filter, "access");
    expect((boxes["blog.read"] as El).checked).toBe(true);
  });

  test("Enter in the filter does not submit the form", () => {
    const { root, filter } = build();
    initChoiceLists(root as unknown as ParentNode);

    let prevented = false;
    filter.fire("keydown", {
      key: "Enter",
      preventDefault: () => (prevented = true)
    });
    expect(prevented).toBe(true);
  });
});

describe("behaviour: requireChoice", () => {
  function withDocument(list: El, run: () => void): void {
    const g = globalThis as unknown as { document?: unknown };
    const before = g.document;
    list.dataset.requiredMessage ??= "";
    g.document = {
      getElementById: (id: string) => (id === "keys-list" ? list : null)
    };
    try {
      run();
    } finally {
      g.document = before;
    }
  }

  test("returns the message and focuses the first visible box when none is ticked", () => {
    const { list, boxes, rows } = build();
    rows["access.read"]!.hidden = true;

    withDocument(list, () => {
      expect(requireChoice("keys-list")).toBe(
        "Choose at least one permission."
      );
    });
    expect((boxes["access.read"] as El).focused).toBe(false);
    expect((boxes["access.assign"] as El).focused).toBe(true);
  });

  test("returns null once any box is ticked, even a filtered-out one", () => {
    const { list, boxes, rows } = build();
    rows["blog.read"]!.hidden = true;
    (boxes["blog.read"] as El).checked = true;

    withDocument(list, () => {
      expect(requireChoice("keys-list")).toBeNull();
    });
  });

  test("returns null for a list that is not required", () => {
    const { list } = build();
    delete list.dataset.requiredMessage;

    withDocument(list, () => {
      expect(requireChoice("keys-list")).toBeNull();
    });
  });
});
