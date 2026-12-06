/**
 * `/admin/social-publishing`, `/new`, `/[id]` and `/rules` gate against the
 * endpoints they drive (Issue #1634, ADR-0157).
 *
 * Sibling of the other page-contract tests, for the same silent failure: a page
 * gating on a permission key no migration seeds hides the control from EVERYONE,
 * the owner included, while still looking like a working screen. The properties
 * pinned here are the ones the issue makes load-bearing:
 *
 * - every permission the screens name is DECLARED, SEEDED and ENFORCED by the
 *   endpoint behind the control; the nine keys left the not-yet-screened ledger;
 *   the navigation entries open pages that exist; the module is STILL
 *   `experimental` (the screens do not flip it);
 * - the screens read through the module's loaders, which call the routes' OWN
 *   directory functions, so tenant isolation and the filters are the API's;
 * - a control is rendered only on the chokepoint's answer for ITS permission,
 *   and the maker/checker control is DISABLED with its reason;
 * - nothing credential-shaped is rendered or sent;
 * - every mutation the scripts send carries an `Idempotency-Key`, and the
 *   irreversible ones are confirmed;
 * - the scripts are bundled (they import a module, so CSP allows them).
 *
 * Pure: no database, no network. The isolation and control properties are
 * measured against a real database in
 * `tests/integration/social-publishing-screens.integration.test.ts`.
 */
import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { NOT_YET_SCREENED } from "../scripts/admin-screen-coverage-ledger";
import { stripComments } from "../scripts/lib/source-text";
import { listModules } from "../src/modules";
import { SOCIAL_PUBLISHING_GUARDS } from "../src/modules/social-publishing/domain/social-publishing-constants";

const LIST_PAGE = "src/pages/admin/social-publishing.astro";
const NEW_PAGE = "src/pages/admin/social-publishing/new.astro";
const DETAIL_PAGE = "src/pages/admin/social-publishing/[id].astro";
const RULES_PAGE = "src/pages/admin/social-publishing/rules.astro";
/** Comments stripped: the docblocks name the very things the screens must not do. */
const read = (path: string) => stripComments(readFileSync(path, "utf8"));
const list = read(LIST_PAGE);
const create = read(NEW_PAGE);
const detail = read(DETAIL_PAGE);
const rules = read(RULES_PAGE);
const pages = [list, create, detail, rules];
/** The chain the pages delegate to; its BEHAVIOUR is the integration test's. */
const loaders = read(
  "src/modules/social-publishing/application/screen-loaders.ts"
);
const accountLoader = read(
  "src/modules/social-publishing/infrastructure/channel-account-directory-loader.ts"
);
const scriptOf = (source: string) => source.slice(source.indexOf("<script>"));

/** The literal guard a page spells out, so the coverage gate (which reads source text) sees it. */
function literalGuard(source: string, name: string) {
  const match = new RegExp(
    `const ${name} = \\{\\s*moduleKey: "([a-z_]+)",\\s*activityCode: "([a-z_]+)",\\s*action: "([a-z_]+)"\\s*\\} as const;`
  ).exec(source);

  expect(match).not.toBeNull();

  return { moduleKey: match![1], activityCode: match![2], action: match![3] };
}

