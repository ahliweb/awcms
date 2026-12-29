import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Which e2e specs may run while the tenant is pristine, and which are allowed
 * to change it underneath everyone else.
 *
 * ## The failure this exists to prevent
 *
 * Every spec shares ONE seeded tenant. With `fullyParallel: true` a spec that
 * writes runs interleaved with specs that read, and the reader sees a tenant
 * that nobody described. Two real instances, both diagnosed the hard way:
 *
 * - `admin-roles.e2e.ts` creates a role. The "Assign" picker on `/admin/users`
 *   lists EVERY role in the tenant, so its default option was sometimes a role
 *   the owner did not hold — the assignment then legitimately succeeded and the
 *   spec expecting `409` failed with `200`. Nothing was broken; the expectation
 *   depended on state another file mutates.
 * - `admin-modules-toggle.e2e.ts` deliberately DISABLES `reporting`, and
 *   `/admin` authorizes on `reporting.dashboard.read`. Any read sweep
 *   overlapping that window sees the dashboard deny — correctly. That is what
 *   kept a working read-only sweep off `main`.
 *
 * The second one matters more than it looks. It is not only a flake: it is why
 * the two sweeps already shipped are **accidentally immune rather than
 * correct**. `admin-screens-render` asserted only `200`, and a denied screen
 * returns `200`; `admin-deny-path` expects denial, which a disabled module also
 * produces. Both would have stayed green while a module toggle broke a screen
 * for real. Neither could be tightened while a mutator might be running.
 *
 * ## Two waves, ordered by Playwright's own dependency graph
 *
 * `setup` → `read` → `write`. The read wave gets the tenant as the bootstrap
 * left it; the write wave runs afterwards and may do as it likes. Within each
 * wave everything is still parallel, so the cost is one barrier, not
 * serialization.
 *
 * Reads run FIRST rather than last on purpose. Running them last would depend
 * on every mutator reverting cleanly, which is true today (the module toggle is
 * self-reversing) but is an invariant nobody could enforce — a mutator that
 * fails halfway leaves residue by definition, and the reader would then be
 * asserting against the wreckage of a different failure.
 *
 * ## Why a list, and what stops the list from rotting
 *
 * A list is normally the wrong answer in this repo — a gate that checks its own
 * matrix rather than what exists is the recurring failure here. So this list is
 * held to what exists from both directions:
 *
 * 1. `tests/e2e-wave-classification.test.ts` requires every `*.e2e.ts` on disk
 *    to appear in exactly one wave. A new spec fails CI until its author
 *    decides which it is — the decision cannot be skipped, only made.
 * 2. Membership of the read wave is enforced at RUN TIME, not by trusting the
 *    label: read-wave specs import `test` from `./e2e-read-wave`, which fails
 *    any test that issues a mutating request to the app. A spec that quietly
 *    starts writing turns red in its own file rather than in somebody else's.
 *
 * (2) is the part that makes this more than bookkeeping. The classification
 * below is a claim; the fixture is what checks it.
 */

/**
 * Specs that only READ tenant state — they may log in, and they may seed their
 * own fixture rows directly through the database, but they must not drive the
 * app into changing anything.
 *
 * Direct fixture seeding is deliberately still allowed here: `seedRestrictedUser`
 * writes a role holding nothing, which no other spec's expectation depends on.
 * The rule these specs are held to is about mutations made THROUGH the app,
 * because those are the ones that change what another spec's screen renders.
 */
