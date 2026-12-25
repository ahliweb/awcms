/**
 * Every admin screen renders — the gate that would have caught `/admin/seo`.
 *
 * ## Why this exists
 *
 * `/admin/seo` answered `500` on every request and had never rendered once
 * (ADR-0112). It computed a value from three `const`s declared 130 lines below
 * it, so the component threw `ReferenceError` before emitting anything. It
 * passed review, `bun run check`, the build and CI, and shipped.
 *
 * The static half of that class is now caught by
 * `check:astro-frontmatter:check`. This is the other half. A screen can
 * type-check perfectly and still throw at render time: a `null` where a row was
 * expected, a query needing a permission row nobody seeded, a helper assuming
 * data this tenant does not have. No type system sees those.
 *
 * At the time this was written, **7 of 48 admin screens were loaded by anything
 * at all** — the CRUD specs beside this file. The other 41 were never requested
 * in CI, by any gate, in any form. `admin:screen-coverage:check` looks adjacent
 * but answers a different question — whether a screen CLAIMS a permission. It
 * never loads a page.
 *
 * ## The route list is DISCOVERED, never written down
 *
 * `src/pages/admin/**.astro` is enumerated at run time. A hardcoded list is the
 * failure mode this repo keeps finding: a gate that checks its own matrix
 * rather than what exists, staying green while the thing it names drifts away.
 * Adding a screen without covering it is impossible here — the screen IS the
 * test case.
 *
 * ## One session, soft assertions
 *
 * Logging in per screen would mean 48 logins, and a hard assertion would stop
 * at the first broken screen — so a run would reveal one defect at a time and
 * the next only after a fix. `expect.soft` checks every screen and reports all
 * failures together, which is what makes the first run after a regression
 * useful rather than merely red.
 *
 * ## What counts as a pass, and the surprise that shaped it
 *
 * The obvious assertion is "no 5xx". **It would not have caught the defect
 * this test exists for.** Reintroducing the `/admin/seo` fault and running this
 * against a real server showed the truth: when a frontmatter throws, Astro
 * serves a **404**, not a 500. The server log carries the `ReferenceError`; the
 * browser is told the page does not exist.
 *
 * That is worth stating loudly, because it means anyone hunting this class by
 * asking "which admin screens 500?" finds nothing and concludes the fleet is
 * healthy. A broken screen is indistinguishable, by status alone, from a route
 * that was never built.
 *
 * So the assertion is **`200` exactly, plus the admin shell in the body**. The
 * shell check remains alongside the status because a rendered error page can
 * carry a cheerful status, and a blank 200 is not a working screen either.
 *
 * ## `200` alone was not enough, and that was a real weakness
 *
 * A DENIED screen also answers `200` — denial renders here, it never redirects
 * (`src/lib/auth/admin-screen.ts`). So the original version of this sweep would
 * have stayed green if a screen started refusing the owner: if a module were
 * switched off, if a grant were dropped from the blanket bootstrap, if a `deny`
 * policy were authored tenant-wide. It was accidentally immune rather than
 * correct.
 *
 * It now asserts the screen rendered its CONTENTS — no denial hook anywhere in
 * the page — for every screen the owner is owed one. That could not be done
 * while `admin-modules-toggle.e2e.ts` might be running concurrently: it
 * disables `reporting`, `/admin` authorizes on `reporting.dashboard.read`, and
 * a correct denial would have read as a defect. The read/write waves
 * (`tests/e2e/support/e2e-waves.ts`) are what make this assertion possible.
 *
 * ## Two screens are exempt, and the reason is not a shrug
 *
 * `/admin/tenants` and `/admin/partner-registry` are platform-scoped
 * (ADR-0053): they enumerate every tenant and every partnership on the
 * platform. What the seeded owner is owed by them depends on WHICH tenant was
 * seeded — the platform tenant's owner holds those permissions and sees the
 * screens; any other tenant's owner is refused. This spec has no independent
 * way to know which it is looking at, and a first attempt that assumed "ordinary
 * tenant" failed against a local environment where the seeded tenant IS the
 * platform tenant. Asserting either outcome would encode an assumption about
 * the fixture rather than a property of the product.
 *
 * So they are held to `200` + shell here, and the real ADR-0053 runtime check
 * lives in `admin-read-only-access.e2e.ts`, where it is unconditional: a user
 * granted every TENANT-scoped read can never hold a platform permission, so
 * both screens must refuse them whichever tenant they are in.
 *
 * Which screens those are is not written down; it is computed from each page's
 * own `authorize` block against the module registry's platform set
 * (`support/admin-screen-authorize.ts`), and the resulting set is asserted so a
 * third one appearing is a decision rather than a surprise.
 */
