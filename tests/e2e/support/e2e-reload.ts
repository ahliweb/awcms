import type { Page } from "@playwright/test";

/**
 * Run `act` (which submits a form the page saves with `mutateAndReload`) and
 * return only once the page's OWN follow-up reload has produced a fresh document.
 *
 * `waitForResponse` is not enough, and neither is `waitForLoadState("load")`
 * straight after it: the client calls `window.location.reload()` AFTER the
 * response lands, so at that instant the document is still the old, already
 * loaded one. `"load"` resolves at once, and the next `goto` (or an assertion
 * made on the stale DOM, or a `fill` the reload then wipes) races the reload.
 * Playwright reports "Navigation … is interrupted by another navigation" (#1052)
 * or `net::ERR_ABORTED` (#2265).
 *
 * The marker lives on `window`, so it exists exactly until the reload replaces
 * the document: its absence is the proof that the reload happened.
 */
export async function actAndAwaitReload(
  page: Page,
  act: () => Promise<void>
): Promise<void> {
  await page.evaluate(() => {
    (window as unknown as { __preReload?: boolean }).__preReload = true;
  });
  await act();
  await page.waitForFunction(
    () => !(window as unknown as { __preReload?: boolean }).__preReload
  );
  await page.waitForLoadState("load");
}
