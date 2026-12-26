/**
 * Every form that this application renders declares how the browser sends it
 * when no script takes the submission over.
 *
 * A `<form>` with no `method` is sent as a GET, so every field lands in the
 * address bar, in the browser history, and in any access log that records
 * query strings. That happens whenever a person submits before the page script
 * has run, when a script file fails to load, or when scripting is off.
 *
 * The rule: a form says `method="post"` (or `method="dialog"`). The only GET
 * forms are the native filter and search forms named below, and none of them
 * may hold a sensitive field.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");

/** Native GET forms (filters and searches, sent by the browser on purpose). */
const NATIVE_GET_FORMS: Record<string, number> = {
  "src/components/TenantBadge.astro": 1,
  "src/components/admin/DataListToolbar.astro": 1,
  "src/modules/site-search/domain/search-page-rendering.ts": 1,
  "src/pages/blog/[tenantCode]/search.ts": 1,
  "src/pages/admin/analytics.astro": 1,
  "src/pages/admin/approvals.astro": 1,
  "src/pages/admin/blog-institutions.astro": 1,
  "src/pages/admin/blog-pages.astro": 1,
  "src/pages/admin/blog-presentation.astro": 1,
  "src/pages/admin/blog-taxonomy.astro": 1,
  "src/pages/admin/blog.astro": 1,
  "src/pages/admin/idn-regions.astro": 2,
  "src/pages/admin/inventory.astro": 2,
  "src/pages/admin/media.astro": 1,
  "src/pages/admin/newsletter.astro": 1,
  "src/pages/admin/omes/audit.astro": 1,
  "src/pages/admin/omes/backups.astro": 1,
  "src/pages/admin/omes/deployments.astro": 1,
  "src/pages/admin/omes/enrollments.astro": 1,
  "src/pages/admin/omes/health.astro": 1,
  "src/pages/admin/omes/jobs.astro": 1,
  "src/pages/admin/omes/operations.astro": 1,
  "src/pages/admin/omes/servers.astro": 1,
  "src/pages/admin/procurement.astro": 3,
  "src/pages/admin/push-notifications.astro": 1,
  "src/pages/admin/seo.astro": 2,
  "src/pages/admin/sync.astro": 2,
  "src/pages/admin/tax.astro": 3,
  "src/pages/admin/telegram.astro": 1,
  "src/pages/admin/whatsapp.astro": 1
};

/** A field whose value must never be part of an address. */
const SENSITIVE_FIELD =
  /type="password"|name="[^"]*(?:password|secret|token|loginidentifier)[^"]*"/i;

type Form = { file: string; line: number; method: string; body: string };

/** The index of the `>` that closes the tag opened at `start`. */
function tagEnd(source: string, start: number): number {
  let depth = 0;
  let quote = "";

  for (let i = start; i < source.length; i += 1) {
    const char = source[i]!;

    if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
    } else if (char === ">" && depth === 0) {
      return i;
    }
  }

  return source.length;
}

/** Every form tag. A tag quoted in backticks is prose in a comment. */
function formsIn(file: string): Form[] {
  const source = readFileSync(path.join(ROOT, file), "utf8");
  const forms: Form[] = [];

  for (const match of source.matchAll(/(?<!`)<form(?=[\s>])/gi)) {
    const start = match.index;
    const end = tagEnd(source, start);
    const tag = source.slice(start, end);
    const close = source.toLowerCase().indexOf("</form>", end);

    forms.push({
      file,
      line: source.slice(0, start).split("\n").length,
      method:
        /\smethod\s*=\s*["']?([a-z]*)/i.exec(tag)?.[1]?.toLowerCase() ?? "",
      body: source.slice(start, close === -1 ? source.length : close)
    });
  }

  return forms;
}

const SOURCE_FILES = readdirSync(path.join(ROOT, "src"), { recursive: true })
  .map((entry) => `src/${String(entry)}`)
  .filter((file) => file.endsWith(".astro") || file.endsWith(".ts"))
  .sort();

const FORMS = SOURCE_FILES.flatMap(formsIn);

describe("every form declares a method that keeps its fields out of the address", () => {
  test("the scan sees the forms", () => {
    expect(FORMS.length).toBeGreaterThan(100);
  });

  test('a form is method="post" or "dialog" unless it is a listed GET form', () => {
    const offenders = FORMS.filter(
      (form) =>
        form.method !== "post" &&
        form.method !== "dialog" &&
        !(form.method === "get" && form.file in NATIVE_GET_FORMS)
    ).map((form) => `${form.file}:${form.line} method="${form.method}"`);

    expect(offenders).toEqual([]);
  });

  test("the list of native GET forms is exact", () => {
    const found: Record<string, number> = {};

    for (const form of FORMS) {
      if (form.method === "get") {
        found[form.file] = (found[form.file] ?? 0) + 1;
      }
    }

    expect(found).toEqual(NATIVE_GET_FORMS);
  });

  test("no GET form holds a password, secret, token or sign-in identifier", () => {
    const offenders = FORMS.filter(
      (form) => form.method === "get" && SENSITIVE_FIELD.test(form.body)
    ).map((form) => `${form.file}:${form.line}`);

    expect(offenders).toEqual([]);
  });
});

/** Pages that read what a request carries, with the reason each one may. */
const PAGES_READING_A_REQUEST: Record<string, string> = {
  "src/pages/api/v1/auth/preferences.ts":
    "an API endpoint, not a page; the locale switcher posts JSON to it"
};

describe("nothing turns a submit into something else", () => {
  test("no element overrides the action or method of its form", () => {
    const offenders = SOURCE_FILES.filter((file) =>
      /\bform(?:action|method)\s*=/i.test(
        readFileSync(path.join(ROOT, file), "utf8")
      )
    );

    expect(offenders).toEqual([]);
  });

  // What makes `method="post"` on a screen safe: its render ignores the body.
  test("no page reads the request method or a form body", () => {
    const readers = SOURCE_FILES.filter(
      (file) =>
        file.startsWith("src/pages/") &&
        /\brequest\s*\.\s*method\b|\bformData\s*\(/i.test(
          readFileSync(path.join(ROOT, file), "utf8")
        )
    );

    expect(readers).toEqual(Object.keys(PAGES_READING_A_REQUEST));
  });
});
