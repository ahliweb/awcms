/**
 * Every static admin screen fits a 320px-wide viewport (400% browser zoom on a
 * 1280×1024 desktop), AND a 360px-wide one, AND a 640px-wide one (200% zoom on
 * a 1280×720 desktop), AND a 768px-wide one (tablet portrait), AND a
 * 1024px-wide one.
 *
 * ## The gap this closes
 *
 * `grep -rn "viewport" tests/e2e/` returned nothing before this file: the
 * entire suite runs at `devices["Desktop Chrome"]` (1280×720). No admin
 * screen has ever been loaded at a phone width, so "the admin surface works
 * on mobile" has been an unverified claim, not a checked one. 360px is the
 * target because it is the narrowest width in real use — a screen that fits
 * 360 fits 375/390 too, but the reverse does not hold.
 *
 * ## 1024px joined it for ahliweb/awcms#843
 *
 * 1024px is not a phone width — it is where `.admin-brand-cluster` widens
 * to line up with the (now fixed-position) sidebar AND, one pixel below,
 * where `.admin-palette-open`/`.admin-tenant-switch` are still both shown
 * (they only hide BELOW 1024, per the `@media (max-width: 1023.98px)` rule
 * this fix widened to `1024px`). That combination briefly made every topbar
 * control visible at once while the brand cluster also claimed its widest
 * reserved space, and `.admin-user-menu` had no floor of its own
 * (`min-width: 0`) to stop the flex-shrink algorithm from squeezing it below
 * `.admin-account-link`'s real content width — so the account link rendered
 * at its natural size regardless and spilled out of its shrunken parent,
 * widening `document.documentElement` by ~55–66px on every admin screen
 * (reproducible on a short page, so it was never about page content). See
 * `.changeset/` and `src/styles/admin.css` for the fix. 1024px is added as a
 * SECOND width in the same sweep — not a new file — because the property
 * under test ("no admin screen scrolls sideways") is identical; only the
 * viewport differs.
 *
 * ## 768px and 640px (200% zoom) joined for #884
 *
 * Two real-world viewports sat between the widths above and were
 * never loaded:
 *
 * - **768px** is tablet portrait (iPad mini/Air, most Android tablets). It
 *   lies between 360 and 1024, so it exercises whichever breakpoint rules
 *   switch the sidebar/topbar layout somewhere in that range — a layout that
 *   fits at both ends can still overflow in the middle.
 * - **640×360** is a 1280×720 desktop at **200% browser zoom**: the browser
 *   halves the CSS-px viewport in both dimensions. WCAG 2.1 SC 1.4.10
 *   (Reflow) requires content to reflow at 320 CSS px wide without sideways
 *   scrolling, and measures it in CSS px; 200% zoom of a 1280px window is
 *   exactly how a low-vision user reaches that, and 640 is its first stop.
 *   Playwright has no real zoom API, so this is emulated by the equivalent
 *   CSS-px viewport — the layout engine cannot tell the difference, because
 *   zoom IS a smaller CSS viewport. Note the HEIGHT matters as well (360, not
 *   the 640 every other entry uses): a zoomed desktop is short, and
 *   viewport-height-derived sizing (sticky bars, `100dvh` shells) behaves
 *   differently there than on a phone-height viewport.
 *
 * Each entry in `VIEWPORTS` therefore carries `{ width, height, why }`
 * instead of a bare width, so the `why` shows up in the test title and a
 * future reader does not have to rediscover what 640×360 means. They are
 * added to the SAME sweep with the SAME assertion and tolerance — not a new
 * file, and no exclusions — because the property under test is identical;
 * only the viewport differs.
 *
 * ## 320px (400% zoom) joined for #2222
 *
 * 320 CSS px is the width WCAG 2.2 SC 1.4.10 (Reflow) itself names, and the
 * sweep stopped 40px short of it. Nothing loaded an admin screen there, so the
 * top bar sticking out of the screen at that width was found by hand: its
 * account link has a floor of its own (avatar plus role line) and the row
 * cannot wrap, so every screen scrolled sideways by 25px for a person with one
 * role and by up to 125px for a person with several.
 *
 * It is 320×256 and not 320×640 for the reason 640×360 is not 640×640: this is
 * a 1280×1024 desktop at 400% zoom, and a zoomed desktop is short. A person at
 * that zoom has five lines of text in view; a second scroll direction on top
 * of that is what the criterion exists to prevent.
 *
 * ## The sweep reads Indonesian
 *
 * A tenant made by `POST /api/v1/setup/initialize` starts with
 * `default_locale = 'id'` (the column's default, `sql/002`), and this file sets
 * no `awcms_locale` cookie. So every width here is the width of the Indonesian
 * label, and a number in a failure message has to be read against that label,
 * not against the English one in the page's source.
 *
 * ## Why this is a sibling of `admin-screens-render.e2e.ts`, not a change to it
 *
 * That sweep already discovers every admin route and loads each one as the
 * seeded owner; this one wants the exact same route list at a different
 * viewport. Importing `discoverAdminRoutes` from that FILE rather than from
 * `support/admin-routes.ts` would have made Playwright register that file's
 * top-level `test()` calls into this file's suite too — the whole render
 * sweep would then re-run under a 360px viewport it was never written for.
 * `discoverAdminRoutes` was moved to `support/admin-routes.ts` for exactly
 * this reason: a `support/` module has no top-level tests, so importing it
 * carries none of that risk.
 *
 * ## Screens with an id joined for #2272, at 320px
 *
 * They were left out on the grounds that a detail screen uses the same layout
 * primitives as its listing. It does not: `.admin-detail-list` is on detail
 * screens only, and a status label in it that could not wrap made
 * `/admin/omnichannel-inbox/[id]` 107px too wide. They are measured in
 * Indonesian and in English, because the width of that list follows its longest
 * label. The id comes from the listing (`findDetailAddress`).
 *
 * ## The cards of a table joined for #2284, and a waiting request for #2280
 *
 * Below 768px most admin tables show each row as a card. Every card stood 12px
 * past its table, which the check of the page itself could not see: 12px is
 * less than the margin of the page. See `checkFits`.
 *
 * And a table that has no row yet is not on the screen at all, so
 * `/admin/subject-requests` passed on an empty tenant while its two decision
 * buttons were outside the window of everybody who had to press them. The
 * request it needs is seeded (`support/e2e-erasure-request.ts`), and the last
 * test looks at it as a person who may decide.
 *
 * ## The assertion: no sideways scroll, not a screenshot diff
 *
 * `document.documentElement.scrollWidth <= innerWidth` (plus 1px of slack for
 * sub-pixel rounding) is the property that actually matters at any width: if
 * the document is wider than the viewport, the user can drag the whole page
 * sideways, which on real admin UI usually means a table, a flex item with no
 * floor of its own, or a fixed-width element was not made to fit. A
 * screenshot diff would need a baseline per screen and would go red on every
 * copy change; this does not, and it is objectively true or false rather than
 * "looks different".
 *
 * A bare `false` is a useless failure message, so on overflow this also
 * collects which elements caused it — tag name, id/class if present, and the
 * measured left and right edges — capped at 5 so the message stays readable
 * instead of dumping the whole DOM. Elements inside a box that clips or
 * scrolls sideways are left out: see `findOverflowOffenders`.
 *
 * Like the render sweep, this uses `expect.soft` per route: a hard assertion
 * would stop at the first broken screen, and the point of a fleet sweep is to
 * report every broken one in a single run rather than one per fix cycle.
 *
 * ## No platform-scope exemption — and that is deliberate
 *
 * The render sweep exempts `/admin/tenants` and `/admin/partner-registry`
 * from its CONTENTS assertion, because what the seeded owner is owed there
 * (contents vs. a refusal) depends on which tenant happened to be seeded —
 * that is a fact about the fixture, not about the product. Horizontal
 * overflow has no such ambiguity: a refusal page is rendered HTML same as a
 * contents page, and it must not scroll sideways either. So this sweep
 * covers all static routes, platform-scoped ones included, with no
 * exemption.
 *
 * ## The viewport override
 *
 * The `read` project supplies `devices["Desktop Chrome"]` (1280×720) plus a
 * logged-in `storageState`; the session is inherited, the screen size is not.
 * Each width gets its own `test()` that calls `page.setViewportSize()`
 * directly (rather than a file-level `test.use({ viewport })`, which can only
 * express one fixed size for the whole file) — the same per-test override
 * pattern `admin-sidebar-long-content.e2e.ts` uses for the same reason.
 */
