/**
 * A public page view is ONE gated transaction, under the right tenant, with the
 * same response contract as before (Issue #1632, merged by #1706).
 *
 * `tests/tenant-by-code-transaction.test.ts` pins the helper against a fake
 * `sql`, and `integration/tenant-by-code-transaction.integration.test.ts` pins
 * the RLS context against a real database. Neither goes through the five ROUTES,
 * which is where a regression would actually land: a route that calls
 * `resolvePublicTenantByCode` again, or opens a second `withTenantOrThrow`
 * around its work, passes both of them and still pays two transactions per view.
 * This file drives the real `GET` handlers.
 *
 * ## What is pinned, per route
 *
 * - exactly ONE `begin` on the pool per view (the work-class gate admits the
 *   whole view as one `interactive` slot; a second `begin` is a second slot and a
 *   second round trip pair);
 * - the response is the page, and its HEADERS are exactly `content-type`. The
 *   cache policy (`Cache-Control`, `Vary`, `Surrogate-*`) is decided by the
 *   middleware from the path and from `locals.edgeCacheTenantId`; a route that
 *   started stamping its own cache header would override or contradict it, and a
 *   route that stopped publishing the tenant would silently lose caching;
 * - the canonical and the hreflang set are the locale-PREFIXED URLs (ADR-0098),
 *   never the bare alias the 307 serves;
 * - tenant A's code never reaches tenant B's row, even when both tenants hold
 *   the same slug, and the tenant context is not left bound on the connection.
 *
 * ## Which database, and counting `begin`
 *
 * The routes call `getDatabaseClient()`, a process-wide memoized pool the test
 * cannot replace, and in CI that pool is the SUPERUSER of the scratch database,
 * which bypasses RLS: a route test against it would pass even with the tenant
 * context unbound. So the test seeds the ephemeral database (WORLD 1, as the
 * admin) and points the routes' `begin` at the least-privilege RUNTIME pool
 * (`getRuntimeSql()`, `awcms_app` or the non-superuser owner, both under
 * `FORCE` RLS). That is sound because `runGatedTransaction` reaches the pool
 * only through `sql.begin`; the same patch is where `begin` is counted, and it
 * is restored in a `finally`.
 *
 * A statement issued outside a transaction (an autocommit lookup) is a call of
 * the pool itself and cannot be intercepted this way; that shape is excluded by
 * the source assertion in `tests/tenant-by-code-transaction.test.ts` and by the
 * lookup now running on `tx`, which this file proves by the tenant being
 * resolved, under RLS, with exactly one `begin`.
 *
 * Gated on `DATABASE_URL` (harness section Gating, WORLD 2).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";
import type { APIRoute } from "astro";

import {
  getAdminSql,
  getHandlerDatabaseClient,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { GET as blogIndex } from "../../src/pages/blog/[tenantCode]/index";
import { GET as blogPost } from "../../src/pages/blog/[tenantCode]/[slug]";
import { GET as blogCategory } from "../../src/pages/blog/[tenantCode]/category/[slug]";
import { GET as blogTag } from "../../src/pages/blog/[tenantCode]/tag/[slug]";
import { GET as blogPage } from "../../src/pages/blog/[tenantCode]/pages/[slug]";

const TENANT_A = "16321632-1632-4632-8632-163216321601";
const TENANT_B = "16321632-1632-4632-8632-163216321602";
const TENANT_S = "16321632-1632-4632-8632-163216321603";
const CODE_A = "view-tx-a";
const CODE_B = "view-tx-b";
const CODE_S = "view-tx-suspended";
const AUTHOR = "16321632-1632-4632-8632-163216321699";
const SLUG = "shared-slug";

type View = {
  name: string;
  handler: APIRoute;
  /** The path after `/blog/{code}`, and the slug param when the route has one. */
  suffix: string;
  slug?: string;
  /** The canonical URL path (after the origin) of tenant `code` for this view. */
  canonical: (code: string) => string;
};

