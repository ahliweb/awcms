/**
 * The browser half of `PortableTextEditor.astro` (ADR-0100, Issue #589), shared
 * by `/admin/blog` and `/admin/blog-pages` (Issue #2424). The conversion itself
 * is pure and lives in `portable-text-editor.ts`.
 */
import type { ApiFieldError, OwnRefusal } from "./admin-field-errors-client";
import { confirmAction } from "./confirm-dialog-client";
import { buildBlockFromEditable, nextEditorKey } from "./portable-text-editor";
import {
  describeBodyRefusals,
  readBodyRefusals,
  type BodyRefusalMessages
} from "./portable-text-refusals";

type Block = ReturnType<typeof buildBlockFromEditable>;

/**
 * Paste is inserted as PLAIN TEXT, deliberately.
 *
 * It is the single decision that removes this editor's hardest security
 * question. The editable region then only ever contains tags this page
 * created through the toolbar, so the serializer never has to reason about
 * what a browser produced from somebody's Word document. It is also the
 * better editorial outcome: pasted markup is a newsroom problem in its own
 * right, and the copy that survives is the copy the author meant.
 */
function interceptPaste(root: HTMLElement): void {
  root.addEventListener("paste", (event) => {
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    event.preventDefault();
    document.execCommand("insertText", false, clipboard.getData("text/plain"));
  });
}

function readMarkDefs(row: HTMLElement): Block["markDefs"] {
  try {
    return JSON.parse(row.dataset.markdefs || "[]");
  } catch {
    return [];
  }
}

/** Adds an empty text block after `after`, or at the end. */
function addRow(root: HTMLElement, after?: HTMLElement): HTMLElement | null {
  const row = root
    .querySelector("template")
    ?.content.firstElementChild?.cloneNode(true) as HTMLElement | undefined;
  if (!row) return null;
  row.dataset.key = freshKey(root, "b");
  if (after) after.after(row);
  else root.querySelector(".pt-rows")?.append(row);
  return row;
}

/**
 * Enter starts a new block with what stands behind the caret: a block IS the
 * paragraph. The browser would put a `<div>` into the block instead, and on
 * save the two lines became one. Shift+Enter stays a line break of the browser.
 */
function splitOnEnter(root: HTMLElement): void {
  root.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    // Safari ends a composition with an Enter that only this code tells apart.
    if (event.keyCode === 229) return;
    const block = (event.target as HTMLElement).closest<HTMLElement>(
      ".pt-block"
    );
    const row = block?.closest<HTMLElement>(".pt-row");
    const selection = window.getSelection();
    if (!block || !row || !selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    // A range that reaches into another row would move that row as well.
    if (!block.contains(range.commonAncestorContainer)) return;
    event.preventDefault();

    range.deleteContents();
    range.setEnd(block, block.childNodes.length);
    const rest = range.extractContents();

    const added = addRow(root, row);
    const target = added?.querySelector<HTMLElement>(".pt-block");
    if (!added || !target) {
      block.append(rest);
      return;
    }
    // What follows a heading is a paragraph, unless the heading was cut in two.
    if (rest.textContent) added.dataset.style = row.dataset.style;
    added.dataset.list = row.dataset.list;
    if (row.dataset.level) added.dataset.level = row.dataset.level;
    added.dataset.markdefs = row.dataset.markdefs;
    target.append(rest);
    target.focus();
    selection.collapse(target, 0);
  });
}

/** Skips the keys that are in use: a stored body can hold `b1` or `k1` already. */
function freshKey(root: HTMLElement, prefix: string): string {
  const used = new Set<string | undefined>();
  for (const row of root.querySelectorAll<HTMLElement>(".pt-row")) {
    used.add(row.dataset.key);
    for (const def of readMarkDefs(row)) used.add(def._key);
  }

  let key = nextEditorKey(prefix);
  while (used.has(key)) key = nextEditorKey(prefix);
  return key;
}

