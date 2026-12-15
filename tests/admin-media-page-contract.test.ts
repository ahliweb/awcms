/**
 * `/admin/media` gates against the endpoints it drives, and is explicit about
 * the permissions it deliberately does NOT drive.
 *
 * Sixth of the admin page contracts, and the one that closes ADR-0021's first
 * criterion: after this, no module in this base is without a screen.
 *
 * What is specific here is that this page could not have existed before its
 * three ADR-0056 steps landed. So the assertions run in both directions: the
 * page drives exactly the permissions that are now enforced, and the ones it
 * skips are skipped for a stated reason rather than missed.
 *
 * Issue #595 moved `media.create` from the second set to the first — see the
 * note on `DELIBERATE_ABSENCES` for why that is a reversal with a reason and
 * not an erosion of the contract.
 *
 * Three traps specific to this module:
 *
 * - **`media.attach`/`media.detach` are REVOKED** (`sql/087`). A control gated
 *   on either would deny every caller including the owner, because no migration
 *   seeds them any more — the latent-authz shape, arrived at from the other
 *   direction than usual.
 * - **`enforcement.enable` is one-way and tenant-wide.** It is not an object
 *   action, and a button for it beside a row of thumbnails would misrepresent
 *   what it does. There is deliberately no `enforcement.disable` anywhere.
 * - **No `<img>` preview.** A registry row can be `pending_upload` or `failed`
 *   — the bytes may be absent, unverified, or the very thing the operator came
 *   to remove. Rendering them shows a policy-violating image one more time, to
 *   the person removing it.
 *
 * Pure — no database, no network. Runs in `quality` on every PR.
 */
import { readFile } from "node:fs/promises";

import { describe, expect, test } from "bun:test";

import { stripComments } from "../scripts/lib/source-text";
import { listModules } from "../src/modules";
import { SIDEBAR_LABELS } from "../src/modules/module-management/domain/sidebar-menu";

const PAGE = "src/pages/admin/media.astro";
const LIST_ROUTE = "src/pages/api/v1/media/objects/list.ts";
const DELETE_ROUTE = "src/pages/api/v1/media/objects/[id].ts";
const RESTORE_ROUTE = "src/pages/api/v1/media/objects/[id]/restore.ts";
const PURGE_ROUTE = "src/pages/api/v1/media/objects/[id]/purge.ts";
/** Issue #595 — the uploader's first step, which enforces `media.create`. */
const UPLOAD_SESSION_ROUTE =
  "src/pages/api/v1/media/news-images/upload-sessions/index.ts";

/** The uploader's second step; its `verify` guard lives in the application. */
const FINALIZE_GUARD_SOURCE =
  "src/modules/media-library/application/media-finalize-upload-session.ts";
/** The uploader's failure cleanup, guarded by `cancel`. */
const CANCEL_ROUTE =
  "src/pages/api/v1/media/news-images/upload-sessions/[id]/cancel.ts";

/** ADR-0186 slice S4 — the Download action's endpoint, which enforces `media.download`. */
const DOWNLOAD_ROUTE = "src/pages/api/v1/media/objects/[id]/download-url.ts";

const ROUTES = [
  DOWNLOAD_ROUTE,
  LIST_ROUTE,
  DELETE_ROUTE,
  RESTORE_ROUTE,
  PURGE_ROUTE,
  UPLOAD_SESSION_ROUTE,
  FINALIZE_GUARD_SOURCE,
  CANCEL_ROUTE
];

