import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  getDatabaseCircuitBreaker,
  resetDatabaseCircuitBreakerForTests
} from "../src/lib/database/circuit-breaker";
import {
  acquireWorkClassSlot,
  resetWorkClassGatesForTests
} from "../src/lib/database/work-class";
import {
  withTenant,
  withTenantOrThrow
} from "../src/lib/database/tenant-context";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

/**
 * `withTenant` only ever calls `sql.begin(fn)` and, inside it,
 * `tx.unsafe(...)` to set the tenant GUC — a fake that implements just
 * those two calls is enough to exercise the catch-block logic without a
 * real Postgres connection (Issue #599: business-logic errors thrown by
 * `fn` must not trip the shared circuit breaker).
 */
function fakeSql(): Bun.SQL {
  const fakeTx = { unsafe: async () => [] } as unknown as Bun.TransactionSQL;

  return {
    begin: async (callback: (tx: Bun.TransactionSQL) => Promise<unknown>) =>
      callback(fakeTx)
  } as unknown as Bun.SQL;
}

describe("tenant transaction circuit breaker (Issue #599, extended by Issue #601)", () => {
  beforeEach(() => {
    resetDatabaseCircuitBreakerForTests();
    resetWorkClassGatesForTests();
  });

  afterEach(() => {
    resetDatabaseCircuitBreakerForTests();
    resetWorkClassGatesForTests();
  });

  test("a Postgres integrity constraint violation (23xxx) does not trip the breaker", async () => {
    const sql = fakeSql();
    const violation = new Bun.SQL.PostgresError("duplicate key value", {
      code: "23505",
      errno: "23505"
    });

    for (let i = 0; i < 10; i++) {
      await expect(
        withTenantOrThrow(sql, TENANT_ID, async () => {
          throw violation;
        })
      ).rejects.toBe(violation);
    }

    const breaker = getDatabaseCircuitBreaker();

    expect(breaker.wouldAllowAttempt(new Date())).toBe(true);
  });

  test("a foreign-key violation (23503) does not trip the breaker", async () => {
    const sql = fakeSql();
    const violation = new Bun.SQL.PostgresError(
      "violates foreign key constraint",
      {
        code: "23503",
        errno: "23503"
      }
    );

    for (let i = 0; i < 10; i++) {
      await expect(
        withTenantOrThrow(sql, TENANT_ID, async () => {
          throw violation;
        })
      ).rejects.toBe(violation);
    }

    expect(getDatabaseCircuitBreaker().wouldAllowAttempt(new Date())).toBe(
      true
    );
  });

  test("a data exception (22P02 invalid_text_representation) does not trip the breaker", async () => {
    const sql = fakeSql();
    const violation = new Bun.SQL.PostgresError(
      "invalid input syntax for type uuid",
      {
        code: "22P02",
        errno: "22P02"
      }
    );

    for (let i = 0; i < 10; i++) {
      await expect(
        withTenantOrThrow(sql, TENANT_ID, async () => {
          throw violation;
        })
      ).rejects.toBe(violation);
    }

    expect(getDatabaseCircuitBreaker().wouldAllowAttempt(new Date())).toBe(
      true
    );
  });

  test("a program limit error (54000 index row size exceeds btree maximum) does not trip the breaker", async () => {
    const sql = fakeSql();
    const violation = new Bun.SQL.PostgresError(
      "index row size exceeds btree version 4 maximum",
      {
        code: "54000",
        errno: "54000"
      }
    );

    for (let i = 0; i < 10; i++) {
      await expect(
        withTenantOrThrow(sql, TENANT_ID, async () => {
          throw violation;
        })
      ).rejects.toBe(violation);
    }

    expect(getDatabaseCircuitBreaker().wouldAllowAttempt(new Date())).toBe(
      true
    );
  });

  test("a numeric data exception (22003 numeric_value_out_of_range) does not trip the breaker", async () => {
    const sql = fakeSql();
    const violation = new Bun.SQL.PostgresError("numeric field overflow", {
      code: "22003",
      errno: "22003"
    });

    for (let i = 0; i < 10; i++) {
      await expect(
        withTenantOrThrow(sql, TENANT_ID, async () => {
          throw violation;
        })
      ).rejects.toBe(violation);
    }

    expect(getDatabaseCircuitBreaker().wouldAllowAttempt(new Date())).toBe(
      true
    );
  });

  test("a genuine Postgres infra error (e.g. connection failure, 08xxx) still trips the breaker", async () => {
    const sql = fakeSql();
    const connectionError = new Bun.SQL.PostgresError("connection failure", {
      code: "08006",
      errno: "08006"
    });

    // Default failure threshold is 5 consecutive failures (circuit-breaker.ts).
    for (let i = 0; i < 5; i++) {
      await expect(
        withTenantOrThrow(sql, TENANT_ID, async () => {
          throw connectionError;
        })
      ).rejects.toBe(connectionError);
    }

    expect(getDatabaseCircuitBreaker().wouldAllowAttempt(new Date())).toBe(
      false
    );
  });

  test("an exception thrown by the handler (non-Postgres error) does not trip the breaker (Issue #1967)", async () => {
    const sql = fakeSql();
    const genericError = new Error("unexpected failure");

    for (let i = 0; i < 10; i++) {
      await expect(
        withTenantOrThrow(sql, TENANT_ID, async () => {
          throw genericError;
        })
      ).rejects.toBe(genericError);
    }

    expect(getDatabaseCircuitBreaker().wouldAllowAttempt(new Date())).toBe(
      true
    );
  });

  test.each([
    ["57014", "statement_timeout / query_canceled"],
    ["40P01", "deadlock_detected"],
    ["40001", "serialization_failure"],
    ["55P03", "lock_not_available"]
  ])(
    "five consecutive %s (%s) failures of one tenant do not open the breaker (Issue #1967)",
    async (sqlstate) => {
      const sql = fakeSql();
      const failure = new Bun.SQL.PostgresError("load outcome", {
        code: "ERR_POSTGRES_SERVER_ERROR",
        errno: sqlstate
      });

      for (let i = 0; i < 5; i++) {
        await expect(
          withTenantOrThrow(sql, TENANT_ID, async () => {
            throw failure;
          })
        ).rejects.toBe(failure);
      }

      expect(getDatabaseCircuitBreaker().wouldAllowAttempt(new Date())).toBe(
        true
      );
    }
  );

  test.each(["57014", "40001", "40P01", "55P03"])(
    "the request form answers %s with 503 and Retry-After, and does not count it",
    async (sqlstate) => {
      const sql = fakeSql();
      const failure = new Bun.SQL.PostgresError("load outcome", {
        code: "ERR_POSTGRES_SERVER_ERROR",
        errno: sqlstate
      });

      for (let i = 0; i < 5; i++) {
        const response = (await withTenant(sql, TENANT_ID, async () => {
          throw failure;
        })) as Response;

        expect(response.status).toBe(503);
        expect(response.headers.get("retry-after")).not.toBeNull();
        expect(response.headers.get("cache-control")).toContain("no-store");
        expect(await response.json()).toMatchObject({
          error: { code: "DATABASE_BUSY" }
        });
      }

      expect(getDatabaseCircuitBreaker().wouldAllowAttempt(new Date())).toBe(
        true
      );
    }
  );

  test("the request form still throws any other database or handler error", async () => {
    const sql = fakeSql();
    const violation = new Bun.SQL.PostgresError("duplicate key value", {
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "23505"
    });

    for (const failure of [violation, new Error("unexpected failure")]) {
      const outcome = withTenant(sql, TENANT_ID, async () => {
        throw failure;
      });

      await expect(outcome).rejects.toBe(failure);
    }
  });

  test.each(["08006", "08003", "53300", "57P01", "57P02", "57P03", "58000"])(
    "five consecutive infrastructure failures (%s) open the breaker (Issue #1967)",
    async (sqlstate) => {
      const sql = fakeSql();
      const failure = new Bun.SQL.PostgresError("infra", {
        code: "ERR_POSTGRES_SERVER_ERROR",
        errno: sqlstate
      });

      for (let i = 0; i < 5; i++) {
        await expect(
          withTenantOrThrow(sql, TENANT_ID, async () => {
            throw failure;
          })
        ).rejects.toBe(failure);
      }

      expect(getDatabaseCircuitBreaker().wouldAllowAttempt(new Date())).toBe(
        false
      );
    }
  );

  test("Bun-raised connection errors (no SQLSTATE) open the breaker (Issue #1967)", async () => {
    const sql = fakeSql();
    const closed = new Bun.SQL.PostgresError("Connection closed", {
      code: "ERR_POSTGRES_CONNECTION_CLOSED"
    });

    for (let i = 0; i < 5; i++) {
      await expect(
        withTenantOrThrow(sql, TENANT_ID, async () => {
          throw closed;
        })
      ).rejects.toBe(closed);
    }

    expect(getDatabaseCircuitBreaker().wouldAllowAttempt(new Date())).toBe(
      false
    );
  });

  test("a Bun-raised client-side error (no SQLSTATE, not a connection code) does not open the breaker (Issue #1967)", async () => {
    const sql = fakeSql();
    const syntax = new Bun.SQL.PostgresError("bad binding", {
      code: "ERR_POSTGRES_INVALID_QUERY_BINDING"
    });

    for (let i = 0; i < 5; i++) {
      await expect(
        withTenantOrThrow(sql, TENANT_ID, async () => {
          throw syntax;
        })
      ).rejects.toBe(syntax);
    }

    expect(getDatabaseCircuitBreaker().wouldAllowAttempt(new Date())).toBe(
      true
    );
  });

  test("a success still resets recorded state (no regression)", async () => {
    const sql = fakeSql();

    const result = await withTenantOrThrow(sql, TENANT_ID, async () => "ok");

    expect(result).toBe("ok");
    expect(getDatabaseCircuitBreaker().wouldAllowAttempt(new Date())).toBe(
      true
    );
  });

  test("an excluded integrity violation logs the SQLSTATE for observability, without recording a breaker failure", async () => {
    const sql = fakeSql();
    const violation = new Bun.SQL.PostgresError("duplicate key value", {
      code: "23505",
      errno: "23505"
    });

    const originalConsoleLog = console.log;
    const logLines: string[] = [];
    console.log = (line: string) => {
      logLines.push(line);
    };

    try {
      await expect(
        withTenantOrThrow(sql, TENANT_ID, async () => {
          throw violation;
        })
      ).rejects.toBe(violation);
    } finally {
      console.log = originalConsoleLog;
    }

    const entry = logLines
      .map((line) => JSON.parse(line))
      .find(
        (parsed) => parsed.message === "database.client_input_error_excluded"
      );

    expect(entry).toBeDefined();
    expect(entry.sqlstate).toBe("23505");
    expect(entry.tenantId).toBe(TENANT_ID);
  });
});

