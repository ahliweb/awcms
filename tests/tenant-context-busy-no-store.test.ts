/**
 * A `DATABASE_BUSY` answer is a moment in time, not a resource. Its `503` must
 * carry `Cache-Control: no-store` so a CDN or shared cache never stores it and
 * replays it to later clients (Issue #2006, accepted option 1).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  getDatabaseCircuitBreaker,
  resetDatabaseCircuitBreakerForTests
} from "../src/lib/database/circuit-breaker";
import { resetWorkClassGatesForTests } from "../src/lib/database/work-class";
import {
  withTenant,
  withTenantOrThrow
} from "../src/lib/database/tenant-context";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

function fakeSql(): Bun.SQL {
  const fakeTx = { unsafe: async () => [] } as unknown as Bun.TransactionSQL;

  return {
    begin: async (callback: (tx: Bun.TransactionSQL) => Promise<unknown>) =>
      callback(fakeTx)
  } as unknown as Bun.SQL;
}

/** Drives the breaker open without touching a database. */
async function openTheBreaker(sql: Bun.SQL): Promise<void> {
  const boom = new Bun.SQL.PostgresError("connection failure", {
    code: "08006",
    errno: "08006"
  });

  for (let i = 0; i < 5; i += 1) {
    await withTenantOrThrow(sql, TENANT_ID, async () => {
      throw boom;
    }).catch(() => undefined);
  }

  expect(getDatabaseCircuitBreaker().wouldAllowAttempt(new Date())).toBe(false);
}

describe("DATABASE_BUSY refusal headers", () => {
  beforeEach(() => {
    resetDatabaseCircuitBreakerForTests();
    resetWorkClassGatesForTests();
  });

  afterEach(() => {
    resetDatabaseCircuitBreakerForTests();
    resetWorkClassGatesForTests();
  });

  test("the 503 from an open breaker is marked no-store and keeps Retry-After", async () => {
    const sql = fakeSql();
    await openTheBreaker(sql);

    const response = await withTenant(
      sql,
      TENANT_ID,
      async () => new Response("should never run")
    );

    expect(response).toBeInstanceOf(Response);
    const busy = response as Response;
    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).toBe("30");
    expect(busy.headers.get("cache-control")).toBe("no-store");
    expect(
      ((await busy.json()) as { error: { code: string } }).error.code
    ).toBe("DATABASE_BUSY");
  });
});
