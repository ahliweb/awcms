/**
 * Measurement for #1963 (A-PERF-02) and #1983 (C-PERF-05): what a public GET
 * pays, in database statements, to decide "no redirect" for the cases the two
 * issues name. This file records numbers; it deliberately changes no behavior.
 *
 * `middleware-query-budget.integration.test.ts` already pins the one case a
 * deployment with a verified custom domain hits (host resolves, no rule). This
 * file adds the cases it does not cover: an unknown or hostile `Host`, the
 * default-tenant fallback modes, the retired `/news/**` path, query-string
 * variation (cache busters), and the 404 observation write that follows a
 * 404 response.
 *
 * Counts come from `countPoolQueries`, so they are FLOORS: the `BEGIN` and
 * `COMMIT` of every `sql.begin` are real round trips that no Proxy can see.
 * Each tenant transaction therefore costs two more than the number shown.
 *
 * The numbers are exact on purpose. If one changes, the cost of every public
 * request changed; update it deliberately, with the reason.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  appRoleActivated,
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { countPoolQueries } from "./query-budget";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { recordNotFoundObservation } from "../../src/modules/seo-distribution/application/not-found-directory";
import { resolvePublicRedirect } from "../../src/modules/seo-distribution/application/redirect-resolution-service";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const HOST = "example.com";
const NOW = new Date("2026-12-15T00:00:00.000Z");

const HOST_ENV = {
  PUBLIC_TENANT_RESOLUTION_MODE: "host_default"
} as NodeJS.ProcessEnv;

/** Default-tenant fallback (an offline/LAN deployment with no custom domain). */
const DEFAULT_CODE_ENV = {
  PUBLIC_DEFAULT_TENANT_CODE: "budget"
} as NodeJS.ProcessEnv;

function request(path: string, host: string = HOST): Request {
  return new Request(`https://${host}${path}`, { headers: { host } });
}

function options(pathname: string, search = "") {
  return { pathname, search, locale: null, now: NOW };
}

async function seedTenant(): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${TENANT}, 'budget', 'Budget Tenant', 'active')
  `;
}

async function seedPrimaryDomain(): Promise<void> {
  await withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
    await tx`
      INSERT INTO awcms_tenant_domains
        (tenant_id, hostname, normalized_hostname, domain_type, status, is_primary)
      VALUES (${TENANT}, ${HOST}, ${HOST}, 'custom_domain', 'active', true)
    `;
  });
}

const suite = integrationEnabled ? describe : describe.skip;

suite("public GET decision cost (#1963 / #1983 measurement)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seedTenant();
  });

  // `resolveRetiredNewsRedirect` and the default-tenant fallback read
  // `process.env` directly (the `env` argument only reaches the host-based
  // strategy), so the process environment is what production would see.
  const savedEnv: Record<string, string | undefined> = {};
  const setProcessEnv = (values: Record<string, string>) => {
    for (const [key, value] of Object.entries(values)) {
      savedEnv[key] = process.env[key];
      process.env[key] = value;
    }
  };
  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("random 404 path on a custom domain: same cost as any path (5 + BEGIN/COMMIT)", async () => {
    if (!appRoleActivated) return;
    await seedPrimaryDomain();

    const { result, queries } = await countPoolQueries(getRuntimeSql(), (sql) =>
      resolvePublicRedirect(
        sql,
        request("/zz-no-such-page-123"),
        options("/zz-no-such-page-123"),
        HOST_ENV
      )
    );

    expect(result.kind).toBe("passthrough");
    expect(queries).toBe(5);
  });

  test("cache-buster query strings add no statements and are not a cache dimension of the decision", async () => {
    if (!appRoleActivated) return;
    await seedPrimaryDomain();

    const counts: number[] = [];
    for (const search of ["", "?cb=1", "?cb=2", "?cb=3"]) {
      const { queries } = await countPoolQueries(getRuntimeSql(), (sql) =>
        resolvePublicRedirect(
          sql,
          request(`/about${search}`),
          options("/about", search),
          HOST_ENV
        )
      );
      counts.push(queries);
    }

    expect(counts).toEqual([5, 5, 5, 5]);
  });

  test("unknown Host (bot, scanner, raw IP) in host_default mode, no default tenant: 2 statements, no transaction", async () => {
    if (!appRoleActivated) return;
    await seedPrimaryDomain();
    setProcessEnv({ PUBLIC_TENANT_RESOLUTION_MODE: "host_default" });

    const { result, queries } = await countPoolQueries(getRuntimeSql(), (sql) =>
      resolvePublicRedirect(
        sql,
        request("/about", "unknown.invalid"),
        options("/about"),
        HOST_ENV
      )
    );

    // host lookup, then the setup-state fallback (no env default configured).
    // No tenant, so no transaction is opened.
    expect(result.kind).toBe("skip");
    expect(queries).toBe(2);
  });

  test("default-tenant fallback mode (PUBLIC_DEFAULT_TENANT_CODE), no host mapping", async () => {
    if (!appRoleActivated) return;
    setProcessEnv({ PUBLIC_DEFAULT_TENANT_CODE: "budget" });

    const { result, queries } = await countPoolQueries(getRuntimeSql(), (sql) =>
      resolvePublicRedirect(
        sql,
        request("/about", "any.example"),
        options("/about"),
        DEFAULT_CODE_ENV
      )
    );

    // default-tenant lookup by code, SET LOCAL, module entry, domain set, rule
    // lookup: one tenant transaction, no host query.
    expect(result.kind).toBe("passthrough");
    expect(queries).toBe(5);
  });

  test("retired /news/** path resolves the tenant once for both strategies", async () => {
    if (!appRoleActivated) return;
    await seedPrimaryDomain();
    setProcessEnv({ PUBLIC_TENANT_RESOLUTION_MODE: "host_default" });

    const { result, queries } = await countPoolQueries(getRuntimeSql(), (sql) =>
      resolvePublicRedirect(
        sql,
        request("/news/some-article"),
        options("/news/some-article"),
        HOST_ENV
      )
    );

    // One tenant transaction shared by both strategies (#2114): the tenant is
    // resolved once and its domain set read once. Before #2114 the retired
    // strategy resolved the same tenant again, for 10 statements.
    expect(result.kind).toBe("redirect");
    expect(queries).toBe(7);
  });

  test("the 404 observation write after a 404 response", async () => {
    if (!appRoleActivated) return;
    await seedPrimaryDomain();

    const { queries } = await countPoolQueries(getRuntimeSql(), (sql) =>
      withTenantOrThrow(sql, TENANT, async (tx) => {
        await recordNotFoundObservation(tx, TENANT, {
          normalizedPath: "/zz-no-such-page-123",
          referrerDomain: null,
          locale: null,
          domainHost: HOST,
          at: NOW
        });
      })
    );

    // SET LOCAL + INSERT ... ON CONFLICT, plus BEGIN/COMMIT uncounted.
    expect(queries).toBe(2);
  });
});
