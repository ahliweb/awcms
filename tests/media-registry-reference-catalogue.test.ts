/**
 * Issue #1819: the purge of soft-deleted media registry rows asks two database
 * functions (`sql/870`) where a media object may still be referenced. Nothing in
 * the schema forces a new consumer to be named there, so this test reads every
 * migration and turns RED when one introduces a uuid column that looks like a
 * media reference but is not read by the column function, or when a document
 * table the function scans disappears.
 *
 * Pure: reads `sql/` only.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

const SQL_DIR = join(import.meta.dir, "..", "sql");
const FILE = "870_awcms_media_registry_retention.sql";

/**
 * Words that make a uuid column LOOK like a reference to a media object. Wider
 * than `media` since Issue #1841 (a `hero_image_id` or `attachment_id` walked
 * past the first version). It stays a name heuristic, which is why
 * `tests/media-reference-callers-gate.test.ts` is the second, caller-based gate.
 */
const REFERENCE_WORDS =
  "media|image|logo|favicon|thumbnail|cover|hero|banner|attachment|poster|photo|avatar|picture";

/** Columns that match the name shape but are not a reference to a registry row, with the reason. */
const NOT_A_REFERENCE: Readonly<Record<string, string>> = {
  // "recovery" and "recovers" contain "cover".
  "awcms_hr_payroll_run_lines.recovers_line_id":
    "Foreign key to awcms_hr_payroll_run_lines: the overpayment a payroll line takes back.",
  "awcms_hr_payroll_recovery_approvals.recovery_line_id":
    "Foreign key to awcms_hr_payroll_run_lines: the overpayment whose netting was approved."
};

function functionBody(name: string): string {
  const text = readFileSync(join(SQL_DIR, FILE), "utf8");
  const start = text.indexOf(`FUNCTION ${name}(`);

  expect(start, `${name} is defined in ${FILE}`).toBeGreaterThan(-1);

  const open = text.indexOf("$function$", start);
  const close = text.indexOf("$function$", open + 1);

  return text.slice(open, close);
}

/** `table.column` of every uuid column named like a media reference, in every migration. */
function mediaReferenceColumns(): Map<string, string> {
  const found = new Map<string, string>();

  for (const file of readdirSync(SQL_DIR).filter((f) => f.endsWith(".sql"))) {
    let table = "";

    for (const line of readFileSync(join(SQL_DIR, file), "utf8").split("\n")) {
      const create = /CREATE TABLE (?:IF NOT EXISTS )?(awcms_\w+)/i.exec(line);
      const alter = /ALTER TABLE (?:IF EXISTS )?(awcms_\w+)/i.exec(line);

      if (create) table = create[1]!;
      else if (alter) table = alter[1]!;

      const column = new RegExp(
        `^\\s*(?:ADD COLUMN (?:IF NOT EXISTS )?)?(\\w*(?:${REFERENCE_WORDS})\\w*_id)\\s+uuid\\b`,
        "i"
      ).exec(line);

      if (column && table) found.set(`${table}.${column[1]}`, file);
    }
  }

  return found;
}

describe("media registry reference catalogue (sql/870)", () => {
  test("every uuid column that looks like a media reference is read by the column function", () => {
    const body = functionBody("awcms_media_object_has_column_reference");
    const unread: string[] = [];

    for (const [key, file] of mediaReferenceColumns()) {
      const [table, column] = key.split(".") as [string, string];

      if (NOT_A_REFERENCE[key]) continue;

      // The table is read AND the column is compared with the media id.
      if (
        !body.includes(`FROM ${table} r`) ||
        !new RegExp(`r\\.${column}\\s*=\\s*p_media_object_id`).test(body)
      ) {
        unread.push(`${key} (introduced in sql/${file})`);
      }
    }

    expect(
      unread,
      "A new media reference column must be added to awcms_media_object_has_column_reference " +
        "in a forward migration, to WORKER_COLUMN_GRANTS, and to the pinned body in security-readiness.ts"
    ).toEqual([]);
  });

  test("every exception still names a column the scan finds, so a stale one is removed", () => {
    const found = mediaReferenceColumns();

    expect(
      Object.keys(NOT_A_REFERENCE).filter((key) => !found.has(key))
    ).toEqual([]);
  });

  test("the catalogue finds the known columns (a scan that finds nothing proves nothing)", () => {
    const keys = [...mediaReferenceColumns().keys()];

    for (const expected of [
      "awcms_blog_posts.featured_media_id",
      "awcms_blog_posts.seo_image_media_id",
      "awcms_blog_pages.featured_media_id",
      "awcms_blog_institutions.logo_media_id",
      "awcms_seo_tenant_settings.default_social_media_id",
      "awcms_seo_tenant_settings.feed_logo_media_id",
      "awcms_seo_tenant_settings.organization_logo_media_id",
      "awcms_site_profile.logo_media_id",
      "awcms_site_profile.favicon_media_id",
      "awcms_social_publications.media_object_id",
      "awcms_news_portal_ad_placements.media_object_id"
    ]) {
      expect(keys).toContain(expected);
    }
  });

  test("the document function scans every table known to hold a media id inside jsonb", () => {
    const body = functionBody("awcms_media_registry_document_referenced_ids");

    for (const table of [
      "awcms_blog_posts",
      "awcms_blog_pages",
      "awcms_news_portal_homepage_sections",
      "awcms_blog_settings",
      "awcms_theming_config_versions"
    ]) {
      expect(body).toContain(`FROM ${table} d`);
    }

    // The legacy advertisement stores the image as a URL, not an id.
    expect(body).toContain("FROM awcms_blog_ads a");
    expect(body).toContain("a.image_url = e.public_url");
  });

  test("both functions are SECURITY INVOKER and static (no dynamic statement)", () => {
    for (const name of [
      "awcms_media_object_has_column_reference",
      "awcms_media_registry_document_referenced_ids"
    ]) {
      const text = readFileSync(join(SQL_DIR, FILE), "utf8");
      const start = text.indexOf(`FUNCTION ${name}(`);
      const header = text.slice(start, text.indexOf("$function$", start));

      expect(header).not.toMatch(/SECURITY\s+DEFINER/i);
      expect(functionBody(name)).not.toMatch(/\bEXECUTE\b/);
    }
  });
});