import { test, expect, type Page } from "./support/e2e-read-wave";

import {
  ADMIN_PAGES_ROOT,
  discoverAdminRoutes,
  findDetailAddress
} from "./support/admin-routes";
import {
  SEEDED_ACCESS_POLICY_CODE,
  seedInertAccessPolicy
} from "./support/e2e-access-policy";
import { provideTenant } from "./support/e2e-auth";
import {
  SEEDED_ERASURE_REQUEST_ID,
  seedErasureRequest
} from "./support/e2e-erasure-request";
import { seedRestrictedUser } from "./support/e2e-restricted-user";

// Each viewport gets its own `test()` below via `page.setViewportSize`, rather
// than a file-level `test.use({ viewport })`, because that API can only
// express one fixed viewport for the whole file/describe.
const VIEWPORTS = [
  {
    width: 320,
    height: 256,
    why: "400% zoom of 1280×1024, the width WCAG 1.4.10 names"
  },
  {
    width: 360,
    height: 640,
    why: "narrowest real phone width"
  },
  {
    width: 640,
    height: 360,
    why: "200% zoom of 1280×720"
  },
  {
    width: 768,
    height: 640,
    why: "tablet portrait"
  },
  {
    width: 1024,
    height: 640,
    why: "ahliweb/awcms#843 — where the topbar's account link overflowed"
  }
] as const;
const OVERFLOW_TOLERANCE_PX = 1;
const MAX_REPORTED_OFFENDERS = 5;

