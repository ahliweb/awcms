/**
 * Client half of `src/components/RowActions.astro` (Issue #1728): the "more"
 * menu of a table row.
 *
 * One primary action stays visible; the rest live in a menu opened by a button
 * with `aria-haspopup="menu"`. The menu is a `popover="manual"` element so it
 * is drawn in the top layer — a `.data-table-scroll` wrapper clips an absolutely
 * positioned child — and is placed with `position: fixed` from the trigger's
 * rectangle. Browsers without the Popover API fall back to the `hidden`
 * attribute (same placement; only the clipping protection is lost).
 *
 * Keyboard (the WAI-ARIA menu button pattern):
 *
 * - trigger: Enter / Space open and focus the first item; ArrowDown opens and
 *   focuses the first, ArrowUp the last.
 * - menu: ArrowDown / ArrowUp move (wrapping), Home / End jump, Esc closes and
 *   returns focus to the trigger, Tab closes and lets focus move on.
 * - a click outside closes it; a scroll or resize keeps it beside its trigger and closes it only when the trigger leaves the screen.
 *
 * Choosing an item closes the menu and puts focus on the trigger BEFORE the
 * item's own handler runs. A dialog opened there gives focus back to the trigger
 * when it closes; the item itself is hidden by then and cannot take it (Issue
 * #2244). The items are ordinary `<button>`s (or, for navigation, `<a>` links with
 * `role="menuitem"`; Space activates those too) that keep their `js-*` hooks, so
 * the page's `onAction()` handlers (and their single flight) are untouched.
 *
 * Call {@link initRowActions} once from a page script that imports this module
 * (an import-free `<script>` would be inlined by Astro and blocked by CSP).
 */

import { initRowIconActions } from "./row-icon-actions-client";

const TRIGGER = "[data-row-menu-trigger]";
const ITEM = '[role="menuitem"]:not(:disabled)';

/** What a key does inside an open menu: a new item index, "close", or nothing. */
export type MenuKeyTarget = number | "close" | null;

/**
 * Pure key model of the open menu, so the keyboard contract is testable without
 * a DOM. `index` is the focused item (-1 when none), `count` the item total.
 */