import { test, expect, type Page } from "./support/e2e-read-wave";

import {
  ADMIN_PAGES_ROOT,
  discoverAdminRoutes,
  findDetailAddress
} from "./support/admin-routes";
import { measureTableDistances } from "./support/e2e-table-distance";

const tenantId = process.env.E2E_TENANT_ID;
const loginIdentifier = process.env.E2E_LOGIN_IDENTIFIER;
const password = process.env.E2E_PASSWORD;

const seeded = Boolean(tenantId && loginIdentifier && password);

/**
 * What the seeded owner is owed by a screen.
 *
 * `either` is for the platform-scoped pair, where the answer depends on whether
 * the seeded tenant is the platform tenant — see the header. They still get the
 * status and shell checks; only the contents-vs-refusal question is left open.
 */
type Expectation = "contents" | "either";

const routes = discoverAdminRoutes(ADMIN_PAGES_ROOT);
const staticRoutes = routes.filter((route) => !route.dynamic);
const dynamicRoutes = routes.filter((route) => route.dynamic);

/**
 * Load one admin URL and assert the owner got what that screen owes them,
 * SOFTLY.
 *
 * The status comes from the navigation response rather than from the DOM,
 * because a rendered error page can be served with any status the framework
 * chooses — and here it chooses 404.
 */
async function checkRenders(
  page: Page,
  url: string,
  source: string,
  expected: Expectation = "contents"
): Promise<void> {
  const response = await page.goto(url);
  const status = response?.status() ?? 0;

  // Both outcomes are `200`: a refusal is a rendered page here, not an error.
  // So the status separates "the screen produced something" from "the screen
  // threw", and the DOM below separates contents from refusal.
  expect
    .soft(
      status,
      `${url} (${source}) answered ${status}, expected 200. ` +
        "A 404 here is far more likely to be a THROW during render than a " +
        "missing route: that is exactly how /admin/seo failed, and the " +
        "ReferenceError is in the SERVER log, not in this status."
    )
    .toBe(200);

  if (status !== 200) return;

  // Kept alongside the status because a rendered error page can carry a
  // cheerful status, and a blank 200 is not a working screen either. Every
  // admin screen renders through AdminLayout, so its shell is the honest
  // signal that the page got as far as producing itself.
  const shell = page.locator(".admin-shell").first();
  expect
    .soft(
      await shell.count(),
      `${url} (${source}) returned ${status} but rendered no .admin-shell.`
    )
    .toBeGreaterThan(0);

  if (expected === "either") return;

  // Denial renders an element carrying `id="…-denied"` — never a redirect, so
  // the DOM is the only place the outcome shows. Counting ANY such hook rather
  // than one known id also covers the sub-panel gates (`/admin/seo` has four),
  // so a screen that renders while quietly refusing half of itself to the owner
  // is caught too.
  const denials = await page.locator('[id$="-denied"]').count();

  expect
    .soft(
      denials,
      `${url} (${source}) refused the seeded owner, who holds every ` +
        "tenant-scoped permission. Something removed a grant, disabled the " +
        "module behind this screen, or authored a tenant-wide deny policy. " +
        "(If this screen is meant to be platform-only, it must say so in its " +
        "own `authorize` block — that is where the expectation comes from.)"
    )
    .toBe(0);
}

