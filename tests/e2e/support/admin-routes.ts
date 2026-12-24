/**
 * Discover every `/admin` route from the filesystem.
 *
 * Shared by every whole-fleet admin sweep (`admin-screens-render.e2e.ts`,
 * `responsive-360.e2e.ts`, and any future one) — extracted here rather than
 * left inside `admin-screens-render.e2e.ts` because importing one `.e2e.ts`
 * file from another makes Playwright register the imported file's top-level
 * `test()` calls into the IMPORTING file's suite too. A sibling sweep that
 * imported `discoverAdminRoutes` straight from `admin-screens-render.e2e.ts`
 * would silently re-run that whole render sweep under whatever viewport/wave
 * the sibling declares — a suite it was never written for, and a duplication
 * nobody asked for. A `support/` module has no top-level `test()` calls, so
 * importing it carries no such risk.
 *
 * ## The route list is DISCOVERED, never written down
 *
 * `src/pages/admin/**.astro` is enumerated at run time. A hardcoded list is
 * the failure mode this repo keeps finding: a gate that checks its own matrix
 * rather than what exists, staying green while the thing it names drifts
 * away. Adding a screen without covering it is impossible here — the screen
 * IS the test case.
 */
import { readdirSync } from "node:fs";
import path from "node:path";

import type { Page } from "@playwright/test";

import { requiresPlatformScope } from "./admin-screen-authorize";

const HERE = path.dirname(new URL(import.meta.url).pathname);
export const ADMIN_PAGES_ROOT = path.resolve(HERE, "../../../src/pages/admin");

/**
 * A route the filesystem yielded: its URL, the source file it came from, and
 * whether entering it needs a permission no tenant owner can hold.
 */
export type AdminRoute = {
  url: string;
  source: string;
  dynamic: boolean;
  platformScoped: boolean;
};

/**
 * Every `/admin` route, derived from the pages directory.
 *
 * `index.astro` is the section root (`/admin`); a `[param]` segment is
 * reported as dynamic so the caller must supply a real value rather than
 * requesting a URL with a literal bracket in it.
 */
export function discoverAdminRoutes(
  root: string,
  prefix = "/admin"
): AdminRoute[] {
  const routes: AdminRoute[] = [];

  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);

    if (entry.isDirectory()) {
      routes.push(...discoverAdminRoutes(full, `${prefix}/${entry.name}`));
      continue;
    }

    if (!entry.name.endsWith(".astro")) continue;

    const base = entry.name.slice(0, -".astro".length);
    const url = base === "index" ? prefix : `${prefix}/${base}`;
    routes.push({
      url,
      source: path.relative(process.cwd(), full),
      dynamic: url.includes("["),
      platformScoped: requiresPlatformScope(full)
    });
  }

  return routes.sort((a, b) => a.url.localeCompare(b.url));
}

/**
 * The address of a detail screen, with a real id in it: the first one that the
 * listing screen links to, or `undefined` when it links to none.
 *
 * Deriving beats inventing: a made-up id would answer 404 and prove nothing
 * about the screen. The listing is everything before the FIRST dynamic segment,
 * so a nested screen such as `/admin/crm-leads/[id]/edit` takes its id from
 * `/admin/crm-leads`, exactly like `/admin/crm-leads/[id]` does. Only the
 * segment right after the listing is taken from the link: a deeper link must
 * not leak its tail.
 *
 * A caller must fail on `undefined`, not skip. A silent skip is how a dead
 * screen stays dead: the run goes green and nobody learns that the only detail
 * page of the section was never requested.
 */
export async function findDetailAddress(
  page: Page,
  route: AdminRoute,
  routes: readonly AdminRoute[]
): Promise<string | undefined> {
  const listingUrl = route.url.slice(0, route.url.search(/\/\[[^\]]+\]/));
  const idOf = (href: string) =>
    href.slice(listingUrl.length + 1).split(/[/?#]/)[0]!;

  // A listing also links its static siblings (`/new`, `/deleted`, `/settings`).
  // Those are known routes, never an id.
  const staticChildren = new Set(
    routes
      .filter((r) => !r.dynamic && r.url.startsWith(`${listingUrl}/`))
      .map((r) => idOf(r.url))
  );

  await page.goto(listingUrl);
  const hrefs = await page
    .locator(`a[href^="${listingUrl}/"]`)
    .evaluateAll((links) => links.map((a) => a.getAttribute("href") ?? ""));
  const id = hrefs
    .map(idOf)
    .find((segment) => segment !== "" && !staticChildren.has(segment));

  return id && route.url.replace(/\[[^\]]+\]/, id);
}