const VIEWS: View[] = [
  {
    name: "index",
    handler: blogIndex,
    suffix: "",
    canonical: (code) => `/id/blog/${code}`
  },
  {
    name: "post",
    handler: blogPost,
    suffix: `/${SLUG}`,
    slug: SLUG,
    canonical: (code) => `/id/blog/${code}/${SLUG}`
  },
  {
    name: "category",
    handler: blogCategory,
    suffix: `/category/${SLUG}`,
    slug: SLUG,
    canonical: (code) => `/id/blog/${code}/category/${SLUG}`
  },
  {
    name: "tag",
    handler: blogTag,
    suffix: `/tag/${SLUG}`,
    slug: SLUG,
    canonical: (code) => `/id/blog/${code}/tag/${SLUG}`
  },
  {
    name: "page",
    handler: blogPage,
    suffix: `/pages/${SLUG}`,
    slug: SLUG,
    canonical: (code) => `/id/blog/${code}/pages/${SLUG}`
  }
];

async function seedTenant(
  id: string,
  code: string,
  status: "active" | "suspended",
  label: string
): Promise<void> {
  const sql = getAdminSql();

  await sql`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${id}, ${code}, ${`Tenant ${label}`}, ${status})
  `;

  const [post] = (await sql`
    INSERT INTO awcms_blog_posts
      (tenant_id, author_tenant_user_id, title, slug, content_json, content_text,
       status, visibility, locale, published_at)
    VALUES (${id}, ${AUTHOR}, ${`Post of ${label}`}, ${SLUG}, '{}'::jsonb,
            ${`body of ${label}`}, 'published', 'public', 'id',
            now() - interval '1 hour')
    RETURNING id
  `) as { id: string }[];

  await sql`
    INSERT INTO awcms_blog_pages
      (tenant_id, author_tenant_user_id, title, slug, content_json, content_text,
       status, visibility, locale, published_at)
    VALUES (${id}, ${AUTHOR}, ${`Page of ${label}`}, ${SLUG}, '{}'::jsonb,
            ${`page body of ${label}`}, 'published', 'public', 'id',
            now() - interval '1 hour')
  `;

  for (const type of ["category", "tag"] as const) {
    const [term] = (await sql`
      INSERT INTO awcms_blog_terms (tenant_id, taxonomy_type, name, slug)
      VALUES (${id}, ${type}, ${`${type} of ${label}`}, ${SLUG})
      RETURNING id
    `) as { id: string }[];

    await sql`
      INSERT INTO awcms_blog_post_terms (tenant_id, post_id, term_id)
      VALUES (${id}, ${post!.id}, ${term!.id})
    `;
  }
}

/** Runs `handler` with `begin` on the shared pool counted, then restores it. */
async function view(
  v: View,
  code: string
): Promise<{
  begins: number;
  response: Response;
  html: string;
  locals: Record<string, unknown>;
}> {
  const client = getHandlerDatabaseClient() as unknown as {
    begin: (...args: unknown[]) => unknown;
  };
  const original = client.begin;
  const runtime = getRuntimeSql();
  let begins = 0;

  client.begin = function counted(...args: unknown[]) {
    begins += 1;

    return (
      runtime as unknown as { begin: (...a: unknown[]) => unknown }
    ).begin(...args);
  };

  try {
    const url = new URL(`http://integration.test/blog/${code}${v.suffix}`);
    const locals: Record<string, unknown> = { locale: "id" };
    const response = await v.handler({
      locals,
      params: { tenantCode: code, ...(v.slug ? { slug: v.slug } : {}) },
      request: new Request(url),
      url
    } as unknown as Parameters<APIRoute>[0]);
    const html = await response.text();

    return { begins, response, html, locals };
  } finally {
    client.begin = original;
  }
}

const suite = integrationEnabled ? describe : describe.skip;