/**
 * A time reads as a date in the reader's language, with its zone, and not as the
 * program stores it, "2026-12-23T03:41:44.498Z" (Issue #2261).
 * `tests/astro-template-times.test.ts` reads the templates; this reads what the
 * screens really show.
 *
 * Returns how many readable times there were, so that the caller can tell a
 * clean sweep from one that saw no time at all.
 */
async function checkTimesAreReadable(page: Page, url: string): Promise<number> {
  const main = page.locator(".admin-main");
  const raw = (await main.innerText()).match(
    /\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d)/g
  );

  expect
    .soft(raw ?? [], `${url}: times as the program stores them`)
    .toEqual([]);

  return main.locator("time[datetime]", { hasText: / UTC$/ }).count();
}

/**
 * A text shows its punctuation and not the HTML code for it: two screens showed
 * "&rsquo;" and "&quot;" to the reader (Issue #2316). `i18n:catalog:check` reads
 * the catalogues; this reads what the screens really show.
 */
async function checkTextShowsNoHtmlCodes(
  page: Page,
  url: string
): Promise<void> {
  const codes = (await page.locator(".admin-main").innerText()).match(
    /&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]+);/gi
  );

  expect.soft(codes ?? [], `${url}: HTML codes in the text`).toEqual([]);
}

/**
 * A button looks like the class that names its look, wherever it stands and
 * whatever else it carries. Two rules broke that. `.admin-create-form button`
 * drew "Choose image" and "Dry run" like the submit button beside them (Issue
 * #2258), and `.btn` drew "Create lead" and "Upload" like a secondary button
 * (Issue #2264).
 *
 * The yardstick is a copy without the shared `btn`, just outside the form, so
 * this holds for any colours and any theme. `.btn-inline--danger` is left out:
 * a form outlines it on purpose (Issue #2246).
 */
async function checkButtonsLookLikeTheirClass(
  page: Page,
  url: string
): Promise<void> {
  const redrawn = await page.evaluate(() => {
    const look = (button: Element): string => {
      const { color, backgroundColor, border } = getComputedStyle(button);
      return `${color} on ${backgroundColor}, border ${border}`;
    };

    const buttons = document.querySelectorAll(
      ".btn-primary, form button:is(.btn-secondary, .btn-danger, .btn-inline):not(.btn-inline--danger)"
    );

    return [...buttons].flatMap((button) => {
      const alone = button.cloneNode() as Element;
      alone.classList.remove("btn");
      (button.closest("form") ?? button).after(alone);
      const [here, there] = [look(button), look(alone)];
      alone.remove();

      return here === there
        ? []
        : [
            `"${button.textContent?.trim()}" is ${here}; its class alone is ${there}`
          ];
    });
  });

  expect
    .soft(redrawn, `${url}: buttons that do not look like their class`)
    .toEqual([]);
}

/**
 * A checkbox or radio button stands just before its own words, on their line.
 * The form rules are written for fields: they stretched the box to the width of
 * the column and put the words underneath, so "Assign to me" and its box no
 * longer read as a pair (Issue #2269).
 *
 * Returns how many boxes were measured, so that the caller can tell a clean
 * sweep from one that looked at nothing.
 */
async function checkBoxesStandBesideTheirWords(
  page: Page,
  url: string
): Promise<number> {
  const { measured, apart } = await page.evaluate(() => {
    const apart: string[] = [];
    let measured = 0;

    const boxes = document.querySelectorAll<HTMLInputElement>(
      ".admin-main input:is([type=checkbox], [type=radio])"
    );

    for (const box of boxes) {
      const label = box.labels?.[0];
      if (!label) continue;

      const square = box.getBoundingClientRect();
      const inside = document.createRange();
      inside.selectNodeContents(label);
      const text = [...inside.getClientRects()].find(
        ({ left, top }) => left !== square.left || top !== square.top
      );

      // Nothing is painted for a box inside a closed or hidden section.
      if (!text || square.width === 0) continue;

      measured += 1;
      const gap = Math.round(text.left - square.right);
      const sameLine = text.top < square.bottom && text.bottom > square.top;

      if (!sameLine || gap < 0 || gap > 16) {
        const name = label.textContent?.replace(/\s+/g, " ").trim();
        apart.push(
          `"${name}" starts ${gap} px after a box ${Math.round(square.width)} px wide` +
            (sameLine ? "" : ", on another line")
        );
      }
    }

    return { measured, apart };
  });

  expect
    .soft(apart, `${url}: checkboxes and radio buttons away from their words`)
    .toEqual([]);

  return measured;
}