describe("the screens gate on keys that really exist", () => {
  const G = SOCIAL_PUBLISHING_GUARDS;

  test("each literal guard equals the module's own guard constant", () => {
    expect(literalGuard(list, "READ_GUARD")).toEqual(G.publicationsRead);
    expect(literalGuard(list, "PUBLISH_GUARD")).toEqual(G.publicationsPublish);
    expect(literalGuard(list, "RULES_READ_GUARD")).toEqual(G.rulesRead);
    expect(literalGuard(create, "PUBLISH_GUARD")).toEqual(
      G.publicationsPublish
    );
    expect(literalGuard(detail, "READ_GUARD")).toEqual(G.publicationsRead);
    expect(literalGuard(detail, "APPROVE_GUARD")).toEqual(
      G.publicationsApprove
    );
    expect(literalGuard(detail, "CANCEL_GUARD")).toEqual(G.publicationsCancel);
    expect(literalGuard(detail, "SCHEDULE_GUARD")).toEqual(
      G.publicationsSchedule
    );
    expect(literalGuard(detail, "RETRY_GUARD")).toEqual(G.jobsRetry);
    expect(literalGuard(rules, "READ_GUARD")).toEqual(G.rulesRead);
    expect(literalGuard(rules, "CONFIGURE_RULES_GUARD")).toEqual(
      G.rulesConfigure
    );
    expect(literalGuard(rules, "CONFIGURE_SETTINGS_GUARD")).toEqual(
      G.settingsConfigure
    );
  });

  test("every key is DECLARED by the module and SEEDED by the migration", () => {
    const module = listModules().find((m) => m.key === "social_publishing")!;
    const declared = new Set(
      (module.permissions ?? []).map(
        (permission) =>
          `${module.key}.${permission.activityCode}.${permission.action}`
      )
    );
    const seed = read("sql/331_awcms_social_publishing_permissions.sql");

    expect(Object.values(G)).toHaveLength(9);

    for (const guard of Object.values(G)) {
      expect(
        declared.has(`${guard.moduleKey}.${guard.activityCode}.${guard.action}`)
      ).toBe(true);
      expect(seed).toContain(
        `'${guard.moduleKey}', '${guard.activityCode}', '${guard.action}'`
      );
    }
  });

  test("each endpoint enforces the key the screen assumes", () => {
    const base = "src/pages/api/v1/social-publishing";
    const expectations: [string, string][] = [
      [`${base}/publications/index.ts`, "publicationsRead"],
      [`${base}/publications/index.ts`, "publicationsPublish"],
      [`${base}/publications/[id]/index.ts`, "publicationsRead"],
      [`${base}/publications/[id]/approve.ts`, "publicationsApprove"],
      [`${base}/publications/[id]/cancel.ts`, "publicationsCancel"],
      [`${base}/publications/[id]/schedule.ts`, "publicationsSchedule"],
      [`${base}/jobs/[id]/retry.ts`, "jobsRetry"],
      [`${base}/rules/index.ts`, "rulesRead"],
      [`${base}/rules/index.ts`, "rulesConfigure"],
      [`${base}/rules/[id].ts`, "rulesConfigure"],
      [`${base}/settings.ts`, "rulesRead"],
      [`${base}/settings.ts`, "settingsConfigure"]
    ];

    for (const [route, guard] of expectations) {
      expect(read(route)).toContain(`SOCIAL_PUBLISHING_GUARDS.${guard}`);
    }
  });

  test("all nine permissions left the not-yet-screened ledger", () => {
    expect(
      NOT_YET_SCREENED.filter((key) => key.startsWith("social_publishing."))
    ).toEqual([]);
  });

  test("the sidebar entries open pages that exist, and the module stays experimental", () => {
    const module = listModules().find((m) => m.key === "social_publishing")!;

    // The screens do not flip the module: it is off by default and its only
    // connector sits behind a flag that is also off.
    expect(module.status).toBe("experimental");
    expect(module.navigation).toEqual([
      expect.objectContaining({
        path: "/admin/social-publishing",
        requiredPermission: "social_publishing.publications.read"
      }),
      expect.objectContaining({
        path: "/admin/social-publishing/rules",
        requiredPermission: "social_publishing.rules.read"
      }),
      expect.objectContaining({
        path: "/admin/social-publishing/new",
        requiredPermission: "social_publishing.publications.publish"
      })
    ]);

    for (const path of [LIST_PAGE, RULES_PAGE, NEW_PAGE]) {
      expect(() => readFileSync(path, "utf8")).not.toThrow();
    }

    expect(list).toContain("authorize: READ_GUARD");
    expect(create).toContain("authorize: PUBLISH_GUARD");
    expect(detail).toContain("authorize: READ_GUARD");
    expect(rules).toContain("authorize: READ_GUARD");
  });

  test("a control is shown only when the chokepoint allows its permission", () => {
    expect(list).toContain("publishGuard: PUBLISH_GUARD");
    expect(list).toContain("rulesReadGuard: RULES_READ_GUARD");
    expect(detail).toContain("approveGuard: APPROVE_GUARD");
    expect(detail).toContain("cancelGuard: CANCEL_GUARD");
    expect(detail).toContain("scheduleGuard: SCHEDULE_GUARD");
    expect(detail).toContain("retryGuard: RETRY_GUARD");
    expect(rules).toContain("configureRulesGuard: CONFIGURE_RULES_GUARD");
    expect(rules).toContain("configureSettingsGuard: CONFIGURE_SETTINGS_GUARD");

    for (const probe of [
      "can(input.publishGuard)",
      "can(input.rulesReadGuard)",
      "can(input.approveGuard)",
      "can(input.cancelGuard)",
      "can(input.scheduleGuard)",
      "can(input.retryGuard)",
      "can(input.configureRulesGuard)",
      "can(input.configureSettingsGuard)"
    ]) {
      expect(loaders).toContain(`await ${probe}`);
    }

    for (const source of [...pages, loaders]) {
      // Never raw RBAC: that skips ABAC and module state.
      expect(source).not.toContain("ssr.permissions.has");
    }
  });

  test("the markup renders each control on exactly its own flag", () => {
    expect(detail).toContain("detail.canApprove");
    expect(detail).toContain("detail.canSchedule");
    expect(detail).toContain("detail.canCancel");
    expect(detail).toContain(
      "detail.canRetry && canRetryJob(publication, job)"
    );
    expect(list).toContain("{data.canPublish && (");
    expect(list).toContain("{data.canSeeRules && (");
    expect(rules).toContain("view.canConfigureSettings && (");
    expect(rules).toContain("view.canConfigureRules ? (");
    expect(rules).toContain("{view.canConfigureRules && (");
    expect(loaders).toContain("canApprove: await can(input.approveGuard)");
    expect(loaders).toContain("canRetry: await can(input.retryGuard)");
    expect(loaders).toContain(
      "canConfigureSettings: await can(input.configureSettingsGuard)"
    );
  });

  test("the screens are off with the deployment switch, checked AFTER authorization", () => {
    // The switch lives in the loaders, which run only inside `loadAdminScreen`'s
    // `load` (after it allowed the page); the pages hold no read that could skip it.
    for (const source of pages) {
      expect(source).not.toContain("isSocialPublishingEnabled");
      expect(
        source.search(/\bload(Publications|PublicationDetail|Compose|Rules)\(/)
      ).toBeGreaterThan(source.indexOf("await loadAdminScreen("));
    }

    expect(
      loaders.match(/if \(!isSocialPublishingEnabled\(\)\)/g)
    ).toHaveLength(4);
  });
});

describe("the screens read through the routes' own rules", () => {
  test("listing is the API's directory function, with no SQL in the page", () => {
    for (const source of pages) {
      expect(source).not.toMatch(
        /listPublications|fetchPublication|listRules|fetchSettings/
      );
      expect(source).not.toMatch(/\btx`/);
      expect(source).not.toContain("awcms_social_");
    }

    expect(loaders).toContain("listPublications(");
    expect(loaders).toContain("fetchPublication(");
    expect(loaders).toContain("listRules(");
    expect(loaders).toContain("fetchSettings(");
  });

  test("the list's load is bounded and the filter is pushed to SQL", () => {
    expect(loaders).toContain("LOAD_PAGE_LIMIT = 2");
    expect(loaders).toContain("state: input.state");
    expect(list.indexOf("parseDataPageQuery(")).toBeLessThan(
      list.indexOf("await loadAdminScreen(")
    );
    // Only a state the module knows reaches SQL.
    expect(list).toContain("PUBLICATION_STATES as readonly string[]");
  });

  test("an account is named only where channel_accounts lets the viewer see it", () => {
    expect(accountLoader).toContain("canSeeAllAccounts(context)");
    expect(accountLoader).toContain("scopeCoveredFor(context, guard, scope)");
    expect(accountLoader).toContain("directory.listAccounts(");
    // The minimum a label needs: never a secret reference, a credential flag or an external id.
    expect(accountLoader).not.toMatch(/secretId|hasCredential|externalId/);
    expect(detail).toContain('t("Another account")');
    expect(rules).toContain('t("Another account")');
    // A failed import is a denial (an empty list), not a widening.
    expect(accountLoader).toContain("return NONE");
  });

  test("an unknown or foreign id is one 'not found' answer", () => {
    expect(detail).toContain("social-publication-not-found");
    expect(detail).toContain("asUuid(Astro.params.id)");
    expect(loaders).toContain("{ enabled: true, found: false }");
  });
});

describe("nothing credential-shaped is rendered or sent", () => {
  test("no screen names a token, a secret reference or a provider body", () => {
    for (const source of [...pages, loaders, accountLoader]) {
      expect(source).not.toMatch(
        /accessToken|secretId|secret_ref|hasCredential|externalId|providerBody|CHANNEL_SECRETS/
      );
    }
  });

  test("the compose form sends no provider, token or page id", () => {
    const form = create.slice(0, create.indexOf("<script>"));

    expect(form).not.toMatch(/name="(provider|token|pageId|secret)/i);
    expect(scriptOf(create)).toContain("createBody(");
  });

  test("a link or media address is rendered as a link only when it is https", () => {
    expect(detail).toContain('value.startsWith("https://")');
    expect(detail).toContain('rel="noopener noreferrer"');
    expect(detail).not.toContain("set:html");
    expect(create).not.toContain("set:html");
  });
});

describe("the actions", () => {
  const script = scriptOf(detail);
  const rulesScript = scriptOf(rules);
  const createScript = scriptOf(create);

  test("every write carries an Idempotency-Key and goes to the endpoint the screen assumes", () => {
    expect(script).toContain('"Idempotency-Key"');
    expect(script).toContain("/approve`");
    expect(script).toContain("/cancel`");
    expect(script).toContain("/schedule`");
    expect(script).toContain("/retry`");
    expect(script.match(/post\(url, /g)?.length).toBe(5);

    expect(rulesScript).toContain("/settings`");
    expect(rulesScript).toContain("/rules`");
    expect(rulesScript.match(/"Idempotency-Key": keyFor\(/g)?.length).toBe(3);

    expect(createScript).toContain("/publications`");
    expect(createScript.match(/"Idempotency-Key": keyFor\(/g)?.length).toBe(1);
  });

  test("the irreversible or far-reaching actions are confirmed", () => {
    expect(script.match(/confirmAction\(/g)?.length).toBeGreaterThanOrEqual(4);
    expect(script).toContain('text("confirmRetryUnknown")');
    expect(script).toContain("retryBody(unknown)");
    expect(
      rulesScript.match(/confirmAction\(/g)?.length
    ).toBeGreaterThanOrEqual(2);
    expect(rulesScript).toContain("settingBody(");
  });

  test("an unknown-outcome retry sends the explicit confirmation, flagged from the row's own status", () => {
    expect(detail).toContain("retryNeedsConfirmation(job)");
    expect(detail).toContain("data-confirm-unknown");
  });

  test("approve is DISABLED for the creator, with its reason", () => {
    expect(detail).toMatch(/disabled=\{own\}/);
    expect(detail).toContain("social-publication-self-approval-why");
    expect(detail).toContain("isOwnPublication(publication, detail.me)");
  });

  test("an account that cannot publish is DISABLED in the compose form, with its reason", () => {
    expect(create).toContain("disabled={!usable}");
    expect(create).toContain("social-publishing-account-why-");
    expect(create).toContain("form.providers.has(account.provider)");
    expect(create).toContain('account.status === "connected"');
  });

  test("a refused account is reported after saving, from a validated integer", () => {
    expect(createScript).toContain("refusedCount(");
    expect(detail).toContain("parseRefusedNotice(");
  });

  test("a time is converted to an instant in the browser, never read in the server's zone", () => {
    expect(createScript).toContain("localDateTimeToInstant(");
    expect(script).toContain("localDateTimeToInstant(");
  });

  test("nothing is stored in the browser", () => {
    for (const source of [script, rulesScript, createScript]) {
      expect(source).not.toContain("localStorage");
      expect(source).not.toContain("sessionStorage");
    }
  });

  test("scripts import a module, so Astro bundles them under the CSP", () => {
    for (const source of [create, detail, rules]) {
      expect(scriptOf(source)).toContain(
        'from "../../../lib/ui/admin-form-client"'
      );
    }
  });

  test("every sentence a script shows was translated on the server", () => {
    for (const source of [create, detail, rules]) {
      expect(source).toContain("data-messages={JSON.stringify(messages)}");
    }
  });
});