/** Exactly what the page gates on, enumerated so an addition is loud. */
const PAGE_KEYS = [
  "media_library.media.create",
  "media_library.media.delete",
  "media_library.media.purge",
  "media_library.media.read",
  "media_library.media.restore",
  // Issue #615 — the rights editor. Its surface (`PATCH .../objects/{id}`) and
  // its permission (`sql/137`) landed in the same change as this key, which is
  // the rule `media-permissions.ts` records after two keys survived three
  // reviews by being declared ahead of any code that checked them.
  "media_library.media.update",
  // The uploader is three endpoints behind three keys; the panel renders only
  // when the caller holds all of them (see `media.astro`'s header).
  "media_library.media.verify",
  "media_library.media.cancel",
  // Issue #794 — split OUT of `update` above, so the rights-verification
  // control can be disabled for a caller the endpoint would 403 for.
  "media_library.media.adjudicate_rights",
  // ADR-0186 slice S4 — the Download action on a private row. Enforced by the
  // mint endpoint (slice S2); the page only decides whether to OFFER the button.
  "media_library.media.download"
] as const;

/**
 * Declared and enforced, deliberately not on this page — see the header.
 *
 * `media.create` LEFT this list in Issue #595. ADR-0056 excluded it on a
 * specific objection — "a button that starts a session this page cannot finish
 * would leave `pending_upload` rows behind on every misclick" — and the
 * uploader is built to answer exactly that: every failure path cancels the
 * session it created, which `tests/media-upload-client.test.ts` pins per step.
 * The objection was about an unfinished flow, not about the screen, so it stops
 * applying once the flow finishes.
 *
 * `verify`/`cancel` LEFT this list too: they guard the uploader's finalize and
 * failure-cleanup calls, so a caller holding `create` without them started
 * sessions it could neither finish nor cancel. They are page gates now, and
 * the uploader renders only for a caller holding all three.
 */
const DELIBERATE_ABSENCES = [
  "media_library.enforcement.read",
  "media_library.enforcement.enable"
] as const;

type Triple = `${string}.${string}.${string}`;

/**
 * Both spellings, and issue #450 is why the second exists: a screen routed
 * through `loadAdminScreen` states its guards as `AccessRequest` object
 * literals — the SAME shape the routes use — instead of `permissionKey(...)`.
 *
 * Reading only the old spelling would have made this test demand the screen
 * keep deciding access from the raw grant set, which is the defect. A contract
 * test must pin the PROPERTY (this screen gates exactly the lifecycle four),
 * never the syntax that happened to express it.
 */
function pageTriplesFrom(source: string): Set<Triple> {
  const found = guardTriplesFrom(source);
  const pattern =
    /permissionKey\(\s*"([a-z_]+)",\s*"([a-z_]+)",\s*"([a-z_]+)"\s*\)/g;

  for (const match of source.matchAll(pattern)) {
    found.add(`${match[1]}.${match[2]}.${match[3]}` as Triple);
  }

  return found;
}

function guardTriplesFrom(source: string): Set<Triple> {
  const found = new Set<Triple>();
  // Both spellings: these routes use the shared activity-code constant, and a
  // literal-only regex would see zero guards and pass vacuously.
  //
  // `action` itself has two shapes, kept since Issue #794 even though the
  // route that motivated the second shape no longer needs it: a plain string
  // literal (every guard today), or the ternary form
  // `moduleKey/activityCode/action: cond ? "x" : "y"` a body-dependent FUNCTION
  // guard would use. `PATCH .../objects/{id}` used exactly that ternary in its
  // first cut (ADR-0121) — `authorize` was a function picking `update` vs
  // `adjudicate_rights` from the parsed body — which turned out to be a live
  // authorization-bypass bug (an invalid body skipped `authorizeInTransaction`
  // entirely) and was reverted. The route's CURRENT guard is a static any-of
  // ARRAY (`authorize: [{..., action: "update"}, {..., action:
  // "adjudicate_rights"}]`, two plain literals, no ternary) as the primary
  // gate, plus two independent `authorizeInTransaction` calls inside the
  // handler — one per field group the body actually touches, each also a
  // plain literal. Every one of those four call sites matches this pattern's
  // FIRST alternative on its own. The ternary alternative is kept regardless:
  // deleting it would make this scanner blind to `update` the instant some
  // future body-dependent guard reintroduces that shape, which is exactly the
  // class of defect a source-regex test can introduce by only ever being
  // pared down to the pattern it currently sees.
  const pattern =
    /moduleKey:\s*"([a-z_]+)",\s*activityCode:\s*(?:MEDIA_PERMISSION_ACTIVITY_CODE|"([a-z_]+)"),\s*action:\s*(?:"([a-z_]+)"|[^{}]*?\?\s*"([a-z_]+)"\s*:\s*"([a-z_]+)")/g;

  for (const match of source.matchAll(pattern)) {
    const activityCode = match[2] ?? "media";

    if (match[3]) {
      found.add(`${match[1]}.${activityCode}.${match[3]}` as Triple);
    } else if (match[4] && match[5]) {
      found.add(`${match[1]}.${activityCode}.${match[4]}` as Triple);
      found.add(`${match[1]}.${activityCode}.${match[5]}` as Triple);
    }
  }

  return found;
}