// Issue #743 — every 503 DATABASE_BUSY withTenant can return now carries a
// Retry-After header ("controlled 503 instead of cascading timeouts").
describe("graceful saturation and Retry-After (Issue #743)", () => {
  beforeEach(() => {
    resetDatabaseCircuitBreakerForTests();
    resetWorkClassGatesForTests();
  });

  afterEach(() => {
    resetDatabaseCircuitBreakerForTests();
    resetWorkClassGatesForTests();
  });

  test("circuit-open early return is 503 DATABASE_BUSY with Retry-After: 30", async () => {
    const sql = fakeSql();
    // Only infrastructure failures open the breaker (Issue #1967).
    const genericError = new Bun.SQL.PostgresError("boom", {
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "08006"
    });

    for (let i = 0; i < 5; i++) {
      await expect(
        withTenantOrThrow(sql, TENANT_ID, async () => {
          throw genericError;
        })
      ).rejects.toBe(genericError);
    }

    expect(getDatabaseCircuitBreaker().wouldAllowAttempt(new Date())).toBe(
      false
    );

    const response = await withTenant<Response>(
      sql,
      TENANT_ID,
      async () => new Response("should never run")
    );

    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("30");

    const body = (await response.json()) as {
      error: { code: string };
    };
    expect(body.error.code).toBe("DATABASE_BUSY");
  });

  test("a bounded-queue rejection (WorkClassQueueFullError) is 503 DATABASE_BUSY with Retry-After: 2 and logs database.pool.rejected", async () => {
    const sql = fakeSql();
    // "maintenance": max 1, default maxQueueDepth 4 — fill active (1) + queue (4).
    const active = await acquireWorkClassSlot("maintenance", 5_000);
    const queued = [
      acquireWorkClassSlot("maintenance", 5_000),
      acquireWorkClassSlot("maintenance", 5_000),
      acquireWorkClassSlot("maintenance", 5_000),
      acquireWorkClassSlot("maintenance", 5_000)
    ];
    await Promise.resolve();

    const originalConsoleLog = console.log;
    const logLines: string[] = [];
    console.log = (line: string) => {
      logLines.push(line);
    };

    let response: Response;
    try {
      response = await withTenant<Response>(
        sql,
        TENANT_ID,
        async () => new Response("should never run"),
        { workClass: "maintenance" }
      );
    } finally {
      console.log = originalConsoleLog;
    }

    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("2");

    const entry = logLines
      .map((line) => JSON.parse(line))
      .find((parsed) => parsed.message === "database.pool.rejected");
    expect(entry).toBeDefined();
    expect(entry.workClass).toBe("maintenance");

    active.release();
    for (const promise of queued) {
      (await promise).release();
    }
  });

  test("a work-class timeout (WorkClassTimeoutError) is 503 DATABASE_BUSY with Retry-After: 2 and logs database.pool.saturated", async () => {
    const sql = fakeSql();
    const active = await acquireWorkClassSlot("maintenance", 5_000);

    const response = await withTenant<Response>(
      sql,
      TENANT_ID,
      async () => new Response("should never run"),
      { workClass: "maintenance", queueTimeoutMs: 20 }
    );

    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("2");

    active.release();
  });
});

