/**
 * The distance between a table and what stands above and below it. Rows of page
 * buttons, hints, and forms touched the frame of the table above them (Issue
 * #2326).
 */

import type { Page } from "@playwright/test";

/** The design has 12px here. Anything under this looks like one piece. */
const SMALLEST_DISTANCE = 8;

export type TableDistanceReport = {
  /** How many neighbors were measured: zero means that nothing was looked at. */
  measured: number;
  touching: string[];
};

/** Measure the distance of every table on the page to its two neighbors. */
export function measureTableDistances(
  page: Page
): Promise<TableDistanceReport> {
  return page.evaluate((smallest) => {
    // A section that fades in stands up to 12px too low until it has arrived.
    for (const animation of document.getAnimations()) {
      if (animation.effect?.getComputedTiming().endTime !== Infinity) {
        animation.finish();
      }
    }

    const touching = new Set<string>();
    let measured = 0;

    const boxes = document.querySelectorAll(
      ".admin-main :is(.data-table-scroll, .admin-table-wrap, .table-scroll)"
    );

    for (const box of boxes) {
      const here = box.getBoundingClientRect();
      // Nothing is painted in a closed section, or by a table without a row.
      if (!here.height) continue;

      for (const isBelow of [false, true]) {
        // The neighbor may stand outside the section that ends with the table.
        let other: Element | null = box;
        let gap = NaN;

        while (other && !other.matches(".admin-main") && Number.isNaN(gap)) {
          const next: Element | null = isBelow
            ? other.nextElementSibling
            : other.previousElementSibling;
          other = next ?? other.parentElement;
          if (!next) continue;

          const there = next.getBoundingClientRect();
          const distance = isBelow
            ? there.top - here.bottom
            : here.top - there.bottom;
          // Goes past what is hidden, what only a screen reader sees, which
          // takes one pixel, and what stands beside the table.
          if (there.height > 1 && there.width > 1 && distance > -1) {
            gap = distance;
          }
        }
        if (Number.isNaN(gap)) continue;

        measured += 1;
        if (gap < smallest) {
          const words = other!.textContent!.replace(/\s+/g, " ").trim();
          touching.add(
            `<${other!.localName} class="${other!.className}"> ` +
              `"${words.slice(0, 40)}" stands ${Math.round(gap)} px ` +
              `${isBelow ? "below" : "above"} the table`
          );
        }
      }
    }

    return { measured, touching: [...touching] };
  }, SMALLEST_DISTANCE);
}