/**
 * Somebody without a mouse scrolls a wide table from the box around it. So Tab
 * stops at that box, it says what it holds, and it shows a ring (Issue #907).
 *
 * `tests/admin-scroll-region-a11y-contract.test.ts` finds the boxes by the name
 * of their class, and eight had a name it did not know (Issue #2299). Here a box
 * is found by what it does: a table is in it, and it scrolls sideways.
 *
 * Returns how many boxes were looked at, for the reason given above.
 */
async function checkTableBoxesTakeTheFocus(
  page: Page,
  url: string
): Promise<number> {
  // The browser draws the ring for somebody who uses the keyboard.
  await page.keyboard.press("Tab");

  const { measured, wrong } = await page.evaluate(() => {
    const boxes = new Set<HTMLElement>();

    for (const table of document.querySelectorAll(".admin-main table")) {
      let box = table.parentElement!;

      while (
        !box.matches(".admin-main") &&
        !/auto|scroll/.test(getComputedStyle(box).overflowX)
      ) {
        box = box.parentElement!;
      }

      // A closed section shows neither the table nor its box.
      if (!box.matches(".admin-main") && box.checkVisibility()) {
        boxes.add(box);
      }
    }

    const wrong = [...boxes].flatMap((box) => {
      const heading = box.getAttribute("aria-labelledby");
      const name = heading
        ? document.getElementById(heading)?.textContent
        : box.getAttribute("aria-label");

      box.focus();
      const { outlineStyle, outlineWidth } = getComputedStyle(box);

      const problems = [
        box.tabIndex === 0 ? "" : "Tab does not stop at it",
        box.getAttribute("role") === "region" ? "" : "it is not a region",
        name?.trim() ? "" : "it has no name",
        outlineStyle !== "none" && parseFloat(outlineWidth) >= 2
          ? ""
          : "it shows no ring"
      ].filter(Boolean);

      return problems.length > 0
        ? [
            `<${box.localName} class="${box.className}">: ${problems.join(", ")}`
          ]
        : [];
    });

    return { measured: boxes.size, wrong };
  });

  expect
    .soft(wrong, `${url}: table boxes that the keyboard cannot use`)
    .toEqual([]);

  return measured;
}

/**
 * A button or a badge stands apart from whatever is beside it, and from a button
 * or badge below it in a narrow window. The build drops the line break between
 * two elements, so where nothing laid them out "Create lead" and "Cancel" stood
 * edge to edge (Issue #2268), and so did a badge and the code or button after it
 * (Issue #2252).
 *
 * Shows the hidden panels first, because a row of buttons often waits in one.
 * That changes the page, so this is the last check on it.
 *
 * Returns how many pairs were measured, for the reason given above.
 */
