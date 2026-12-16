/**
 * The crm_leads pipeline editor screens gate against the endpoints they drive
 * (Issue #1670, ADR-0153 section 3, ADR-0181): `/admin/crm-leads/settings/pipelines/new`
 * (create a pipeline with its first revision) and `/admin/crm-leads/settings/{id}`
 * (publish a new revision), plus the links and the revision viewer on
 * `/admin/crm-leads/settings`.
 *
 * Pure: reads source text and the module registry, no database. The properties
 * that make a write screen safe:
 *
 * - each screen's entry guard is the permission of the endpoint behind its
 *   control (`pipelines.configure`), declared AND seeded, and the endpoints
 *   still enforce it (so the screen is not the gate);
 * - the script sends an `Idempotency-Key` on both writes and the revision write
 *   carries the `expectedVersion` the page was rendered with;
 * - the endpoints are UNCHANGED (this issue adds no route): the screens call
 *   only the two existing ones;
 * - the screen never offers what the endpoint's confinement refuses: the
 *   revision link and screen follow `pipelineVisible`, the create form is
 *   tenant-wide only, both decided through the chokepoint loaders;
 * - a published revision is never edited from the screen: no PATCH/PUT/DELETE
 *   on a pipeline or a revision, and the existing stage keys are read-only;
 * - the closed lists of the form equal the module's.
 */