suite("a public page view is one gated transaction (Issue #1632)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seedTenant(TENANT_A, CODE_A, "active", "A");
    await seedTenant(TENANT_B, CODE_B, "active", "B");
    await seedTenant(TENANT_S, CODE_S, "suspended", "S");
  });

  for (const v of VIEWS) {
    describe(`${v.name} view`, () => {
      test("exactly one transaction, a 200, and only content-type as a header", async () => {
        const { begins, response, html, locals } = await view(v, CODE_A);

        expect(begins).toBe(1);
        expect(response.status).toBe(200);
        expect([...response.headers.keys()]).toEqual(["content-type"]);
        expect(response.headers.get("content-type")).toBe(
          "text/html; charset=utf-8"
        );
        // The tenant is published for the edge cache on the serving path only.
        expect(locals.edgeCacheTenantId).toBe(TENANT_A);
        expect(html).toContain("<title>");
      });

      test("canonical and hreflang are the locale-prefixed URLs, never the bare alias", async () => {
        const { html } = await view(v, CODE_A);
        const canonical = `http://integration.test${v.canonical(CODE_A)}`;
        const bare = `http://integration.test/blog/${CODE_A}${v.suffix}`;

        expect(html).toContain(`<link rel="canonical" href="${canonical}"`);
        expect(html).toContain(
          `hreflang="id" href="http://integration.test/id/blog/${CODE_A}${v.suffix}"`
        );
        expect(html).toContain(
          `hreflang="en" href="http://integration.test/en/blog/${CODE_A}${v.suffix}"`
        );
        expect(html).toContain(
          `hreflang="x-default" href="http://integration.test/id/blog/${CODE_A}${v.suffix}"`
        );
        // The bare URL appears nowhere as a canonical or an alternate.
        expect(html).not.toContain(`rel="canonical" href="${bare}"`);
        expect(html).not.toContain(`href="${bare}"`);
      });

      test("tenant isolation: the same slug under tenant B's code shows B's row, never A's", async () => {
        const a = await view(v, CODE_A);
        const b = await view(v, CODE_B);

        expect(a.begins).toBe(1);
        expect(b.begins).toBe(1);

        if (v.name !== "index") {
          expect(a.html).toContain(" of A");
          expect(a.html).not.toContain(" of B");
          expect(b.html).toContain(" of B");
          expect(b.html).not.toContain(" of A");
        }

        // The canonical names the tenant that was asked for, nothing else.
        expect(a.html).toContain(`/blog/${CODE_A}`);
        expect(a.html).not.toContain(`/blog/${CODE_B}`);
        expect(b.html).toContain(`/blog/${CODE_B}`);
        expect(b.html).not.toContain(`/blog/${CODE_A}`);
      });

      test("unknown and suspended tenants are one generic 404 in one transaction, with nothing published", async () => {
        const unknown = await view(v, "view-tx-nobody");
        const suspended = await view(v, CODE_S);

        for (const outcome of [unknown, suspended]) {
          expect(outcome.begins).toBe(1);
          expect(outcome.response.status).toBe(404);
          expect(outcome.locals.edgeCacheTenantId).toBeUndefined();
        }

        expect(suspended.html).toBe(unknown.html);
        expect(suspended.html).not.toContain(CODE_S);
      });
    });
  }

  test("a missing post under a real tenant is the same 404 and publishes nothing", async () => {
    const missing: View = { ...VIEWS[1]!, slug: "no-such-post" };
    const out = await view({ ...missing, suffix: "/no-such-post" }, CODE_A);
    const unknown = await view(
      { ...missing, suffix: "/no-such-post" },
      "view-tx-nobody"
    );

    expect(out.begins).toBe(1);
    expect(out.response.status).toBe(404);
    expect(out.locals.edgeCacheTenantId).toBeUndefined();
    expect(out.html).toBe(unknown.html);
  });

  test("the tenant context is not left bound on any pooled connection after a view", async () => {
    await view(VIEWS[0]!, CODE_A);
    await view(VIEWS[1]!, CODE_B);

    // `getRuntimeSql()` holds 4 connections: touch all of them at once, so a
    // session-level GUC left on any one of them is seen.
    const rows = await Promise.all(
      Array.from({ length: 8 }, async () => {
        const [row] = (await getRuntimeSql()`
          SELECT current_setting('app.current_tenant_id', true) AS value,
                 pg_sleep(0.05)
        `) as { value: string | null }[];

        return row?.value ?? null;
      })
    );

    // Unbound is the role's fail-closed default (the nil uuid, which matches no
    // tenant), an empty string, or unset: never a real tenant id.
    for (const value of rows) {
      expect([null, "", "00000000-0000-0000-0000-000000000000"]).toContain(
        value
      );
    }
  });
});