function declaredTriples(): Set<Triple> {
  return new Set<Triple>(
    (listModules()
      .find((module) => module.key === "media_library")
      ?.permissions?.map(
        (permission) =>
          `media_library.${permission.activityCode}.${permission.action}`
      ) ?? []) as Triple[]
  );
}

describe("/admin/media permission gates", () => {
  test("every key the page gates on is one its endpoints actually enforce", async () => {
    const pageKeys = pageTriplesFrom(await readFile(PAGE, "utf8"));
    expect(pageKeys.size).toBe(PAGE_KEYS.length);

    const enforced = new Set<Triple>();
    for (const route of ROUTES) {
      for (const triple of guardTriplesFrom(await readFile(route, "utf8"))) {
        enforced.add(triple);
      }
    }

    // Non-vacuous: an empty `enforced` would make the subset check pass while
    // proving nothing, the shape of gate this repo has been burned by.
    expect(enforced.size).toBe(10);

    expect([...pageKeys].filter((key) => !enforced.has(key))).toEqual([]);
  });

  test("and is declared by the module descriptor, so a migration seeds it", async () => {
    const declared = declaredTriples();
    expect(declared.size).toBe(12);

    const missing = [...pageTriplesFrom(await readFile(PAGE, "utf8"))].filter(
      (key) => !declared.has(key)
    );

    expect(missing).toEqual([]);
  });

  test("the page claims exactly the lifecycle six plus read", async () => {
    const pageKeys = pageTriplesFrom(await readFile(PAGE, "utf8"));

    expect([...pageKeys].sort()).toEqual([...PAGE_KEYS].sort());
  });

  test("the revoked attach/detach appear nowhere on the page", async () => {
    const page = await readFile(PAGE, "utf8");
    const declared = declaredTriples();

    // Revoked by sql/087 — a control gated on either would deny every caller
    // including the owner, because nothing seeds them any more.
    for (const action of ["attach", "detach"]) {
      expect(declared.has(`media_library.media.${action}` as Triple)).toBe(
        false
      );
      expect(page).not.toContain(`"media", "${action}"`);
    }
  });

  test("the deliberate absences stay absent, and stay enforced elsewhere", async () => {
    const page = await readFile(PAGE, "utf8");
    const pageKeys = pageTriplesFrom(page);
    const declared = declaredTriples();

    for (const key of DELIBERATE_ABSENCES) {
      // Still real: each is declared, seeded, and enforced by its own route.
      // These are decisions about scope, not permissions left dangling.
      expect(declared.has(key as Triple)).toBe(true);
      expect(pageKeys.has(key as Triple)).toBe(false);
    }

    // And the page says why, so the split survives the next reader.
    expect(page).toContain("ONE-WAY");

    // The reversal is explained too: `media.create` left this list only
    // because the objection behind it — sessions this page cannot finish —
    // was answered, and the page has to keep saying so.
    expect(page).toContain("every failure path cancels the session");
  });

  test("there is no enforcement.disable to gate on, and never may be", () => {
    const declared = declaredTriples();

    expect(declared.has("media_library.enforcement.disable" as Triple)).toBe(
      false
    );
  });
});