import { existsSync, readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { listModules } from "../src/modules";
import {
  EDITOR_GUARDS,
  EDITOR_STAGE_CATEGORIES
} from "../src/lib/ui/crm-leads-pipeline-editor";
import { stripComments } from "../scripts/lib/source-text";
import {
  CRM_LEADS_GUARDS,
  STAGE_CATEGORIES,
  TRANSITION_GUARDS
} from "../src/modules/crm-leads/domain/crm-leads-constants";

const PAGES = {
  create: "src/pages/admin/crm-leads/settings/pipelines/new.astro",
  revise: "src/pages/admin/crm-leads/settings/[id].astro",
  settings: "src/pages/admin/crm-leads/settings.astro"
} as const;
const read = (path: string) => stripComments(readFileSync(path, "utf8"));
const page = Object.fromEntries(
  Object.entries(PAGES).map(([name, path]) => [name, read(path)])
) as Record<keyof typeof PAGES, string>;
const client = read("src/lib/ui/crm-leads-pipeline-editor-client.ts");
const loaders = read(
  "src/modules/crm-leads/application/screen-pipeline-editor-loaders.ts"
);
const stageRow = read("src/components/admin/PipelineStageRow.astro");
const fields = read("src/components/admin/PipelineEditorFields.astro");

function literalGuard(source: string, name: string) {
  const match = new RegExp(
    `const ${name} = \\{\\s*moduleKey: "([a-z_]+)",\\s*activityCode: "([a-z_]+)",\\s*action: "([a-z_]+)"\\s*\\} as const;`
  ).exec(source);

  expect(match).not.toBeNull();

  return { moduleKey: match![1], activityCode: match![2], action: match![3] };
}

describe("the editor screens gate on the permission of the endpoints behind them", () => {
  test("the literal guards equal the module's configure guard, and the entry is that guard", () => {
    for (const source of [page.create, page.revise]) {
      expect(literalGuard(source, "CONFIGURE_GUARD")).toEqual(
        CRM_LEADS_GUARDS.configurePipelines
      );
      expect(source).toContain("authorize: CONFIGURE_GUARD");
      expect(source).not.toContain("ssr.permissions.has");
    }
  });

  test("both endpoints still enforce that key and the revision endpoint decides the pipeline's scope", () => {
    const base = "src/pages/api/v1/crm-leads/pipelines";

    expect(read(`${base}/index.ts`)).toContain(
      "authorize: CRM_LEADS_GUARDS.configurePipelines"
    );
    expect(read(`${base}/[id]/revisions.ts`)).toContain(
      "authorize: CRM_LEADS_GUARDS.configurePipelines"
    );
    expect(read(`${base}/[id]/revisions.ts`)).toContain("pipelineVisible(");
  });

  test("the key is declared by the module and seeded", () => {
    const module = listModules().find((m) => m.key === "crm_leads")!;
    const guard = CRM_LEADS_GUARDS.configurePipelines;

    expect(
      (module.permissions ?? []).some(
        (permission) =>
          permission.activityCode === guard.activityCode &&
          permission.action === guard.action
      )
    ).toBe(true);
    expect(read("sql/343_awcms_crm_leads_permissions.sql")).toContain(
      `'${guard.action}'`
    );
  });

  test("the create page has a sidebar entry on that key; the revision page is a child of settings", () => {
    const module = listModules().find((m) => m.key === "crm_leads")!;
    const nav = new Map(
      (module.navigation ?? []).map((entry) => [
        entry.path,
        entry.requiredPermission
      ])
    );

    expect(nav.get("/admin/crm-leads/settings/pipelines/new")).toBe(
      "crm_leads.pipelines.configure"
    );
    expect(existsSync(PAGES.create)).toBe(true);
    expect(existsSync(PAGES.revise)).toBe(true);
    // The parent of the dynamic page exists (the navigation registry test).
    expect(existsSync(PAGES.settings)).toBe(true);
  });
});

describe("the writes are the two existing, guarded endpoints", () => {
  test("the script posts to exactly the two existing routes, and never edits a published revision", () => {
    expect(client).toContain('"/api/v1/crm-leads/pipelines"');
    expect(client).toContain("/api/v1/crm-leads/pipelines/${");
    expect(client).toContain("/revisions");
    expect(client).not.toMatch(/"(PATCH|PUT|DELETE)"/);
    expect(client).toContain('sendJsonRequest("POST", url, body');
  });

  test("every write carries an Idempotency-Key, and a revision carries the version the page saw", () => {
    expect(client).toContain('"Idempotency-Key": keyFor({ url, body })');
    expect(client).toContain("expectedVersion: Number(form.dataset.version)");
    expect(page.revise).toContain("data-version={pipeline.version}");
  });

  test("publishing is confirmed with a check row that is not ticked by default", () => {
    expect(page.revise).toContain('name="confirm"');
    expect(page.revise).not.toMatch(/name="confirm"[^>]*\bchecked\b/);
    expect(client).toContain('data.get("confirm") === null');
  });

  test("no new endpoint: the pipeline route files are the three that existed", () => {
    expect(existsSync("src/pages/api/v1/crm-leads/pipelines/index.ts")).toBe(
      true
    );
    expect(
      existsSync("src/pages/api/v1/crm-leads/pipelines/[id]/revisions.ts")
    ).toBe(true);
    expect(
      existsSync("src/pages/api/v1/crm-leads/pipelines/[id]/index.ts")
    ).toBe(true);
    expect(
      existsSync("src/pages/api/v1/crm-leads/pipelines/[id]/revision.ts")
    ).toBe(false);
  });
});

describe("a published revision is never edited, and the screen is not more generous than the endpoint", () => {
  test("an existing stage's key is read-only; only a new stage's key is editable", () => {
    expect(stageRow).toContain("readonly={existing}");
    expect(fields).toContain("existing={existing}");
    expect(page.revise).toContain("existing={true}");
    expect(page.create).toContain("existing={false}");
  });

  test("the revision screen is shown only for a pipeline the viewer covers (the not-found state otherwise)", () => {
    expect(loaders).toContain("pipelineVisible(");
    expect(loaders).toContain("CRM_LEADS_GUARDS.configurePipelines");
    expect(loaders).toContain("return { enabled: true, found: false }");
    expect(page.revise).toContain('id="crm-pipeline-missing"');
  });

  test("the create form is offered to a tenant-wide viewer only", () => {
    expect(loaders).toContain("canCreate: covered === null");
    expect(page.create).toContain("data.allowed");
    expect(page.create).toContain('id="crm-pipeline-confined"');
    // The form states no scope, so it never sends one.
    expect(client).not.toContain("scope:");
  });

  test("the settings screen links follow the same decision", () => {
    expect(page.settings).toContain("editor?.canCreate");
    expect(page.settings).toContain("mayRevise(editor, pipeline.id)");
    expect(page.settings).toContain("mayRevise(editor, selected.id)");
    expect(page.settings).toContain("loadPipelineEditorAccess(");
  });

  test("a past revision is viewable read-only through the existing directory read", () => {
    expect(page.settings).toContain("loadRevisionView(");
    expect(page.settings).toContain("crm-settings-revisions");
    expect(loaders).toContain("fetchRevision(");
  });
});

describe("the closed lists of the form are the module's", () => {
  test("stage categories and edge guards", () => {
    expect([...EDITOR_STAGE_CATEGORIES]).toEqual([...STAGE_CATEGORIES]);
    expect([...EDITOR_GUARDS]).toEqual([...TRANSITION_GUARDS]);
  });

  test("the form renders its options from the module's own lists", () => {
    expect(stageRow).toContain("STAGE_CATEGORIES.map");
    expect(read("src/components/admin/PipelineEdgeRow.astro")).toContain(
      "TRANSITION_GUARDS.map"
    );
  });
});

describe("hygiene", () => {
  test("the screens print no contact value, ciphertext or hash and read no lead", () => {
    for (const source of [page.create, page.revise, loaders, client]) {
      expect(source).not.toMatch(/ciphertext|valueHash|externalCustomerRef/);
    }

    expect(loaders).not.toContain("listLeads");
    expect(loaders).not.toContain("fetchLeadView");
  });

  test("a failure shows the server-translated sentence of the code, never the raw payload", () => {
    expect(client).toContain("failureText(messages, result.errorCode)");
    expect(client).not.toContain("error.show(JSON.stringify");
  });
});
