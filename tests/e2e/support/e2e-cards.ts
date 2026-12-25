/**
 * The cards of the admin tables (`data-table--stack`). Below 768px each row of
 * such a table is a card, and what does not fit a card is cut off: nobody can
 * scroll to it, and the page does not get wider either, so a sweep that only
 * measures the page does not see it (Issue #2284).
 */

import type { Page } from "@playwright/test";

/** A word this short fits a line of its own in every card, at 320px too. */
const SHORT_WORD_LENGTH = 12;

export type CardReport = {
  /** How many cards were measured: zero means that nothing was looked at. */
  measured: number;
  wrong: string[];
};

/**
 * Measure every card on the page.
 *
 * - A card reaches from edge to edge of the box around its table, so that it
 *   stands in line with the rest of the page.
 * - Nothing in it is wider than the card.
 * - Every cell shows its label. The column headers are hidden, so a cell without
 *   one shows a value that nobody can place.
 * - Every cell shows its value as it is stored. A key in capitals is a different
 *   key to the person who has to type it (Issue #2298).
 * - No short word in it is broken. The parts of a cell stand beside each other,
 *   and when they squeeze each other a word or the text of a button ends up as
 *   one letter per line, which no measurement of widths reports.
 */
export function measureCards(page: Page): Promise<CardReport> {
  return page.evaluate((shortWordLength) => {
    const wrong = new Set<string>();
    let measured = 0;

    const rows = document.querySelectorAll<HTMLTableRowElement>(
      ".data-table--stack tbody > tr"
    );

    for (const row of rows) {
      const card = row.getBoundingClientRect();
      // A wide window shows rows, not cards, and a closed section shows neither.
      if (getComputedStyle(row).display !== "block" || !card.width) continue;

      measured += 1;
      const box = row
        .closest(".data-table-scroll, .table-scroll, .admin-table-wrap, table")!
        .getBoundingClientRect();

      if (
        Math.abs(card.left - box.left) > 0.5 ||
        Math.abs(card.right - box.right) > 0.5
      ) {
        wrong.add(
          `cards from ${card.left} to ${card.right}px in a box from ` +
            `${box.left} to ${box.right}px`
        );
      }

      if (row.scrollWidth > row.clientWidth + 1) {
        const text = row.innerText.replace(/\s+/g, " ").slice(0, 60);
        wrong.add(
          `"${text}" needs ${row.scrollWidth}px in a card of ${row.clientWidth}px`
        );
      }

      for (const cell of row.cells) {
        const { label } = cell.dataset;

        if (label && getComputedStyle(cell, "::before").content === "none") {
          wrong.add(`the label "${label}" is not shown`);
        }

        if (getComputedStyle(cell).textTransform !== "none") {
          const text = cell.innerText.replace(/\s+/g, " ").trim();
          wrong.add(`"${text}" (${label}) is not shown as it is stored`);
        }
      }

      const range = document.createRange();
      const texts = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);

      while (texts.nextNode()) {
        const text = texts.currentNode as Text;
        // `.cell-code` breaks an identifier wherever the line ends, on purpose.
        if (getComputedStyle(text.parentElement!).wordBreak === "break-all") {
          continue;
        }

        // A line may end after a dash or a slash, so those end a word too.
        for (const { 0: word, index } of text.data.matchAll(/[^\s/‐-―-]+/gu)) {
          if (word.length > shortWordLength) continue;

          range.setStart(text, index);
          range.setEnd(text, index + word.length);
          const lines = new Set(
            [...range.getClientRects()].map((part) => Math.round(part.top))
          );

          if (lines.size > 1) {
            wrong.add(`the word "${word}" is broken over ${lines.size} lines`);
          }
        }
      }
    }

    return { measured, wrong: [...wrong] };
  }, SHORT_WORD_LENGTH);
}