describe("/admin/media behaviour", () => {
  test("the page never mutates directly — it posts to the guarded endpoints", async () => {
    const page = await readFile(PAGE, "utf8");

    // No SQL write anywhere in the screen: every change goes out over fetch, so
    // the endpoints' audit rows and idempotency records cannot be bypassed.
    expect(page).not.toMatch(
      /\b(INSERT\s+INTO|UPDATE\s+awcms_|DELETE\s+FROM)/i
    );

    expect(page).toContain("/api/v1/media/objects/${id}`");
    expect(page).toContain("/api/v1/media/objects/${id}/restore`");
    expect(page).toContain("/api/v1/media/objects/${id}/purge`");
  });

  test("all three mutations carry an Idempotency-Key, because all three require one", async () => {
    const page = await readFile(PAGE, "utf8");

    for (const route of [DELETE_ROUTE, RESTORE_ROUTE, PURGE_ROUTE]) {
      expect(await readFile(route, "utf8")).toContain("IDEMPOTENCY_REQUIRED");
    }

    // Spelled once, applied by every call. Unlike `/admin/blog` there is no
    // opt-out here, and unlike `/admin/sync` there is no endpoint that declines
    // the header.
    expect(page).toContain('"Idempotency-Key": crypto.randomUUID()');
    expect(page).not.toContain("idempotent: false");

    // Delete (Issue #854 part 3) now opts in via the presence-only
    // `data-reason-idempotent` attribute on its `ReasonPanel` opener, so it
    // no longer calls the inline `idempotency()` helper — three call sites
    // remain: restore, purge, and Issue #615's rights PATCH.
    expect([...page.matchAll(/(?<!function )idempotency\(\)/g)].length).toBe(3);

    const deleteButton = page.slice(
      page.indexOf("data-reason-action={`/api/v1/media/objects/${item.id}`}")
    );
    expect(deleteButton.slice(0, deleteButton.indexOf("</button>"))).toContain(
      "data-reason-idempotent"
    );
  });

  test("no <img> renders registry bytes", async () => {
    const page = await readFile(PAGE, "utf8");

    // Scoped to the TEMPLATE, not the whole file: the frontmatter comment
    // explains this rule and names the tag while doing so, which would fail
    // the assertion for the opposite of the reason it exists.
    const template = page.slice(page.indexOf("\n---\n", 4) + 5);
    expect(template).toContain("<AdminLayout");

    // A row can be `pending_upload` or `failed`: the bytes may be absent,
    // unverified, or the very thing the operator is here to delete.
    expect(template).not.toMatch(/<img\b/i);
    expect(template).not.toContain("item.publicUrl");
  });

  test("caller-supplied text is escaped, never interpolated as markup", async () => {
    const page = await readFile(PAGE, "utf8");

    // A filename reaches this table verbatim from whoever uploaded it.
    expect(page).toContain("set:text={item.originalFilename");
    expect(page).toContain("set:text={item.objectKey}");
    expect(page).not.toContain("set:html");
  });

  test("reads run in one transaction and page by keyset, not offset", async () => {
    const page = await readFile(PAGE, "utf8");

    expect(page).toContain("withTenantOrThrow");
    expect(page).toContain("decodeKeysetCursor");

    // Case-sensitive on the SQL keyword, plus the query parameter a page-number
    // pager would need. A case-insensitive `\boffset\b` would match this
    // screen's own comment explaining why it does NOT use one.
    expect(page).not.toMatch(/\bOFFSET\b/);
    expect(page).not.toContain('"offset"');
    expect(page).not.toContain("offset=");
    // Concurrent queries on one transaction connection leak it.
    expect(page).not.toContain("Promise.all");
  });

  test("a load failure renders as a failure, never as an empty library", async () => {
    const page = await readFile(PAGE, "utf8");

    expect(page).toContain("loadError");
    expect(page).toContain("logAdminPageError");
    expect(page).toContain("not an empty library");
  });

  test("the delete bound comes from the constant the validator enforces", async () => {
    const page = await readFile(PAGE, "utf8");

    expect(page).toContain("MAX_DELETE_REASON_LENGTH");
    // A hand-typed number drifts into the browser accepting what the server
    // rejects with a 400 the author cannot act on.
    expect(page).not.toMatch(/at most 500 characters/);

    const validation = await readFile(
      "src/modules/media-library/domain/media-lifecycle-validation.ts",
      "utf8"
    );
    expect(validation).toContain("export const MAX_DELETE_REASON_LENGTH");
  });

  test("the purge failure that retrying cannot fix is named", async () => {
    const page = await readFile(PAGE, "utf8");

    // "Please try again" is wrong for a live foreign key — retrying will never
    // succeed, and the caller has an action available.
    expect(page).toContain("MEDIA_OBJECT_REFERENCED");
    expect(page).toContain("Remove that reference first");
  });
});