describe("tenant transaction half-open single probe (Issue #1409)", () => {
  beforeEach(() => {
    resetDatabaseCircuitBreakerForTests();
    resetWorkClassGatesForTests();
  });

  afterEach(() => {
    resetDatabaseCircuitBreakerForTests();
    resetWorkClassGatesForTests();
  });

  /** Opens the shared breaker with failures stamped long enough ago that its window has already elapsed. */
  function openThenElapse(): void {
    const long = new Date(Date.now() - 10 * 60_000);

    for (let i = 0; i < 5; i++) {
      getDatabaseCircuitBreaker().recordFailure(long);
    }
  }

  test("concurrent transactions while half-open: one runs, the rest are refused DATABASE_BUSY", async () => {
    openThenElapse();

    let finish!: () => void;
    const parked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let ran = 0;
    const calls = Array.from({ length: 6 }, async () => {
      const response = await withTenant(fakeSql(), TENANT_ID, async () => {
        ran += 1;
        await parked;

        return new Response("ok");
      });

      return response as Response;
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    finish();

    const results = await Promise.all(calls);
    const refused = results.filter((r) => r.status === 503);

    expect(ran).toBe(1);
    expect(refused).toHaveLength(5);
    expect(getDatabaseCircuitBreaker().getState(new Date())).toBe("closed");
  });

  test("a probe that ends without a verdict (client-input error) hands the probe on", async () => {
    openThenElapse();

    const clientInput = new Bun.SQL.PostgresError("string too long", {
      code: "22001",
      errno: "22001"
    });

    await expect(
      withTenantOrThrow(fakeSql(), TENANT_ID, async () => {
        throw clientInput;
      })
    ).rejects.toBe(clientInput);

    // Neither success nor failure was recorded; the probe must not stay held.
    expect(getDatabaseCircuitBreaker().getState(new Date())).toBe("half_open");
    expect(getDatabaseCircuitBreaker().wouldAllowAttempt(new Date())).toBe(
      true
    );
  });
});