const tenantId = process.env.E2E_TENANT_ID;
const loginIdentifier = process.env.E2E_LOGIN_IDENTIFIER;
const password = process.env.E2E_PASSWORD;
const databaseUrl = process.env.DATABASE_URL;

// `DATABASE_URL` is part of "seeded" because the sweep writes its own fixture
// row (see the `beforeAll` below): without it the screens that only render a
// table once a row exists would be walked empty, and the sweep would pass for
// the wrong reason — which is how #1237 stayed hidden.
const seeded = Boolean(tenantId && loginIdentifier && password && databaseUrl);

const allRoutes = discoverAdminRoutes(ADMIN_PAGES_ROOT);
const routes = allRoutes.filter((route) => !route.dynamic);
const detailRoutes = allRoutes.filter((route) => route.dynamic);

/**
 * One thing that reaches past the viewport: an element's own box, or the
 * content of a box that is itself inside the screen (`content: true`).
 */
type Offender = {
  tag: string;
  identity: string;
  left: number;
  right: number;
  content: boolean;
};

/**
 * Collect up to `MAX_REPORTED_OFFENDERS` elements whose
 * `getBoundingClientRect().right` exceeds the viewport width, so a failure
 * message names actual culprits rather than just a scrollWidth number.
 *
 * An element inside a box that clips or scrolls sideways is left out (Issue
 * #2222). Its own edge is past the viewport, but it is not what widens the
 * page: a wide table in a `.table-scroll` wrapper scrolls inside the wrapper.
 * Before this, the first cells of such a table took every place in the list
 * on most screens at 320px, and the element that did widen the page was not
 * named. If the clipping box itself sticks out, it is listed in its own right.
 *
 * `left` is reported next to `right` because the pair gives the element's
 * width, which says whether it is too wide or only pushed too far.
 *
 * Text and generated content have no element of their own. A long word in a
 * block that fits the screen sticks out of the block, and no element's
 * rectangle shows it: `/admin/reporting` scrolled 22px sideways at 320px with
 * nothing in the list. So the innermost boxes whose CONTENT runs past the edge
 * are listed too, marked `content of`.
 */
