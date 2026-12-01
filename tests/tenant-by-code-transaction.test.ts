/**
 * Issue #1632 — a public page view resolves its tenant and opens its tenant
 * transaction in ONE transaction.
 *
 * Before: an autocommit `resolvePublicTenantByCode(sql, code)` (its own pool
 * checkout, outside the work-class gate and the breaker) followed by a second,
 * separate `withTenantOrThrow` transaction. The fake below distinguishes the
 * two shapes: an autocommit statement is a call on `sql` itself, a statement in
 * the transaction is a call on `tx`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { stripComments } from "../scripts/lib/source-text";
import { resetDatabaseCircuitBreakerForTests } from "../src/lib/database/circuit-breaker";
import {
  DatabaseBusyError,
  withTenantByCodeOrThrow
} from "../src/lib/database/tenant-context";
import {
  acquireWorkClassSlot,
  resetWorkClassGatesForTests
} from "../src/lib/database/work-class";

const TENANT_ROW = {
  id: "11111111-1111-1111-1111-111111111111",
  tenant_code: "acme",
  tenant_name: "Acme",
  default_locale: "id"
};

function fakeSql(rows: unknown[]): { sql: Bun.SQL; log: string[] } {
  const log: string[] = [];
  const tx = Object.assign(
    async (strings: TemplateStringsArray) => {
      log.push(
        `tx:${strings.join("?").includes("awcms_tenants") ? "tenant-lookup" : "other"}`
      );
      return rows;
    },
    {
      unsafe: async () => {
        log.push("tx:unsafe");
        return [];
      }
    }
  );
  const sql = Object.assign(
    async () => {
      log.push("sql:autocommit");
      return [];
    },
    {
      begin: async (callback: (t: unknown) => Promise<unknown>) => {
        log.push("begin");
        return callback(tx);
      }
    }
  );

  return { sql: sql as unknown as Bun.SQL, log };
}

describe("withTenantByCodeOrThrow (Issue #1632)", () => {
  beforeEach(() => {
    resetDatabaseCircuitBreakerForTests();
    resetWorkClassGatesForTests();
  });
  afterEach(() => {
    resetDatabaseCircuitBreakerForTests();
    resetWorkClassGatesForTests();
  });

  test("one transaction: no autocommit statement, lookup is the first statement inside it", async () => {
    const { sql, log } = fakeSql([TENANT_ROW]);

    const outcome = await withTenantByCodeOrThrow(
      sql,
      "acme",
      async (_tx, tenant) => {
        log.push("fn");
        return tenant;
      }
    );

    expect(outcome).toEqual({
      status: "ok",
      value: {
        tenantId: TENANT_ROW.id,
        tenantCode: "acme",
        tenantName: "Acme",
        defaultLocale: "id"
      }
    });
    expect(log).toEqual(["begin", "tx:tenant-lookup", "fn"]);
    expect(log.filter((entry) => entry === "begin")).toHaveLength(1);
    expect(log).not.toContain("sql:autocommit");
  });

  test("unknown or inactive tenant: generic outcome, fn never runs", async () => {
    const { sql, log } = fakeSql([]);
    let ran = false;

    const outcome = await withTenantByCodeOrThrow(sql, "nobody", async () => {
      ran = true;
    });

    expect(outcome).toEqual({ status: "unknown_tenant" });
    expect(ran).toBe(false);
    expect(log).toEqual(["begin", "tx:tenant-lookup"]);
  });

  test("a saturated work class still refuses BEFORE any statement, as DatabaseBusyError", async () => {
    // The interactive class has a bounded queue; fill it and every slot.
    const held = [];
    try {
      for (;;) {
        held.push(await acquireWorkClassSlot("interactive", 5));
      }
    } catch {
      // saturated: queue full or timed out
    }

    const { sql, log } = fakeSql([TENANT_ROW]);

    await expect(
      withTenantByCodeOrThrow(sql, "acme", async () => "x", {
        queueTimeoutMs: 5
      })
    ).rejects.toBeInstanceOf(DatabaseBusyError);
    expect(log).toEqual([]);

    for (const slot of held) slot.release();
  });
});

describe("public blog view routes use the merged transaction (Issue #1632)", () => {
  const ROUTES = [
    "src/pages/blog/[tenantCode]/index.ts",
    "src/pages/blog/[tenantCode]/[slug].ts",
    "src/pages/blog/[tenantCode]/category/[slug].ts",
    "src/pages/blog/[tenantCode]/tag/[slug].ts",
    "src/pages/blog/[tenantCode]/pages/[slug].ts"
  ];

  for (const route of ROUTES) {
    test(`${route} no longer does an autocommit tenant lookup before its transaction`, async () => {
      const source = stripComments(await Bun.file(route).text());

      expect(source).toContain("withTenantByCodeOrThrow(");
      expect(source).not.toContain("resolvePublicTenantByCode");
      expect(source).not.toMatch(/\bwithTenantOrThrow\b/);
      // Unknown tenant stays the generic 404.
      expect(source).toContain('outcome.status === "ok"');
    });
  }
});