export function rowMenuKeyTarget(
  key: string,
  index: number,
  count: number
): MenuKeyTarget {
  if (count <= 0) return key === "Escape" || key === "Tab" ? "close" : null;
  switch (key) {
    case "ArrowDown":
      return index < 0 ? 0 : (index + 1) % count;
    case "ArrowUp":
      return index < 0 ? count - 1 : (index - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    case "Escape":
    case "Tab":
      return "close";
    default:
      return null;
  }
}

/**
 * A menu item may be a link (`<a role="menuitem">`) as well as a `<button>`.
 * A native button is activated by Enter and Space, a link only by Enter, so
 * Space on a link item is turned into a click (the menu role promises it).
 */
export function rowMenuSpaceActivatesLink(
  key: string,
  tagName: string
): boolean {
  return key === " " && tagName.toLowerCase() === "a";
}

/**
 * True when the trigger has scrolled completely out of the viewport, the only
 * case where an open menu should close on scroll. Any other scroll (including
 * the one `focus()` or `scrollIntoView()` fires a frame AFTER the menu opened)
 * just re-places the menu next to its trigger.
 */
export function rowMenuTriggerOffscreen(
  rect: { top: number; bottom: number },
  viewportHeight: number
): boolean {
  return rect.bottom <= 0 || rect.top >= viewportHeight;
}

function menuFor(trigger: Element): HTMLElement | null {
  const id = trigger.getAttribute("aria-controls");
  return id ? document.getElementById(id) : null;
}

function itemsOf(menu: HTMLElement): HTMLElement[] {
  return [...menu.querySelectorAll<HTMLElement>(ITEM)];
}

function isOpen(trigger: Element): boolean {
  return trigger.getAttribute("aria-expanded") === "true";
}

function place(trigger: HTMLElement, menu: HTMLElement): void {
  const anchor = trigger.getBoundingClientRect();
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  const gap = 4;
  const edge = 8;

  const left = Math.max(
    edge,
    Math.min(anchor.right - width, window.innerWidth - width - edge)
  );
  const below = anchor.bottom + gap;
  const top =
    below + height > window.innerHeight - edge &&
    anchor.top - gap - height > edge
      ? anchor.top - gap - height
      : below;

  menu.style.position = "fixed";
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

function openMenu(trigger: HTMLElement, focus: "first" | "last" | null): void {
  const menu = menuFor(trigger);
  if (!menu) return;

  closeAll(menu);
  menu.hidden = false;
  if (typeof menu.showPopover === "function") menu.showPopover();
  trigger.setAttribute("aria-expanded", "true");
  place(trigger, menu);

  const items = itemsOf(menu);
  if (focus === "first") items[0]?.focus({ preventScroll: true });
  if (focus === "last") items[items.length - 1]?.focus({ preventScroll: true });
}

function closeMenu(trigger: Element, restoreFocus: boolean): void {
  const menu = menuFor(trigger);
  trigger.setAttribute("aria-expanded", "false");
  if (menu) {
    if (
      typeof menu.hidePopover === "function" &&
      menu.matches(":popover-open")
    ) {
      menu.hidePopover();
    }
    menu.hidden = true;
  }
  if (restoreFocus && trigger instanceof HTMLElement) trigger.focus();
}

/** Closes every open row menu except the one that owns `keep`. */
function closeAll(keep?: HTMLElement | null): void {
  for (const trigger of document.querySelectorAll(TRIGGER)) {
    if (isOpen(trigger) && menuFor(trigger) !== keep) {
      closeMenu(trigger, false);
    }
  }
}

let ready = false;

export function initRowActions(): void {
  // Annotated content lists draw their rows as icons instead (ADR-0211).
  initRowIconActions();
  if (ready) return;
  ready = true;

  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;

    const trigger = target.closest<HTMLElement>(TRIGGER);
    if (trigger) {
      if (isOpen(trigger)) {
        closeMenu(trigger, false);
      } else {
        // `detail === 0` is a click made by the keyboard (Enter / Space).
        openMenu(trigger, event.detail === 0 ? "first" : null);
      }
      return;
    }

    closeAll();
  });

  // Captured, to run before the handler of the item.
  document.addEventListener(
    "click",
    (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;

      const owner = target.closest(ITEM)?.closest("[data-row-menu]");
      if (!owner) return;

      for (const trigger of document.querySelectorAll(TRIGGER)) {
        if (menuFor(trigger) === owner) closeMenu(trigger, true);
      }
    },
    true
  );

  document.addEventListener("keydown", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;

    const trigger = target.closest<HTMLElement>(TRIGGER);
    if (trigger && !isOpen(trigger)) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        openMenu(trigger, "first");
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        openMenu(trigger, "last");
      }
      return;
    }

    const menu = target.closest<HTMLElement>("[data-row-menu]");
    const open = trigger ?? null;
    if (!menu && !open) return;

    const owner = menu ?? (open ? menuFor(open) : null);
    if (!owner) return;
    const items = itemsOf(owner);
    const current = items.indexOf(target as HTMLElement);
    if (
      current >= 0 &&
      rowMenuSpaceActivatesLink(event.key, (target as HTMLElement).tagName)
    ) {
      event.preventDefault();
      (target as HTMLElement).click();
      return;
    }
    const result = rowMenuKeyTarget(event.key, current, items.length);
    if (result === null) return;

    const ownerTrigger = [
      ...document.querySelectorAll<HTMLElement>(TRIGGER)
    ].find((candidate) => menuFor(candidate) === owner);

    if (result === "close") {
      if (!ownerTrigger) return;
      // Esc returns focus to the trigger; Tab must keep moving on.
      if (event.key === "Escape") event.preventDefault();
      closeMenu(ownerTrigger, event.key === "Escape");
      return;
    }

    event.preventDefault();
    items[result]?.focus({ preventScroll: true });
  });

  // A fixed menu would float away from its row, so a scroll or resize puts it
  // back beside its trigger. It closes only when the trigger left the screen.
  // (Closing on EVERY scroll raced with the scroll event that focusing or
  // clicking the trigger fires a frame after the menu opened: the menu opened
  // and shut at once, for people and for the e2e tests alike.)
  const follow = (): void => {
    for (const trigger of document.querySelectorAll<HTMLElement>(TRIGGER)) {
      if (!isOpen(trigger)) continue;
      const menu = menuFor(trigger);
      if (
        !menu ||
        rowMenuTriggerOffscreen(
          trigger.getBoundingClientRect(),
          window.innerHeight
        )
      ) {
        closeMenu(trigger, false);
      } else {
        place(trigger, menu);
      }
    }
  };
  window.addEventListener("resize", follow);
  window.addEventListener("scroll", follow, true);
}
