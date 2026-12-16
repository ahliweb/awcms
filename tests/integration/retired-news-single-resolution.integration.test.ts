/**
 * #1963 — a retired `/news/**` URL resolves the tenant ONCE and runs ONE tenant
 * transaction. Before this change both redirect strategies resolved the tenant
 * and opened a transaction of their own: 10 counted statements and two
 * transactions for a URL whose answer needs five.
 *
 * Counts are exact and are floors (`BEGIN`/`COMMIT` are not visible to the
 * counting Proxy). Transactions are counted separately by watching `begin`.
 * The behavior cases pin that the shared decision did not change an outcome.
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
import { createRedirect } from "../../src/modules/seo-distribution/application/redirect-directory";
import { resolvePublicRedirect } from "../../src/modules/seo-distribution/application/redirect-resolution-service";
import { validateRedirectInput } from "../../src/modules/seo-distribution/domain/redirect-rule";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ACTOR = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const HOST = "example.com";
const NOW = new Date("2026-12-15T00:00:00.000Z");
const HOST_ENV = {
  PUBLIC_TENANT_RESOLUTION_MODE: "host_default"
} as NodeJS.ProcessEnv;

const request = (path: string, host: string = HOST) =>
  new Request(`https://${host}${path}`, { headers: { host } });
const options = (pathname: string) => ({
  pathname,
  search: "",
  locale: null,
  now: NOW
});

/** Count `begin` calls on the pool, then hand the result to the statement counter. */
function countTransactions(sql: Bun.SQL): {
  sql: Bun.SQL;
  count: () => number;
} {
  let begins = 0;
  const proxy = new Proxy(sql, {
    get(target, prop, receiver) {
      if (prop === "begin") {
        return (...args: unknown[]) => {
          begins += 1;
          return (
            target as unknown as { begin: (...a: unknown[]) => unknown }
          ).begin(...args);
        };
      }
      return Reflect.get(target as object, prop, receiver);
    }
  }) as unknown as Bun.SQL;
  return { sql: proxy, count: () => begins };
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

suite("retired /news/** resolves the tenant once (#1963)", () => {
  const savedMode = process.env.PUBLIC_TENANT_RESOLUTION_MODE;

  beforeAll(async () => {
    await setupIntegrationDatabase();
  });
  afterAll(async () => {
    await teardownIntegrationDatabase();
  });
  beforeEach(async () => {
    await resetDatabase();
    await seedTenant();
    process.env.PUBLIC_TENANT_RESOLUTION_MODE = "host_default";
  });
  afterEach(() => {
    if (savedMode === undefined)
      delete process.env.PUBLIC_TENANT_RESOLUTION_MODE;
    else process.env.PUBLIC_TENANT_RESOLUTION_MODE = savedMode;
  });

  test("one tenant transaction and 7 counted statements (was 2 and 10)", async () => {
    if (!appRoleActivated) return;
    await seedPrimaryDomain();

    const tx = countTransactions(getRuntimeSql());
    const { result, queries } = await countPoolQueries(tx.sql, (sql) =>
      resolvePublicRedirect(
        sql,
        request("/news/some-article"),
        options("/news/some-article"),
        HOST_ENV
      )
    );

    expect(result).toEqual({
      kind: "redirect",
      status: 301,
      location: "http://example.com/blog/budget/some-article"
    });
    // host lookup, SET LOCAL, SEO module entry, domain set, rule lookup,
    // two route-settings reads. The domain set is read once and shared.
    expect(queries).toBe(7);
    expect(tx.count()).toBe(1);
  });

  test("an exact rule still beats the retired-family rewrite", async () => {
    if (!appRoleActivated) return;
    await seedPrimaryDomain();
    await withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
      const validation = validateRedirectInput(
        { sourcePath: "/news/12_slug.html", target: "/elsewhere" },
        { allowedHosts: [] }
      );
      if (!validation.ok) throw new Error("fixture rule invalid");
      await createRedirect(tx, TENANT, ACTOR, validation.value);
    });

    const result = await resolvePublicRedirect(
      getRuntimeSql(),
      request("/news/12_slug.html"),
      options("/news/12_slug.html"),
      HOST_ENV
    );

    expect(result).toMatchObject({ kind: "redirect", location: "/elsewhere" });
  });

  test("a tenant with no canonical host gets no retired redirect", async () => {
    if (!appRoleActivated) return;
    // No domain row: the default-tenant fallback resolves the tenant, but there
    // is no primary host to build a safe target from.
    process.env.PUBLIC_DEFAULT_TENANT_CODE = "budget";
    try {
      const result = await resolvePublicRedirect(
        getRuntimeSql(),
        request("/news/x", "unmapped.example"),
        options("/news/x"),
        HOST_ENV
      );
      expect(result.kind).not.toBe("redirect");
    } finally {
      delete process.env.PUBLIC_DEFAULT_TENANT_CODE;
    }
  });

  test("an unknown Host still skips with no transaction", async () => {
    if (!appRoleActivated) return;
    await seedPrimaryDomain();

    const tx = countTransactions(getRuntimeSql());
    const { result } = await countPoolQueries(tx.sql, (sql) =>
      resolvePublicRedirect(
        sql,
        request("/news/x", "unknown.invalid"),
        options("/news/x"),
        HOST_ENV
      )
    );

    expect(result.kind).toBe("skip");
    expect(tx.count()).toBe(0);
  });
});