async function checkButtonsAndBadgesStandApart(
  page: Page,
  url: string
): Promise<number> {
  const { measured, touching } = await page.evaluate(() => {
    // A menu opens above the page, so it is not beside its button.
    for (const panel of document.querySelectorAll(
      ".admin-main [hidden]:not([popover])"
    )) {
      panel.removeAttribute("hidden");
    }

    const touching = new Set<string>();
    let measured = 0;

    // The items of a row menu form a list, without a distance on purpose.
    const anyBox =
      ":is(button, a[class*=btn], .admin-status-pill):not(.admin-row-menu-item)";

    // A text that wraps has a box on every line. Only one of them is near.
    const nearest = (node: Node, isAfter: boolean) => {
      const range = document.createRange();
      range.selectNode(node);
      return [...range.getClientRects()].at(isAfter ? 0 : -1);
    };

    for (const box of document.querySelectorAll(`.admin-main ${anyBox}`)) {
      const here = box.getBoundingClientRect();
      // Nothing is painted in a closed section.
      if (!here.width) continue;

      for (const isAfter of [false, true]) {
        // Goes past comments, hidden elements, and texts for screen readers
        // only, which take one pixel.
        let other: Node | null = box;
        let there: DOMRect | undefined;
        do {
          other = isAfter ? other.nextSibling : other.previousSibling;
          there = other ? nearest(other, isAfter) : undefined;
        } while (other && !(there && there.width > 1));
        if (!other || !there) continue;

        const isBox = other instanceof Element && other.matches(anyBox);
        const words = other.textContent ?? "";
        // A space between the two is a distance as well.
        if (!isBox && (isAfter ? /^\s/ : /\s$/).test(words)) continue;

        const shared =
          Math.min(here.bottom, there.bottom) - Math.max(here.top, there.top);
        const isBeside = shared > Math.min(here.height, there.height) / 2;
        if (!isBeside && !isBox) continue;

        measured += 1;
        const [first, last] = isAfter ? [here, there] : [there, here];
        const gap = isBeside
          ? last.left - first.right
          : last.top - first.bottom;

        if (gap < 4) {
          const names = [box.textContent?.trim(), words || other.nodeName];
          if (!isAfter) names.reverse();
          touching.add(`${names.join(" | ")}: ${Math.round(gap)} px`);
        }
      }
    }

    return { measured, touching: [...touching] };
  });

  expect
    .soft(touching, `${url}: buttons or badges touch what is beside them`)
    .toEqual([]);

  return measured;
}

/**
 * A table keeps its distance from what stands above and below it (Issue #2326).
 * Runs after the check above, which opens the hidden panels.
 */
async function checkTablesStandApart(page: Page, url: string): Promise<number> {
  const { measured, touching } = await measureTableDistances(page);

  expect
    .soft(touching, `${url}: something touches a table above or below it`)
    .toEqual([]);

  return measured;
}

