/**
 * Client half of `RowIconActions.astro` (ADR-0211): turns the text buttons of a
 * row into icon buttons and shows their words in ONE shared tooltip.
 *
 * The tooltip is a `popover="manual"` element placed with `position: fixed`
 * through the CSSOM (allowed under `style-src 'self'`), so a scrolling table
 * wrapper cannot clip it. It follows WCAG 1.4.13: it opens on hover and on
 * keyboard focus, stays while the pointer is on it, and Escape closes it.
 * It repeats the button's own name, so it is hidden from assistive technology.
 */
const ROW = "[data-row-icons]";
const ACTION = "[data-row-icons] [data-icon]";

/** Time the pointer has to travel from the button onto the tooltip. */
const HIDE_DELAY_MS = 150;

const GAP = 6;
const EDGE = 4;

type Box = { top: number; bottom: number; left: number; width: number };
type Size = { width: number; height: number };

/**
 * Pure placement: centered above the button, below it when there is no room
 * above, and kept inside the viewport.
 */
export function rowTooltipPosition(
  anchor: Box,
  tip: Size,
  viewport: Size
): { left: number; top: number } {
  const centered = anchor.left + anchor.width / 2 - tip.width / 2;
  const left = Math.max(
    EDGE,
    Math.min(centered, viewport.width - tip.width - EDGE)
  );
  const above = anchor.top - GAP - tip.height;
  const top = above >= EDGE ? above : anchor.bottom + GAP;

  return { left: Math.round(left), top: Math.round(top) };
}

let tip: HTMLElement | null = null;
let owner: HTMLElement | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

function keep(): void {
  clearTimeout(timer);
}

function hide(): void {
  keep();
  owner = null;
  if (!tip || tip.hidden) return;
  tip.hidePopover?.();
  tip.hidden = true;
}

/**
 * The pointer left: the tooltip of the action that still has keyboard focus
 * comes back (WCAG 1.4.13, persistent), unless Escape dismissed it.
 */
function settle(): void {
  const focused = actionOf(document.activeElement);
  if (focused?.matches(":focus-visible:not([data-quiet])")) show(focused);
  else hide();
}

function hideSoon(): void {
  keep();
  timer = setTimeout(settle, HIDE_DELAY_MS);
}

function tooltip(): HTMLElement {
  if (tip?.isConnected) return tip;

  tip = document.createElement("div");
  tip.className = "row-tooltip";
  tip.setAttribute("popover", "manual");
  tip.setAttribute("aria-hidden", "true");
  tip.hidden = true;
  tip.addEventListener("pointerenter", keep);
  tip.addEventListener("pointerleave", hideSoon);
  document.body.append(tip);
  return tip;
}

function place(): void {
  if (!tip || !owner) return;
  const anchor = owner.getBoundingClientRect();
  if (anchor.bottom <= 0 || anchor.top >= window.innerHeight) {
    hide();
    return;
  }
  const { left, top } = rowTooltipPosition(
    anchor,
    { width: tip.offsetWidth, height: tip.offsetHeight },
    {
      width: document.documentElement.clientWidth,
      height: window.innerHeight
    }
  );
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
}

function show(action: HTMLElement): void {
  keep();
  const words = action.querySelector("[data-row-label]")?.textContent?.trim();
  if (!words) return;

  const element = tooltip();
  owner = action;
  // `textContent`, never `innerHTML`: a label may carry a record's name.
  element.textContent = words;
  if (element.hidden) {
    element.hidden = false;
    element.showPopover?.();
  }
  place();
}

function actionOf(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>(ACTION) : null;
}

let ready = false;

export function initRowIconActions(): void {
  for (const row of document.querySelectorAll(ROW)) {
    row.classList.add("is-icons");
    // The glyph takes the words' place; they stay as the button's name.
    for (const words of row.querySelectorAll("[data-row-label]")) {
      words.classList.add("sr-only");
    }
  }
  if (ready) return;
  ready = true;

  document.addEventListener("pointerover", (event) => {
    // A touch has no hover: the tap goes to the action itself.
    if (event.pointerType === "touch") return;
    const action = actionOf(event.target);
    if (action) show(action);
  });
  document.addEventListener("pointerout", (event) => {
    const action = actionOf(event.target);
    if (!action || action !== owner) return;
    const to = event.relatedTarget;
    if (to instanceof Node && action.contains(to)) return;
    hideSoon();
  });
  document.addEventListener("focusin", (event) => {
    const action = actionOf(event.target);
    if (action?.matches(":focus-visible")) show(action);
  });
  document.addEventListener("focusout", (event) => {
    const action = actionOf(event.target);
    action?.removeAttribute("data-quiet");
    if (action === owner) hide();
  });
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape") return;
      owner?.setAttribute("data-quiet", "");
      hide();
    },
    true
  );
  // A click opens a dialog or leaves the page: the tooltip must not cover it.
  document.addEventListener(
    "click",
    (event) => {
      if (actionOf(event.target)) hide();
    },
    true
  );
  window.addEventListener("resize", place);
  window.addEventListener("scroll", place, true);
}
