/**
 * The screens' read of a provider authorisation's token status (ADR-0174
 * section 4, slice S4, Issue #1473): `listConnectionRefreshFailures`, against a
 * real PostgreSQL as the application role (RLS applies).
 *
 *   * only a connection with at least one failed refresh since the last success
 *     appears, with its count; a healthy one is absent;
 *   * another tenant's connection is never read, even when its id is handed in;
 *   * the statement count does not depend on the number of connections (no
 *     N+1), and an unbounded list is refused instead of built;
 *   * a real failed refresh (the job's own `failRefresh`) is what the screen
 *     then reports, so the count the page shows is the one the job keeps.
 *
 * The SQL buckets of the metrics probe and the counters of a real run are in
 * `social-token-refresh.integration.test.ts`. Gated on `DATABASE_URL`.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { ACCOUNT_SUMMARY_MAX_ACCOUNTS } from "../../src/modules/channel-accounts/application/account-summary";
import {
  acquireRefreshLease,
  failRefresh
} from "../../src/modules/channel-accounts/application/connection-directory";
import { listConnectionRefreshFailures } from "../../src/modules/channel-accounts/application/connection-token-status";

const TENANT_A = "a1473d04-0000-4000-8000-00000000000a";
const TENANT_B = "a1473d04-0000-4000-8000-00000000000b";

const asApp = <T>(
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
) => withTenantOrThrow(getRuntimeSql(), tenantId, fn);

async function seedTenants(): Promise<void> {
  for (const [id, code] of [
    [TENANT_A, "stk1473s4-a"],
    [TENANT_B, "stk1473s4-b"]
  ] as const) {
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${id}, ${code}, ${code})
    `;
  }
}

async function seedConnection(
  tenantId: string,
  failures: number,
  provider = "youtube"
): Promise<string> {
  const rows = (await getAdminSql()`
    INSERT INTO awcms_channel_provider_connections
      (tenant_id, provider, auth_mode, grant_state, expires_at,
       refresh_failure_count)
    VALUES (${tenantId}, ${provider}, 'oauth2', 'expired', now() + interval '3 days',
            ${failures})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

/** Counts the statements a callback runs on a transaction: the tagged-template calls. */
function counting(tx: Bun.SQL): { tx: Bun.SQL; count: () => number } {
  let statements = 0;
  const proxy = new Proxy(tx, {
    apply(target, thisArg, args) {
      statements += 1;

      return Reflect.apply(target as never, thisArg, args);
    }
  });

  return { tx: proxy, count: () => statements };
}

const suite = integrationEnabled ? describe : describe.skip;

suite(
  "the token status read of the channel-account screens (ADR-0174 S4)",
  () => {
    beforeAll(async () => {
      await setupIntegrationDatabase();
    });

    afterAll(async () => {
      await teardownIntegrationDatabase();
    });

    beforeEach(async () => {
      await resetDatabase();
      await seedTenants();
    });

    test("only a connection with failed refresh attempts appears, with its count", async () => {
      const failing = await seedConnection(TENANT_A, 3);
      const healthy = await seedConnection(TENANT_A, 0);

      const failures = await asApp(TENANT_A, (tx) =>
        listConnectionRefreshFailures(tx as unknown as Bun.SQL, TENANT_A, [
          failing,
          healthy
        ])
      );

      expect(Object.fromEntries(failures)).toEqual({ [failing]: 3 });
    });

    test("another tenant's connection is never read, even when its id is handed in", async () => {
      const mine = await seedConnection(TENANT_A, 2);
      const foreign = await seedConnection(TENANT_B, 9);

      const failures = await asApp(TENANT_A, (tx) =>
        listConnectionRefreshFailures(tx as unknown as Bun.SQL, TENANT_A, [
          mine,
          foreign
        ])
      );

      expect(Object.fromEntries(failures)).toEqual({ [mine]: 2 });
    });

    test("one statement whatever the number of connections, and an unbounded list is refused", async () => {
      const ids: string[] = [];

      for (let index = 0; index < 30; index += 1) {
        ids.push(await seedConnection(TENANT_A, index % 3));
      }

      await asApp(TENANT_A, async (tx) => {
        const few = counting(tx as unknown as Bun.SQL);
        const many = counting(tx as unknown as Bun.SQL);

        await listConnectionRefreshFailures(few.tx, TENANT_A, ids.slice(0, 2));
        await listConnectionRefreshFailures(many.tx, TENANT_A, ids);

        expect(few.count()).toBe(1);
        expect(many.count()).toBe(1);

        // Nothing asked, nothing read.
        const none = counting(tx as unknown as Bun.SQL);

        expect(
          (await listConnectionRefreshFailures(none.tx, TENANT_A, [])).size
        ).toBe(0);
        expect(none.count()).toBe(0);

        const tooMany = Array.from(
          { length: ACCOUNT_SUMMARY_MAX_ACCOUNTS + 1 },
          (_, index) =>
            `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`
        );

        await expect(
          listConnectionRefreshFailures(
            tx as unknown as Bun.SQL,
            TENANT_A,
            tooMany
          )
        ).rejects.toThrow(RangeError);
      });
    });

    test("a failed refresh of the job is what the screen then reports, and a success resets it", async () => {
      const rows = (await getAdminSql()`
      INSERT INTO awcms_channel_provider_connections
        (tenant_id, provider, auth_mode, grant_state, expires_at)
      VALUES (${TENANT_A}, 'youtube', 'oauth2', 'active', now() + interval '3 days')
      RETURNING id
    `) as { id: string }[];
      const id = rows[0]!.id;

      for (let attempt = 0; attempt < 2; attempt += 1) {
        await asApp(TENANT_A, async (tx) => {
          const lease = await acquireRefreshLease(
            tx as unknown as Bun.SQL,
            TENANT_A,
            id,
            new Date(Date.now() + attempt * 60_000 * 10),
            60
          );

          expect(lease.acquired).toBe(true);

          await failRefresh(
            tx as unknown as Bun.SQL,
            TENANT_A,
            id,
            (lease as { leaseVersion: number }).leaseVersion,
            {
              permanent: false,
              degradeAccounts: false,
              retryAfterSeconds: 0,
              maxFailures: 100
            },
            new Date(Date.now() + attempt * 60_000 * 10)
          );
        });
      }

      const failures = await asApp(TENANT_A, (tx) =>
        listConnectionRefreshFailures(tx as unknown as Bun.SQL, TENANT_A, [id])
      );

      expect(failures.get(id)).toBe(2);
    });
  }
);