test.describe("every admin screen renders", () => {
  test.skip(
    !seeded,
    "requires a seeded tenant — CI e2e-smoke provisions one via POST /api/v1/setup/initialize"
  );

  test("the route walk found the screens", () => {
    // If the walk stops matching, every check below silently passes by having
    // nothing to do — the exact shape of a gate reporting success having
    // examined nothing.
    expect(
      staticRoutes.length,
      "no admin screens were discovered under src/pages/admin"
    ).toBeGreaterThan(40);

    // The same hazard one level down: if the `authorize` extractor stopped
    // matching, every screen would be classed "tenant-scoped" and the sweep
    // would demand contents from the two platform screens — loudly wrong, so
    // that direction is self-announcing. The quiet direction is the opposite,
    // and this is what watches it. A THIRD platform screen appearing should be
    // a decision, not a surprise.
    const platform = staticRoutes
      .filter((route) => route.platformScoped)
      .map((route) => route.url)
      .sort();

    expect(
      platform,
      "the set of platform-scoped admin screens changed. ADR-0053 screens " +
        "enumerate data belonging to the whole platform, and a tenant owner " +
        "must be refused by them. If this is intended, update the list here " +
        "deliberately; if it is not, a screen just claimed — or stopped " +
        "claiming — cross-tenant authority."
    ).toEqual(["/admin/partner-registry", "/admin/tenants"]);
  });

  test("every static admin screen renders, with its controls and tables in shape", async ({
    page
  }) => {
    test.setTimeout(180_000);
    // Already authenticated as the owner: the `setup` project logged in once
    // and this project reuses that session. See `tests/e2e/auth.setup.ts`.
    let times = 0;
    let boxes = 0;
    let tables = 0;
    let pairs = 0;
    let neighbors = 0;

    for (const route of staticRoutes) {
      await checkRenders(
        page,
        route.url,
        route.source,
        route.platformScoped ? "either" : "contents"
      );
      times += await checkTimesAreReadable(page, route.url);
      await checkTextShowsNoHtmlCodes(page, route.url);
      await checkButtonsLookLikeTheirClass(page, route.url);
      boxes += await checkBoxesStandBesideTheirWords(page, route.url);
      tables += await checkTableBoxesTakeTheFocus(page, route.url);
      pairs += await checkButtonsAndBadgesStandApart(page, route.url);
      neighbors += await checkTablesStandApart(page, route.url);
    }

    expect(times, "the sweep saw no readable time").toBeGreaterThan(0);
    expect(boxes, "the sweep measured hardly any checkbox").toBeGreaterThan(50);
    expect(tables, "the sweep looked at hardly any table").toBeGreaterThan(30);
    expect(pairs, "the sweep measured hardly any pair").toBeGreaterThan(20);
    expect(neighbors, "the sweep saw hardly any table").toBeGreaterThan(50);
  });

  // The sweep cannot see this: "Cancel" stands beside the main button only
  // while an entry is edited, and CI has no entry. So the kinds of buttons that
  // share a row somewhere in the admin share one here.
  test("the words of the buttons in a row stand on one line", async ({
    page
  }) => {
    await page.goto("/admin");

    const uneven = await page.evaluate(() => {
      const kinds = [
        ["button", "btn-primary"],
        ["button", "btn btn-secondary"],
        ["a", "btn btn-secondary"],
        ["button", "btn-inline"],
        ["a", "btn-inline"],
        ["button", "module-toggle"],
        ["a", "quick-link"]
      ] as const;

      const middle = (element: Element) => {
        const words = document.createRange();
        words.selectNodeContents(element);
        const { top, bottom } = words.getBoundingClientRect();
        return (top + bottom) / 2;
      };

      return ["admin-form-actions", "row-actions"].flatMap((rowClass) => {
        const row = document.createElement("div");
        row.className = rowClass;

        for (const [tag, className] of kinds) {
          const item = document.createElement(tag);
          if (item instanceof HTMLAnchorElement) item.href = "#";
          item.className = className;
          item.textContent = "Save";
          row.append(item);
        }
        document.querySelector(".admin-main")!.append(row);

        const line = middle(row.firstElementChild!);
        return [...row.children]
          .map((item) => ({ item, off: middle(item) - line }))
          .filter(({ off }) => Math.abs(off) > 1)
          .map(
            ({ item, off }) =>
              `.${rowClass} ${item.localName}.${item.className}: ${off} px`
          );
      });
    });

    expect(uneven, "words above or below those beside them").toEqual([]);
  });

  test("the dashboard shows the last login as a date, with its zone", async ({
    page
  }) => {
    await page.goto("/admin");
    const login = page.locator(".dashboard-card time");

    await expect(login).toHaveText(
      /^\d{1,2} \p{L}+ \d{4}, \d{2}[.:]\d{2} UTC$/u
    );
    await expect(login).toHaveAttribute("datetime", /^\d{4}-.+Z$/);
  });

  for (const route of dynamicRoutes) {
    test(`${route.url} renders with a real id`, async ({ page }) => {
      // Already authenticated as the owner: the `setup` project logged in once
      // and this project reuses that session. See `tests/e2e/auth.setup.ts`.

      const href = await findDetailAddress(page, route, routes);

      expect(
        href,
        `${route.url} (${route.source}): its listing links to no such screen, ` +
          "so no real id could be derived. Supply one here rather than " +
          "skipping — an unrequested screen is how /admin/seo stayed broken."
      ).toBeTruthy();
      expect(
        href,
        `${route.url}: more than one dynamic segment; supply the extra ids here.`
      ).not.toMatch(/\[[^\]]+\]/);

      await checkRenders(page, href!, route.source);
      await checkTimesAreReadable(page, href!);
      await checkTextShowsNoHtmlCodes(page, href!);
      await checkBoxesStandBesideTheirWords(page, href!);
      await checkTableBoxesTakeTheFocus(page, href!);
      await checkButtonsAndBadgesStandApart(page, href!);
      await checkTablesStandApart(page, href!);
    });
  }
});