export const CENTRAL_READ_WAVE: readonly string[] = [
  // ahliweb/awcms#877 — `@axe-core/playwright` smoke over representative
  // routes changed by epic #858, plus the ADR-0125 ConfirmDialog/ReasonPanel
  // opened-then-cancelled. Every mutation it might otherwise attempt is
  // cancelled before any request is sent, so it belongs here rather than in
  // WRITE_WAVE.
  "a11y-axe.e2e.ts",
  "admin-deny-path.e2e.ts",
  // Issue #1162 — `/admin/email-queue`, `/admin/email-webhooks` and
  // `/admin/email-senders` at 360px with axe (light and dark). Its two queue
  // rows are terminal and seeded straight to the database; GETs only.
  "admin-email-screens.e2e.ts",
  // ahliweb/awcms#831 — injects a synthetic `.cell-muted` element via
  // `page.evaluate` (a client-side DOM mutation only) to assert the CSS
  // contract; it sends no non-GET request of its own beyond the shared
  // `setup` project's login.
  "admin-sidebar-long-content.e2e.ts",
  "admin-offices.e2e.ts",
  "admin-read-only-access.e2e.ts",
  "admin-screens-render.e2e.ts",
  "cwv-lab.e2e.ts",
  "login.e2e.ts",
  // Issue #1224 — a double click and an Enter on `/login`. The login request is
  // fulfilled by the spec itself (a delayed 401), so no session is minted.
  "login-double-submit.e2e.ts",
  // Issue #1365 — the `/login` second-factor step. Both API answers are
  // fulfilled by the spec itself, so no session is minted.
  "login-mfa.e2e.ts",
  // Issue #1425 — the `/login` pre-session enrolment step, same arrangement:
  // every API answer is fulfilled by the spec.
  "login-mfa-enrolment.e2e.ts",
  "not-found.e2e.ts",
  // Anonymous GETs against the public blog. Read-wave in the strictest sense:
  // it never logs in and never touches tenant state, and it needs no content
  // fixture because an empty blog index is itself a `200`.
  "public-blog-locale-prefix.e2e.ts",
  // Issue #1369 — the public reading-preferences panel: opens it, flips each
  // preference, reloads, runs axe. Everything it stores is in the browser's own
  // `localStorage`; it sends no request that changes tenant state.
  "public-reading-preferences.e2e.ts",
  "responsive-360.e2e.ts"
];

/**
 * Specs that change tenant-wide state through the app.
 *
 * `admin-abac-policies.e2e.ts` is the sharpest of them — it authors a **deny**
 * policy and toggles it, and ABAC deny is evaluated for every request in the
 * tenant. `admin-modules-toggle.e2e.ts` and `admin-roles.e2e.ts` are the two
 * that have actually broken other specs. The `*-create` / `*-edit` pair only
 * append rows, which no reader here counts, but they belong to the same wave
 * because "appends only" is a property that quietly stops being true.
 */
export const CENTRAL_WRITE_WAVE: readonly string[] = [
  "admin-abac-policies.e2e.ts",
  "admin-channel-accounts.e2e.ts",
  // Issue #2494 — seeds one waiting commission step and decides it from the
  // screen.
  "admin-commission-holds.e2e.ts",
  // Nothing here mutates — every request it sends is refused by construction —
  // but it sends non-GET requests, and classifying by what a spec ATTEMPTS
  // rather than by what it happens to achieve is the rule that stays true when
  // a defect makes the attempt succeed. That is the case it exists to catch.
  "api-authorization-first.e2e.ts",
  "api-body-auth-boundary.e2e.ts",
  // Submits forms with the page scripts blocked. The admin case sends a POST the
  // app ignores, which the read-wave fixture would still refuse.
  "forms-before-script.e2e.ts",
  "admin-email-templates-create.e2e.ts",
  "admin-modules-toggle.e2e.ts",
  // Issue #1221 — drives the media uploader with an oversize JPEG and GIF. The
  // upload endpoints are mocked with `page.route` and never reach the app, but
  // it ATTEMPTS non-GET requests to them, which is what classifies it.
  "media-upload-compression.e2e.ts",
  "admin-offices-create.e2e.ts",
  // Issue #1224 — double click + Enter on the create form: exactly one POST and
  // one new row. Creates an office through the app.
  "admin-offices-double-submit.e2e.ts",
  "admin-offices-edit.e2e.ts",
  "admin-profiles-create.e2e.ts",
  "admin-roles.e2e.ts",
  "admin-users.e2e.ts"
];