describe("/admin/media private objects (ADR-0186 slice S4)", () => {
  /** The TEMPLATE only: the frontmatter comment names tags and fields while explaining why they are absent. */
  async function template(): Promise<string> {
    const page = await readFile(PAGE, "utf8");

    return page.slice(page.indexOf("\n---\n", 4) + 5);
  }

  test("every row shows its class as TEXT in its own column, never as colour alone", async () => {
    const page = await template();

    expect(page).toContain('<th scope="col">{t("Visibility")}</th>');
    expect(page).toContain("data-visibility={item.visibility}");
    expect(page).toContain("{visibilityLabel(item.visibility)}");
    // Stacked-table label for the 360 px layout.
    expect(page).toContain('data-label={t("Visibility")}');
    // The two classes are a closed enum rendered through a label map.
    const source = await readFile(PAGE, "utf8");

    expect(source).toContain("const VISIBILITY_LABEL");
    expect(source).toContain('private: t("Private")');
    expect(source).toContain('public: t("Public")');
  });

  test("no URL, bucket or key-signing material is printed for ANY row, so there is nothing to copy", async () => {
    const page = await template();
    const source = await readFile(PAGE, "utf8");

    expect(page).not.toContain("publicUrl");
    expect(page).not.toContain("item.bucketName");
    expect(page).not.toMatch(/clipboard|copy-url|copyUrl|data-copy/i);
    // The only `href`s are this page's own links (rights editor, paging, reset).
    for (const match of page.matchAll(/href=\{?["`]?([^"`}\s>]+)/g)) {
      expect(match[1]!.startsWith("http")).toBe(false);
    }
    // And the page never builds a URL of a private object itself.
    expect(source).not.toContain("buildNewsMediaPublicUrl");
    expect(source).not.toContain("resolveNewsMediaR2PrivateConfig");
  });

  test("Download is offered only on a LIVE, VERIFIED, PRIVATE row, and only to a media.download holder with a ready private bucket", async () => {
    const source = await readFile(PAGE, "utf8");
    const page = await template();

    // Decided by the chokepoint, like every other flag on this screen.
    expect(source).toMatch(
      /canDownload: await canShow\(\{\s*moduleKey: "media_library",\s*activityCode: "media",\s*action: "download"\s*\}\)/
    );
    expect(source).toContain(
      "const showDownload = canDownload && privateAvailable;"
    );
    expect(source).toContain("evaluatePrivateMediaReadiness().ready");

    const block = page.slice(page.indexOf("{showDownload &&\n"));
    const button = block.slice(0, block.indexOf("</button>"));

    expect(button).toContain('item.visibility === "private"');
    expect(button).toContain('item.status === "verified"');
    expect(button).toContain("item.deletedAt === null");
    expect(button).toContain("media-download-btn");
    // The accessible name starts with the visible word and names the object.
    expect(button).toContain('t("Download {label}"');
    expect(button).toContain('{t("Download")}');
    // The Actions column exists for a caller whose ONLY action is Download.
    expect(source).toMatch(
      /canActOnAny =\s*canDelete \|\| canRestore \|\| canPurge \|\| canUpdate \|\| showDownload/
    );
  });

  test("the page only offers a button: the mint endpoint, not the page, enforces media.download", async () => {
    const route = await readFile(DOWNLOAD_ROUTE, "utf8");

    expect(route).toContain('action: "download"');
    expect(route).toContain("authorize:");
    // No other route on this screen reads the permission to decide anything.
    for (const other of [
      LIST_ROUTE,
      DELETE_ROUTE,
      RESTORE_ROUTE,
      PURGE_ROUTE
    ]) {
      expect(await readFile(other, "utf8")).not.toContain('"download"');
    }
  });

  test("the download call carries NO Idempotency-Key and the endpoint declares none", async () => {
    const source = await readFile(PAGE, "utf8");
    const route = await readFile(DOWNLOAD_ROUTE, "utf8");
    // Comments explain the omission and name the header; code must not.
    const client = stripComments(
      await readFile("src/lib/ui/media-download-client.ts", "utf8")
    );

    // ADR-0186 section 6: no resource state changes, a replay mints a new link.
    expect(route).not.toContain("IDEMPOTENCY_REQUIRED");
    expect(client).not.toMatch(/Idempotency-Key|crypto\.randomUUID/);

    // The handler beside it is not one of the page's three idempotent calls.
    const handler = source.slice(
      source.indexOf('onAction(".media-download-btn"'),
      source.indexOf('onAction(".media-restore-btn"')
    );

    expect(handler).toContain(
      "downloadPrivateObject(id, browserDownloadDeps())"
    );
    expect(handler).not.toContain("idempotency()");
  });

  test("the script uses the shared client and never prints, stores or logs the link", async () => {
    const source = await readFile(PAGE, "utf8");
    const handler = source.slice(
      source.indexOf('onAction(".media-download-btn"'),
      source.indexOf('onAction(".media-restore-btn"')
    );

    expect(handler.length).toBeGreaterThan(200);
    expect(handler).not.toMatch(
      /console\.|localStorage|sessionStorage|\.href\b|innerHTML/
    );
    // The outcome is a fixed category, worded from server-translated messages.
    expect(handler).toContain("downloadMessages[outcome.kind]");
  });

  test("the upload visibility choice is offered only where private media is ready, defaults to public, and says it is permanent", async () => {
    const page = await template();
    const select = page.slice(page.indexOf("{privateAvailable && ("));

    expect(select.slice(0, select.indexOf("</select>"))).toContain(
      '<option value="public" selected>'
    );
    expect(select.slice(0, select.indexOf("</select>"))).toContain(
      '<option value="private">'
    );
    expect(page).toContain("The choice cannot be changed after the upload.");

    const source = await readFile(PAGE, "utf8");

    // Anything but the exact value "private" is public.
    expect(source).toContain('visibilityInput.value === "private"');
    expect(source).toContain('? "private"');
    expect(source).toContain(': "public"');
    // The 503 answer to a private upload is worded server-side (translated).
    expect(source).toContain('"MEDIA_PRIVATE_UNAVAILABLE"');
    expect(source).toContain("data-msg-private-unavailable");
  });

  test("'not publicly referenceable' uses the one definition, so a private object counts", async () => {
    const source = await readFile(PAGE, "utf8");

    expect(source).toContain("isNewsMediaObjectSafeForPublicReference(item)");
    expect(source).not.toContain(
      'item.status !== "verified" && item.status !== "attached"'
    );
  });
});

describe("/admin/media sidebar entry", () => {
  test("points at this page and is gated on a real permission", () => {
    const nav = listModules()
      .find((module) => module.key === "media_library")
      ?.navigation?.find((entry) => entry.path === "/admin/media");

    expect(nav).toBeDefined();
    expect(nav!.requiredPermission).toBe("media_library.media.read");
    expect(declaredTriples().has(nav!.requiredPermission as Triple)).toBe(true);

    // ONE entry: this module's screen is the object lifecycle and nothing else.
    expect(
      listModules().find((module) => module.key === "media_library")?.navigation
    ).toHaveLength(1);
  });

  test("its label resolves rather than rendering the raw key", () => {
    const nav = listModules().find((module) => module.key === "media_library")
      ?.navigation?.[0];

    expect(nav).toBeDefined();
    expect(SIDEBAR_LABELS[nav!.labelKey]).toBe("Media library");
  });
});

describe("ADR-0021 criterion 1", () => {
  test("no active module is left without an admin screen — ZERO exceptions", () => {
    const withoutScreen = listModules()
      .filter((module) => module.status === "active")
      .filter((module) => (module.navigation ?? []).length === 0)
      .map((module) => module.key);

    // `media_library` was the last one, and there is no carve-out. An earlier
    // draft of this test excused `idn_admin_regions` as "deliberately
    // screenless" — a claim `docs/PROJECT_STATE.md` also carried and PR #345's
    // body repeated. It was stale: `/admin/idn-regions` landed in #332.
    // ADR-0052 moved that module's dataset LIFECYCLE to operator jobs, not the
    // whole module, and the two read permissions it kept are exactly what that
    // screen drives.
    //
    // The excuse mattered in the wrong direction too: with it, `idn_admin_regions`
    // could have LOST its screen and this test would still have passed.
    expect(withoutScreen).toEqual([]);
  });
});

describe("/admin/media uploader gating", () => {
  test("the uploader renders only for a caller holding create AND verify AND cancel", async () => {
    const page = await readFile(PAGE, "utf8");

    // One flag per step, each resolved through the chokepoint.
    expect(page).toMatch(
      /canVerify:\s*await canShow\(\{[^}]*action:\s*"verify"/
    );
    expect(page).toMatch(
      /canCancel:\s*await canShow\(\{[^}]*action:\s*"cancel"/
    );
    expect(page).toContain(
      "const uploadEnabled = canCreate && canVerify && canCancel && uploadAvailable;"
    );

    // Each per-step flag is the chokepoint's answer AND nothing else: an `||`
    // fallback would make one key enough again.
    for (const flag of ["canCreate", "canVerify", "canCancel"]) {
      expect(page).toContain(
        `const ${flag} = screen.state === "allowed" && screen.data.${flag};`
      );
    }

    // The RENDER point, not just the flag's definition: the uploader section
    // is guarded by exactly `uploadEnabled` (a refactor to
    // `(uploadEnabled || canCreate)` or `canCreate && uploadAvailable` would
    // reopen #1326 while the definition above stayed intact).
    expect(page).toContain("{uploadEnabled && !loadError && (");
    expect(page).not.toMatch(
      /\{\s*\(?\s*(?:uploadEnabled\s*\|\||canCreate\s*&&)/
    );
  });

  test("a partial grant gets a notice naming what is missing, not a dead form", async () => {
    const page = await readFile(PAGE, "utf8");

    for (const key of ["media.create", "media.verify", "media.cancel"]) {
      expect(page).toContain(`"${key}"`);
    }
    expect(page).toContain("Uploading is unavailable for your role");
    expect(page).toContain('id="media-upload-unavailable"');
    // Only a PARTIAL grant: holding none of the three stays silent.
    expect(page).toContain("missingUploadKeys.length < 3");
    // The whole condition, so dropping `> 0` (notice shown to a FULL holder)
    // or the `!uploadAvailable`-style guard cannot pass unnoticed.
    expect(page).toMatch(
      /const uploadIncomplete =[\s\S]*?missingUploadKeys\.length > 0 &&\s*missingUploadKeys\.length < 3;/
    );
    expect(page).toContain("{uploadIncomplete && !loadError && canRead && (");

    for (const locale of ["locales/en.po", "locales/id.po"]) {
      const catalogue = await readFile(locale, "utf8");
      expect(catalogue).toContain(
        'msgid "Uploading is unavailable for your role"'
      );
      expect(catalogue).toContain("Your role is missing: {missing}");
    }
  });
});