async function findOverflowOffenders(
  page: Page,
  viewportWidth: number,
  limit: number
): Promise<Offender[]> {
  return page.evaluate(
    ({ viewportWidth, limit }) => {
      const offenders: {
        tag: string;
        identity: string;
        left: number;
        right: number;
        content: boolean;
      }[] = [];
      const reported: Element[] = [];

      const clippedByAnAncestor = (el: Element): boolean => {
        for (
          let box = el.parentElement;
          box && box !== document.body;
          box = box.parentElement
        ) {
          if (getComputedStyle(box).overflowX !== "visible") return true;
        }

        return false;
      };

      const identityOf = (el: Element): string => {
        const id = el.id ? `#${el.id}` : "";
        const cls =
          typeof el.className === "string" && el.className.trim()
            ? `.${el.className.trim().split(/\s+/).join(".")}`
            : "";

        return `${id}${cls}`;
      };

      for (const el of document.querySelectorAll("body *")) {
        if (offenders.length >= limit) break;

        const rect = el.getBoundingClientRect();
        if (rect.right <= viewportWidth) continue;
        if (clippedByAnAncestor(el)) continue;

        reported.push(el);
        offenders.push({
          tag: el.tagName.toLowerCase(),
          identity: identityOf(el),
          left: Math.round(rect.left),
          right: Math.round(rect.right),
          content: false
        });
      }

      // Boxes that fit the screen and hold something that does not. A box that
      // holds an element already listed is left out: that element is the
      // answer, and so is one inside a listed element.
      const holders: { el: Element; left: number; right: number }[] = [];

      for (const el of document.querySelectorAll("body *")) {
        const style = getComputedStyle(el);
        if (style.display === "inline" || style.overflowX !== "visible") {
          continue;
        }
        if (el.scrollWidth <= el.clientWidth + 1) continue;

        const rect = el.getBoundingClientRect();
        const contentRight = rect.left + el.clientLeft + el.scrollWidth;
        if (contentRight <= viewportWidth + 1) continue;
        if (clippedByAnAncestor(el)) continue;
        if (reported.some((box) => el.contains(box) || box.contains(el))) {
          continue;
        }

        holders.push({ el, left: rect.left, right: contentRight });
      }

      for (const holder of holders) {
        if (offenders.length >= limit) break;
        if (holders.some((o) => o !== holder && holder.el.contains(o.el))) {
          continue;
        }

        offenders.push({
          tag: holder.el.tagName.toLowerCase(),
          identity: identityOf(holder.el),
          left: Math.round(holder.left),
          right: Math.round(holder.right),
          content: true
        });
      }

      return offenders;
    },
    { viewportWidth, limit }
  );
}

/**
 * Below 768px each row of a stacked table is a card. A card reaches from edge to
 * edge of the box around its table, so that it stands in line with the rest of
 * the page, and holds everything in it: what does not fit is cut off.
 *
 * Returns how many cards were measured, so that the caller can tell a clean
 * sweep from one that looked at nothing.
 */
async function checkCards(
  page: Page,
  url: string,
  width: number
): Promise<number> {
  const { measured, wrong } = await page.evaluate(() => {
    const wrong = new Set<string>();
    let measured = 0;

    const rows = document.querySelectorAll<HTMLElement>(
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
    }

    return { measured, wrong: [...wrong] };
  });

  expect.soft(wrong, `${url} at ${width}px: cards that do not fit`).toEqual([]);

  return measured;
}

/**
 * Load one address and check that neither the page nor a card in it is wider
 * than its place. Returns how many cards were measured.
 */
async function checkFits(
  page: Page,
  url: string,
  source: string,
  width: number
): Promise<number> {
  const response = await page.goto(url);

  // A screen that fails to render at all is out of scope here —
  // `admin-screens-render.e2e.ts` is what asserts status/contents. This file
  // only has an opinion about width, and a non-200 page has no meaningful width
  // to assert about.
  if (response?.status() !== 200) return 0;

  const scrollWidth = await page.evaluate(
    () => document.documentElement.scrollWidth
  );

  if (scrollWidth > width + OVERFLOW_TOLERANCE_PX) {
    const offenders = await findOverflowOffenders(
      page,
      width,
      MAX_REPORTED_OFFENDERS
    );
    const offenderList = offenders
      .map(
        (o) =>
          `${o.content ? "content of " : ""}<${o.tag}${o.identity}> ` +
          `left=${o.left}px right=${o.right}px`
      )
      .join(", ");

    expect
      .soft(
        scrollWidth,
        `${url} (${source}) scrolls sideways at ${width}px: ` +
          `document.documentElement.scrollWidth is ${scrollWidth}px. ` +
          (offenders.length > 0
            ? `Sticking out past ${width}px: ${offenderList}.`
            : "Nothing was found past the edge: no element's own box, " +
              "and no box whose content runs past it.")
      )
      .toBeLessThanOrEqual(width + OVERFLOW_TOLERANCE_PX);
  }

  return checkCards(page, url, width);
}