/**
 * A spec may declare its own wave (Issue #1463's sibling, #1464, epic #1356).
 *
 * The central lists above are edited by every spec author, so a sync that adds
 * an upstream spec conflicts there. A spec can instead carry ONE header line:
 *
 *     // @e2e-wave: read
 *     // @e2e-wave: write
 *
 * Both sources are read during the transition and are held to the same two
 * checks as before (`tests/e2e-wave-classification.test.ts`): every spec on
 * disk is in exactly one wave, and a read-wave spec imports the guarded `test`.
 * Central ceiling: a declaration can only ADD a spec to a wave. It cannot move
 * a spec the central lists already classify (that is "two places" and fails),
 * cannot name any wave but `read`/`write`, and a marker in a file that is not a
 * `*.e2e.ts` spec names nothing and fails. A deployment that declares nothing
 * is classified by the central lists alone, exactly as before.
 */
export type E2eWave = "read" | "write";

const WAVE_MARKER = /^\/\/ @e2e-wave:[ \t]*(.*?)[ \t]*$/gm;

/** Every wave marker in a file's text, in order, as written. */
export function waveMarkers(source: string): string[] {
  return [...source.matchAll(WAVE_MARKER)].map((match) => match[1] ?? "");
}

export type WaveResolution = {
  read: string[];
  write: string[];
  problems: string[];
};

/**
 * Merge the central lists with the specs' own declarations. Pure, so a test can
 * plant a bad declaration instead of editing a real spec.
 */
export function resolveWaves(
  files: readonly { name: string; source: string }[],
  centralRead: readonly string[],
  centralWrite: readonly string[]
): WaveResolution {
  const read = [...centralRead];
  const write = [...centralWrite];
  const problems: string[] = [];
  const central = new Set([...centralRead, ...centralWrite]);

  for (const file of files) {
    const markers = waveMarkers(file.source);

    if (markers.length === 0) continue;

    if (!file.name.endsWith(".e2e.ts")) {
      problems.push(
        `${file.name} carries an @e2e-wave marker but is not a *.e2e.ts spec, ` +
          "so the marker names nothing."
      );
      continue;
    }

    if (markers.length > 1) {
      problems.push(`${file.name} declares its wave more than once.`);
      continue;
    }

    const wave = markers[0];

    if (wave !== "read" && wave !== "write") {
      problems.push(
        `${file.name} declares wave "${wave}"; only "read" or "write" exist.`
      );
      continue;
    }

    if (central.has(file.name)) {
      problems.push(
        `${file.name} is classified in the central lists AND declares ` +
          `"${wave}". Keep it in exactly one place.`
      );
      continue;
    }

    (wave === "read" ? read : write).push(file.name);
  }

  return { read, write, problems };
}

const E2E_DIR = path.dirname(new URL(import.meta.url).pathname);

/** The spec directory's files, read at load time (the config imports this). */
export function readSpecFiles(
  dir: string = path.resolve(E2E_DIR, "..")
): { name: string; source: string }[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => ({
      name,
      source: readFileSync(path.join(dir, name), "utf8")
    }));
}

const resolved = resolveWaves(
  readSpecFiles(),
  CENTRAL_READ_WAVE,
  CENTRAL_WRITE_WAVE
);

/** Effective read wave: central lists plus declarations. */
export const READ_WAVE: readonly string[] = resolved.read;
/** Effective write wave: central lists plus declarations. */
export const WRITE_WAVE: readonly string[] = resolved.write;
/** Problems found while merging; the classification test asserts it is empty. */
export const WAVE_DECLARATION_PROBLEMS: readonly string[] = resolved.problems;

/** Glob form, for a Playwright project's `testMatch`. */
export function waveTestMatch(wave: readonly string[]): string[] {
  return wave.map((file) => `**/${file}`);
}