function wrapSelection(open: string, close: string): void {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return;
  // `insertHTML` with the selection's own TEXT, escaped — never its HTML.
  // Re-inserting the selected markup is how a nested tag soup appears after
  // three clicks, and how anything the parser does not know gets duplicated.
  const escaped = selection
    .toString()
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  document.execCommand("insertHTML", false, `${open}${escaped}${close}`);
}

/**
 * The "Remove" button of a gallery or video card. Nothing is stored until the
 * form is saved. The focus goes to the block that took the place of the card,
 * else the one before it, else "Add block".
 */
function removeCards(root: HTMLElement): void {
  const status = root.querySelector<HTMLElement>(".pt-status");

  for (const button of root.querySelectorAll<HTMLElement>(".pt-remove")) {
    button.addEventListener("click", async () => {
      const row = button.closest<HTMLElement>(".pt-row");
      if (!row || !(await confirmAction(button.dataset.confirm ?? ""))) return;

      const near = (row.nextElementSibling ??
        row.previousElementSibling) as HTMLElement | null;
      row.remove();
      (
        near?.querySelector<HTMLElement>(".pt-block, .pt-remove") ??
        root.querySelector<HTMLElement>(".pt-add")
      )?.focus();
      if (status) status.textContent = button.dataset.removed ?? "";
    });
  }
}

export type PortableTextEditorHandle = {
  /** The changed body, or `null` while nothing was changed. */
  read: () => unknown[] | null;
  /**
   * The translated sentence for a refused body, with the refused rows marked,
   * and the errors that are not about the body; `null` when the refusal names
   * nothing in the body.
   */
  explain: (fieldErrors: readonly ApiFieldError[]) => OwnRefusal | null;
};

/**
 * Wires the editor and answers how to read it: the body as a Portable Text
 * document, or `null` while it still holds what the screen was loaded with.
 *
 * `null` means "do not send the body". A save of the title then cannot be
 * refused for something in the body that the author never touched, and it
 * leaves the stored body exactly as it is.
 */