// A table that renders only once a row exists cannot overflow on the empty
// fresh database CI bootstraps. `/admin/access-policies` is the case that
// stayed hidden that way (Issue #1237: `scrollWidth` 654px at 360px with one
// stored policy), and `/admin/subject-requests` stayed hidden longer (Issue
// #2280). Neither row can change another spec's expectations — their files in
// `support/` say why — and they are written straight to the database because a
// read-wave spec may not mutate through the app.
test.beforeAll(async () => {
  if (!seeded) return;

  await seedInertAccessPolicy(databaseUrl!, tenantId!);
  await seedErasureRequest(databaseUrl!, tenantId!, loginIdentifier!);
});

test.describe("every admin screen fits its target viewport", () => {
  test.skip(
    !seeded,
    "requires a seeded tenant and DATABASE_URL — CI e2e-smoke provides both"
  );

  test("the seeded policy row is on the screen the sweep is about to measure", async ({
    page
  }) => {
    await page.goto("/admin/access-policies");

    await expect(page.locator("#access-policies-table")).toContainText(
      SEEDED_ACCESS_POLICY_CODE
    );
  });

  test("the route walk found the screens", () => {
    // Same guard as the render sweep: if the walk stops matching, every check
    // below silently passes by having nothing to do.
    expect(
      routes.length,
      "no static admin screens were discovered under src/pages/admin"
    ).toBeGreaterThan(40);
  });

  for (const { width, height, why } of VIEWPORTS) {
    test(`no static admin screen scrolls sideways at ${width}px (${why})`, async ({
      page
    }) => {
      test.setTimeout(180_000);
      // Already authenticated as the owner: the `setup` project logged in
      // once and this project reuses that session. See
      // `tests/e2e/auth.setup.ts`.
      await page.setViewportSize({ width, height });

      let cards = 0;

      for (const route of routes) {
        cards += await checkFits(page, route.url, route.source, width);
      }

      if (width < 768) {
        expect(cards, "the sweep measured hardly any card").toBeGreaterThan(50);
      }
    });
  }

  for (const locale of ["id", "en"]) {
    test(`no admin screen with an id scrolls sideways at 320px, in "${locale}"`, async ({
      page,
      context,
      baseURL
    }) => {
      test.setTimeout(180_000);
      await context.addCookies([
        { name: "awcms_locale", value: locale, url: baseURL! }
      ]);
      await page.setViewportSize(VIEWPORTS[0]);

      for (const route of detailRoutes) {
        const url = await findDetailAddress(page, route, allRoutes);

        expect
          .soft(url, `${route.url}: its listing links to no such screen`)
          .toBeTruthy();
        if (url) await checkFits(page, url, route.source, VIEWPORTS[0].width);
      }
    });
  }
});

test.describe("a person who may decide an erasure request", () => {
  test.skip(
    !seeded,
    "requires a seeded tenant and DATABASE_URL — CI e2e-smoke provides both"
  );

  // Somebody other than the shared owner, who never sees the two buttons, so
  // this must not inherit the session the `read` project supplies.
  test.use({ storageState: { cookies: [], origins: [] } });

  test("reads the request and reaches both buttons at 320px", async ({
    page
  }) => {
    const { width } = VIEWPORTS[0];
    const checker = await seedRestrictedUser(
      databaseUrl!,
      tenantId!,
      "erasure-checker"
    );

    await page.goto("/login");
    await provideTenant(page, tenantId!);
    await page.locator("#login-identifier").fill(checker.loginIdentifier);
    await page.locator("#password").fill(checker.password);
    await page.locator("#login-submit").click();
    await page.waitForURL("**/admin");

    await page.setViewportSize({ width, height: 640 });
    const url = "/admin/subject-requests";
    const cards = await checkFits(page, url, "subject-requests.astro", width);

    expect.soft(cards, "one card that waits, and one in the log").toBe(2);

    const request = `[data-request-id="${SEEDED_ERASURE_REQUEST_ID}"]`;

    for (const decision of ["approve", "reject"]) {
      const button = page.locator(`${request}[data-decision="${decision}"]`);
      const box = (await button.boundingBox())!;

      expect
        .soft(box.x, `"${decision}" starts inside the window`)
        .toBeGreaterThanOrEqual(0);
      expect
        .soft(box.x + box.width, `"${decision}" ends inside the window`)
        .toBeLessThanOrEqual(width);
      // Nothing lies over it. A trial stops before the click itself, which
      // would ask for a reason and then decide the request.
      await button.click({ trial: true });
    }

    // The list of what an approval writes holds the longest words of the card.
    await page.locator(`tr${request} summary`).click();
    await checkCards(page, `${url} with the list open`, width);
  });
});
