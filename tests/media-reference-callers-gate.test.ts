/**
 * Issue #1841 (LOW-7 of the audit of PR #1840): the second gate over the media
 * registry reference catalogue, based on CALLERS instead of column NAMES.
 *
 * `tests/media-registry-reference-catalogue.test.ts` finds reference columns by
 * the shape of their name. A column called `hero_image_id`, a jsonb document
 * that is new, or a text column holding a registry id walks past a name pattern.
 * A consumer that stores a media id has to VALIDATE it when it is written
 * (`isMediaReferenceSafe`) or RESOLVE it when it is shown
 * (`resolveMediaReferences`), because the registry is the only thing that knows
 * whether the object is verified, same-tenant and not deleted. So this test finds
 * every file that makes one of those two calls and demands that each is listed
 * here with WHERE it keeps the id, and that every listed place is one the purge
 * (`sql/870`) already looks at. A new caller is a red test until its storage is
 * either named in the purge functions or declared read-time only, with a reason.
 *
 * Pure: reads `src/` and `sql/870` only.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import { stripComments } from "../scripts/lib/source-text";

const ROOT = join(import.meta.dir, "..");
const SQL = readFileSync(
  join(ROOT, "sql", "870_awcms_media_registry_retention.sql"),
  "utf8"
);

/** The files that DEFINE the two calls, not consumers of them. */
const DEFINITIONS = new Set([
  "src/modules/_shared/ports/media-library-port.ts",
  "src/modules/media-library/application/media-library-port-adapter.ts",
  "src/modules/media-library/application/media-reference-safety.ts",
  "src/modules/media-library/application/media-object-directory.ts"
]);

/**
 * `column:<table>.<column>`: a uuid column the column function reads.
 * `document:<table>`: a jsonb table the document function scans.
 * `read-time:<why>`: the file only resolves an id it was handed, it stores none.
 */
const CALLERS: Readonly<Record<string, readonly string[]>> = {
  "src/modules/blog-content/application/content-quality-checklist-gate.ts": [
    "column:awcms_blog_posts.featured_media_id",
    "column:awcms_blog_pages.featured_media_id"
  ],
  "src/modules/blog-content/application/homepage-composition.ts": [
    "document:awcms_news_portal_homepage_sections"
  ],
  "src/modules/blog-content/application/institution-logo-reference-gate.ts": [
    "column:awcms_blog_institutions.logo_media_id"
  ],
  "src/modules/blog-content/application/news-article-seo-metadata.ts": [
    "column:awcms_blog_posts.featured_media_id",
    "column:awcms_blog_posts.seo_image_media_id",
    "document:awcms_blog_settings"
  ],
  "src/modules/blog-content/application/news-media-reference-gate.ts": [
    "column:awcms_blog_posts.featured_media_id",
    "column:awcms_blog_posts.seo_image_media_id",
    "document:awcms_blog_posts"
  ],
  "src/modules/blog-content/application/video-news-thumbnail-reference-gate.ts":
    ["document:awcms_blog_posts"],
  "src/modules/seo-distribution/application/seo-discovery-service.ts": [
    "column:awcms_seo_tenant_settings.default_social_media_id",
    "column:awcms_seo_tenant_settings.feed_logo_media_id"
  ],
  "src/modules/seo-distribution/application/seo-metadata-service.ts": [
    "column:awcms_seo_tenant_settings.default_social_media_id",
    "column:awcms_seo_tenant_settings.organization_logo_media_id"
  ],
  "src/modules/social-publishing/application/social-publishing-port-adapter.ts":
    ["column:awcms_social_publications.media_object_id"],
  "src/modules/theming/presentation/theme-media.ts": [
    "document:awcms_theming_config_versions"
  ],
  "src/pages/api/v1/blog/pages/public/[slug].ts": [
    "column:awcms_blog_pages.featured_media_id"
  ],
  "src/pages/blog/[tenantCode]/pages/[slug].ts": [
    "column:awcms_blog_pages.featured_media_id"
  ],
  "src/pages/api/v1/media/objects/index.ts": [
    "read-time:the batch resolver of the registry itself (?ids=); it stores nothing"
  ],
  "src/pages/api/v1/social-publishing/publications/index.ts": [
    "column:awcms_social_publications.media_object_id"
  ]
};