export function wirePortableTextEditor(
  root: HTMLElement
): PortableTextEditorHandle {
  const loaded = JSON.stringify(readDocument(root));
  /** The row behind each node of the body that was read last. */
  let sent: HTMLElement[] = [];
  /** Where the author was last: a toolbar control takes the focus away. */
  let last: { block: HTMLElement; range: Range } | null = null;

  interceptPaste(root);
  splitOnEnter(root);
  removeCards(root);

  root.addEventListener("focusout", (event) => {
    const block = (event.target as HTMLElement).closest<HTMLElement>(
      ".pt-block"
    );
    const selection = window.getSelection();
    if (block && selection?.rangeCount && block.contains(selection.anchorNode))
      last = { block, range: selection.getRangeAt(0).cloneRange() };
  });

  function activeRow(): HTMLElement | null {
    const node = window.getSelection()?.anchorNode ?? null;
    const element = node instanceof HTMLElement ? node : node?.parentElement;
    const block = element?.closest<HTMLElement>(".pt-block");
    const current = block && root.contains(block) ? block : last?.block;
    return current?.closest<HTMLElement>(".pt-row") ?? null;
  }

  /**
   * Runs a toolbar action with the pointer and with the keyboard.
   *
   * `mousedown`, not `click`, for the pointer: clicking a button blurs the
   * editable and collapses the selection before a click handler ever runs. The
   * keyboard sends a `click` with `detail` 0 and has moved the focus to the
   * button, so the author's place is restored first.
   */
  function onTool(selector: string, run: (button: HTMLElement) => void): void {
    for (const button of root.querySelectorAll<HTMLElement>(selector)) {
      button.addEventListener("mousedown", (event) => {
        event.preventDefault();
        run(button);
      });
      button.addEventListener("click", (event) => {
        if (event.detail !== 0 || !last) return;
        const { block, range } = last;
        block.focus();
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        run(button);
      });
    }
  }

  onTool(".pt-mark", (button) => {
    const mark = button.dataset.mark;
    if (mark === "strong") document.execCommand("bold");
    else if (mark === "em") document.execCommand("italic");
    else if (mark === "code") wrapSelection("<code>", "</code>");
  });

  onTool(".pt-link", () => {
    const row = activeRow();
    if (!row) return;

    const href = window.prompt(root.dataset.msgLink);
    if (!href) return;

    const key = freshKey(root, "k");
    row.dataset.markdefs = JSON.stringify([
      ...readMarkDefs(row),
      { _type: "link", _key: key, href }
    ]);
    wrapSelection(`<a data-mark="${key}">`, "</a>");
  });

  onTool(".pt-unlink", () => document.execCommand("unlink"));

  root
    .querySelector<HTMLSelectElement>(".pt-style")
    ?.addEventListener("change", (event) => {
      const row = activeRow();
      if (!row) return;
      row.dataset.style = (event.target as HTMLSelectElement).value;
    });

  onTool(".pt-list", (button) => {
    const row = activeRow();
    if (!row) return;
    const wanted = button.dataset.list ?? "";
    // Second click on the same kind clears it, so a list can be undone
    // without reaching for a different control.
    row.dataset.list = row.dataset.list === wanted ? "" : wanted;
  });

  root
    .querySelector(".pt-add")
    ?.addEventListener("click", () =>
      addRow(root)?.querySelector<HTMLElement>(".pt-block")?.focus()
    );

  function markRefused(rows: ReadonlySet<HTMLElement>): void {
    for (const row of root.querySelectorAll<HTMLElement>(".pt-row")) {
      row.classList.toggle("pt-row--refused", rows.has(row));
    }
  }

  return {
    read() {
      markRefused(new Set());
      sent = [];
      const current = readDocument(root, sent);
      return JSON.stringify(current) === loaded ? null : current;
    },
    explain(fieldErrors) {
      const refusals = readBodyRefusals(fieldErrors);
      if (refusals.length === 0) return null;

      const all = [...root.querySelectorAll<HTMLElement>(".pt-row")];
      const messages = JSON.parse(
        root.dataset.refusals ?? "{}"
      ) as BodyRefusalMessages;
      const refused = new Set<HTMLElement>();
      const text = describeBodyRefusals(refusals, messages, (blockIndex) => {
        const row = sent[blockIndex];
        if (!row) return null;
        refused.add(row);
        return {
          position: all.indexOf(row) + 1,
          name: row.querySelector(".pt-opaque-label")?.textContent?.trim()
        };
      });
      markRefused(refused);

      return {
        text,
        rest: fieldErrors.filter(
          (error) => readBodyRefusals([error]).length === 0
        )
      };
    }
  };
}

/**
 * Reads the rows back into a Portable Text document.
 *
 * Opaque rows are parsed straight out of `data-opaque` and pushed unchanged.
 * That is the whole point of Issue #589: the previous editor refused to open
 * a post containing a gallery because it could only write paragraphs.
 */
function readDocument(root: HTMLElement, rows?: HTMLElement[]): unknown[] {
  const out: unknown[] = [];

  for (const row of root.querySelectorAll<HTMLElement>(".pt-row")) {
    const opaque = row.dataset.opaque;
    if (opaque) {
      try {
        out.push(JSON.parse(opaque));
        rows?.push(row);
      } catch {
        // A card whose payload will not parse is DROPPED rather than sent as
        // a broken node — but only after this branch has been reached, which
        // cannot happen for markup this page rendered itself.
      }
      continue;
    }

    const block = row.querySelector<HTMLElement>(".pt-block");
    if (!block) continue;

    // Written back, so that a second read answers the same key.
    row.dataset.key ||= freshKey(root, "b");
    const built = buildBlockFromEditable(
      row.dataset.key,
      block.innerHTML.trim(),
      (row.dataset.style || "normal") as Block["style"],
      (row.dataset.list || undefined) as Block["listItem"],
      readMarkDefs(row)
    );
    // The depth of a nested list item has no control here, so it is kept.
    if (built.listItem && row.dataset.level)
      built.level = Number(row.dataset.level);

    // A block whose every span is empty contributes nothing to the article
    // and would render as a stray empty paragraph.
    if (built.children.every((child) => child.text.trim() === "")) continue;

    out.push(built);
    rows?.push(row);
  }

  return out;
}