const CALL = /\b(?:isMediaReferenceSafe|resolveMediaReferences)\s*\(/;

function functionBody(name: string): string {
  const start = SQL.indexOf(`FUNCTION ${name}(`);

  expect(start, `${name} is defined in sql/870`).toBeGreaterThan(-1);

  const open = SQL.indexOf("$function$", start);

  return SQL.slice(open, SQL.indexOf("$function$", open + 1));
}

async function actualCallers(): Promise<string[]> {
  const found: string[] = [];

  for (const pattern of ["src/**/*.ts", "src/**/*.astro"]) {
    for await (const file of new Bun.Glob(pattern).scan({ cwd: ROOT })) {
      if (DEFINITIONS.has(file)) continue;

      if (CALL.test(stripComments(readFileSync(join(ROOT, file), "utf8")))) {
        found.push(file);
      }
    }
  }

  return found.sort();
}

describe("every caller of the media reference calls is tied to the purge catalogue (#1841)", () => {
  test("the scan finds the known callers (a scan that finds nothing proves nothing)", async () => {
    const callers = await actualCallers();

    expect(callers.length).toBeGreaterThanOrEqual(10);
    expect(callers).toContain(
      "src/modules/blog-content/application/news-media-reference-gate.ts"
    );
  });

  test("a file that calls isMediaReferenceSafe/resolveMediaReferences and is not declared here is red", async () => {
    const undeclared = (await actualCallers()).filter(
      (file) => !(file in CALLERS)
    );

    expect(
      undeclared,
      "A new consumer of the media registry must say where it keeps the media id. " +
        "Add that column to awcms_media_object_has_column_reference or that document to " +
        "awcms_media_registry_document_referenced_ids (a forward migration that replaces the " +
        "function, WORKER_COLUMN_GRANTS and the pinned body in security-readiness.ts), then list " +
        "the file in CALLERS above; or declare it read-time:<why> when it stores no id."
    ).toEqual([]);
  });

  test("a declared caller that no longer calls them is stale", async () => {
    const actual = new Set(await actualCallers());

    expect(Object.keys(CALLERS).filter((file) => !actual.has(file))).toEqual(
      []
    );
  });

  test("every declared storage place is one the purge functions really read", () => {
    const columnFunction = functionBody(
      "awcms_media_object_has_column_reference"
    );
    const documentFunction = functionBody(
      "awcms_media_registry_document_referenced_ids"
    );
    const unread: string[] = [];

    for (const [file, stores] of Object.entries(CALLERS)) {
      expect(
        stores.length,
        `${file} declares where it keeps the id`
      ).toBeGreaterThan(0);

      for (const store of stores) {
        const [kind, rest] = [
          store.slice(0, store.indexOf(":")),
          store.slice(store.indexOf(":") + 1)
        ];

        if (kind === "read-time") {
          expect(
            rest.length,
            `${file}: read-time needs a reason`
          ).toBeGreaterThan(10);
        } else if (kind === "column") {
          const [table, column] = rest.split(".") as [string, string];

          if (
            !columnFunction.includes(`FROM ${table} r`) ||
            !new RegExp(`r\\.${column}\\s*=\\s*p_media_object_id`).test(
              columnFunction
            )
          ) {
            unread.push(`${file}: ${store}`);
          }
        } else if (kind === "document") {
          if (!documentFunction.includes(`FROM ${rest} d`)) {
            unread.push(`${file}: ${store}`);
          }
        } else {
          unread.push(`${file}: unknown storage kind in ${store}`);
        }
      }
    }

    expect(unread).toEqual([]);
  });
});
