/**
 * The closed-week aggregate cache of the per-office workforce metrics (Issue
 * #1990, finding E-PERF-02), against a real PostgreSQL.
 *
 * ## What is proved
 *
 * - **Equality.** The cached answer is byte-for-byte what the live computation
 *   returns, on the first (miss) and on every later (hit) call.
 * - **Budget.** A hit costs a constant number of statements (count, fingerprint,
 *   lookup) whatever the tenant's size; the live computation costs three per 200
 *   employments. The numbers are printed so the PR can quote them.
 * - **Open weeks are never cached.** A week that has not ended AND settled is
 *   computed live and nothing is stored.
 * - **A correction is never hidden.** A superseding (corrected) event, a late
 *   event, a cancelled shift, an office change, a termination and a soft delete
 *   each turn the next read into a miss that equals a live computation.
 * - **Small groups stay suppressed** on a hit, and carry no number.
 * - **Isolation.** The stored rows are per tenant under RLS FORCE: another
 *   tenant's context sees none of them, and one tenant's aggregate is never
 *   returned for another.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import {
  FIXTURE_NOW_SETTLED,
  FIXTURE_NOW_UNSETTLED,
  FIXTURE_WEEK_FROM,
  FIXTURE_WEEK_TO,
  fixtureEmploymentId,
  seedWorkforceTenant
} from "./hr-workforce-group-cache-fixture";
import { countExecutedQueries } from "./query-budget";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  listGroupFigures,
  listGroupFiguresCached
} from "../../src/modules/hr-workforce/application/hr-workforce-metrics-directory";

const WINDOW = { from: FIXTURE_WEEK_FROM, to: FIXTURE_WEEK_TO };
let counter = 0;

const nextTenant = () => {
  counter += 1;

  return `c1990000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
};

const live = (tenantId: string) =>
  withTenantOrThrow(getRuntimeSql(), tenantId, (tx) =>
    listGroupFigures(tx, tenantId, WINDOW, FIXTURE_NOW_SETTLED)
  );

const cached = (tenantId: string, now: Date = FIXTURE_NOW_SETTLED) =>
  withTenantOrThrow(getRuntimeSql(), tenantId, (tx) =>
    listGroupFiguresCached(tx, tenantId, WINDOW, now)
  );

const counted = <T>(
  tenantId: string,
  work: (tx: Bun.TransactionSQL) => Promise<T>
) =>
  withTenantOrThrow(getRuntimeSql(), tenantId, (tx) =>
    countExecutedQueries(tx, work)
  );

/** Canonical JSON (sorted keys): jsonb does not preserve key order. */
const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value !== null && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value as Record<string, unknown>)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([key, inner]) => [key, canonical(inner)])
        )
      : value;

const groupsOf = (result: { tooLarge: boolean }) =>
  JSON.stringify(canonical((result as { groups?: unknown }).groups));

const storedRows = async (tenantId: string) =>
  (await getAdminSql()`
    SELECT week_start::text AS week_start FROM awcms_hr_workforce_group_aggregates
    WHERE tenant_id = ${tenantId}
  `) as { week_start: string }[];

const suite = integrationEnabled ? describe : describe.skip;

suite("hr_workforce closed-week group aggregate cache (Issue #1990)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  test("the first read computes and stores, later reads hit, and all equal the live computation", async () => {
    const tenantId = nextTenant();
    await seedWorkforceTenant({
      tenantId,
      code: "eq",
      employees: 600,
      offices: 3
    });

    const expected = groupsOf(await live(tenantId));
    const first = await cached(tenantId);
    const second = await cached(tenantId);
    const third = await cached(tenantId);

    expect(first.cache).toBe("miss");
    expect(second.cache).toBe("hit");
    expect(third.cache).toBe("hit");
    expect(groupsOf(first)).toBe(expected);
    expect(groupsOf(second)).toBe(expected);
    expect(groupsOf(third)).toBe(expected);
    // Three offices of 200 contributing employees each: shown, with the band.
    expect(JSON.parse(expected)).toHaveLength(3);
    expect(await storedRows(tenantId)).toEqual([{ week_start: "2026-11-02" }]);
  });

  test("budget: a hit costs a constant three statements, the live computation grows with the tenant", async () => {
    const small = nextTenant();
    const large = nextTenant();
    await seedWorkforceTenant({
      tenantId: small,
      code: "bs",
      employees: 200,
      offices: 4
    });
    await seedWorkforceTenant({
      tenantId: large,
      code: "bl",
      employees: 2_000,
      offices: 4
    });

    const liveSmall = await counted(small, (tx) =>
      listGroupFigures(tx, small, WINDOW, FIXTURE_NOW_SETTLED)
    );
    const liveLarge = await counted(large, (tx) =>
      listGroupFigures(tx, large, WINDOW, FIXTURE_NOW_SETTLED)
    );

    await cached(small);
    await cached(large);

    const hitSmall = await counted(small, (tx) =>
      listGroupFiguresCached(tx, small, WINDOW, FIXTURE_NOW_SETTLED)
    );
    const hitLarge = await counted(large, (tx) =>
      listGroupFiguresCached(tx, large, WINDOW, FIXTURE_NOW_SETTLED)
    );

    console.log(
      `BUDGET live: ${liveSmall.queries} statements (200 employments), ${liveLarge.queries} (2000); ` +
        `hit: ${hitSmall.queries} (200), ${hitLarge.queries} (2000)`
    );

    expect(hitSmall.result.cache).toBe("hit");
    expect(hitLarge.result.cache).toBe("hit");
    // Constant: count, fingerprint, lookup.
    expect(hitSmall.queries).toBe(3);
    expect(hitLarge.queries).toBe(3);
    // The live path scales with the tenant (3 statements per page of 200).
    expect(liveLarge.queries).toBeGreaterThan(liveSmall.queries * 5);
    expect(liveLarge.queries).toBeGreaterThanOrEqual(30);
    expect(groupsOf(hitLarge.result)).toBe(groupsOf(liveLarge.result));
  }, 60_000);

  test("measurement at the 10,000-employment ceiling (recorded in the PR)", async () => {
    const tenantId = nextTenant();
    await seedWorkforceTenant({
      tenantId,
      code: "ceiling",
      employees: 10_000,
      offices: 4
    });

    const t0 = performance.now();
    const liveRun = await counted(tenantId, (tx) =>
      listGroupFigures(tx, tenantId, WINDOW, FIXTURE_NOW_SETTLED)
    );
    const liveMs = Math.round(performance.now() - t0);
    const missRun = await counted(tenantId, (tx) =>
      listGroupFiguresCached(tx, tenantId, WINDOW, FIXTURE_NOW_SETTLED)
    );
    const t1 = performance.now();
    const hitRun = await counted(tenantId, (tx) =>
      listGroupFiguresCached(tx, tenantId, WINDOW, FIXTURE_NOW_SETTLED)
    );
    const hitMs = Math.round(performance.now() - t1);

    console.log(
      `CEILING 10000 employments: live ${liveRun.queries} statements ${liveMs} ms; ` +
        `miss ${missRun.queries} statements; hit ${hitRun.queries} statements ${hitMs} ms`
    );

    expect(missRun.result.cache).toBe("miss");
    expect(hitRun.result.cache).toBe("hit");
    expect(hitRun.queries).toBe(3);
    expect(groupsOf(hitRun.result)).toBe(groupsOf(liveRun.result));
  }, 120_000);

  test("an open or just-closed week is never served from the cache and nothing is stored", async () => {
    const tenantId = nextTenant();
    await seedWorkforceTenant({
      tenantId,
      code: "open",
      employees: 100,
      offices: 1
    });

    // The week ended ten hours ago: closed for the API, not yet settled.
    const unsettled = await cached(tenantId, FIXTURE_NOW_UNSETTLED);
    const unsettledAgain = await cached(tenantId, FIXTURE_NOW_UNSETTLED);
    // A week that has not ended.
    const openWeek = await withTenantOrThrow(getRuntimeSql(), tenantId, (tx) =>
      listGroupFiguresCached(
        tx,
        tenantId,
        {
          from: FIXTURE_WEEK_TO,
          to: new Date(FIXTURE_WEEK_TO.getTime() + 7 * 24 * 3_600_000)
        },
        new Date(FIXTURE_WEEK_TO.getTime() + 3 * 24 * 3_600_000)
      )
    );
    // A window that is not one whole ISO week is never stored either.
    const oddWindow = await withTenantOrThrow(getRuntimeSql(), tenantId, (tx) =>
      listGroupFiguresCached(
        tx,
        tenantId,
        {
          from: new Date(FIXTURE_WEEK_FROM.getTime() + 3_600_000),
          to: new Date(FIXTURE_WEEK_TO.getTime() + 3_600_000)
        },
        FIXTURE_NOW_SETTLED
      )
    );

    expect(unsettled.cache).toBe("bypass");
    expect(unsettledAgain.cache).toBe("bypass");
    expect(openWeek.cache).toBe("bypass");
    expect(oddWindow.cache).toBe("bypass");
    expect(await storedRows(tenantId)).toEqual([]);
  });

  describe("a correction to a closed week is reflected, never hidden", () => {
    type Mutation = {
      name: string;
      apply: (tenantId: string, officeIds: string[]) => Promise<void>;
    };
    const maintenance = async (
      fn: (tx: Bun.TransactionSQL) => Promise<unknown>
    ) => {
      await getAdminSql().begin(async (tx) => {
        await tx.unsafe("SET LOCAL session_replication_role = replica");
        await fn(tx);
      });
    };
    const mutations: Mutation[] = [
      {
        name: "an approved correction (a superseding clock-out)",
        apply: async (tenantId) => {
          const id = await fixtureEmploymentId(tenantId, 1);

          await maintenance(
            (tx) => tx`
              INSERT INTO awcms_hr_attendance_events
                (tenant_id, employment_id, kind, occurred_at, source,
                 client_event_key, supersedes_event_id, correction_id)
              SELECT ${tenantId}, ${id}, 'clock_out',
                     '2026-11-03T12:00:00Z'::timestamptz, 'correction',
                     'fix-1', e.id, gen_random_uuid()
              FROM awcms_hr_attendance_events e
              WHERE e.tenant_id = ${tenantId} AND e.employment_id = ${id}
                AND e.kind = 'clock_out'
            `
          );
        }
      },
      {
        name: "a late offline replay (a new event inside the week)",
        apply: async (tenantId) => {
          const id = await fixtureEmploymentId(tenantId, 2);

          await maintenance(
            (tx) => tx`
              INSERT INTO awcms_hr_attendance_events
                (tenant_id, employment_id, kind, occurred_at, source,
                 client_event_key)
              VALUES (${tenantId}, ${id}, 'clock_in',
                      '2026-11-05T08:00:00Z'::timestamptz, 'kiosk', 'late-1'),
                     (${tenantId}, ${id}, 'clock_out',
                      '2026-11-05T09:00:00Z'::timestamptz, 'kiosk', 'late-2')
            `
          );
        }
      },
      {
        name: "a cancelled shift",
        apply: async (tenantId) => {
          const id = await fixtureEmploymentId(tenantId, 3);

          await maintenance(
            (tx) => tx`
              UPDATE awcms_hr_shift_assignments
              SET status = 'cancelled', cancelled_at = now(), updated_at = now()
              WHERE tenant_id = ${tenantId} AND employment_id = ${id}
            `
          );
        }
      },
      {
        name: "an office change (a new current term)",
        apply: async (tenantId, officeIds) => {
          const id = await fixtureEmploymentId(tenantId, 4);

          await maintenance(async (tx) => {
            await tx`
              UPDATE awcms_hr_employment_terms
              SET effective_to = DATE '2026-11-10'
              WHERE tenant_id = ${tenantId} AND employment_id = ${id}
                AND effective_to IS NULL
            `;
            await tx`
              INSERT INTO awcms_hr_employment_terms
                (tenant_id, employment_id, office_id, employment_type, status,
                 effective_from)
              VALUES (${tenantId}, ${id}, ${officeIds[1]!}, 'permanent',
                      'active', DATE '2026-11-10')
            `;
          });
        }
      },
      {
        name: "a termination dated before the week (the employment leaves it)",
        apply: async (tenantId) => {
          const id = await fixtureEmploymentId(tenantId, 5);

          await maintenance(
            (tx) => tx`
              UPDATE awcms_hr_employments
              SET terminated_on = DATE '2026-11-01', updated_at = now()
              WHERE tenant_id = ${tenantId} AND id = ${id}
            `
          );
        }
      },
      {
        name: "a soft delete",
        apply: async (tenantId) => {
          const id = await fixtureEmploymentId(tenantId, 6);

          await maintenance(
            (tx) => tx`
              UPDATE awcms_hr_employments
              SET deleted_at = now(), updated_at = now()
              WHERE tenant_id = ${tenantId} AND id = ${id}
            `
          );
        }
      }
    ];

    for (const mutation of mutations) {
      test(mutation.name, async () => {
        const tenantId = nextTenant();
        const seeded = await seedWorkforceTenant({
          tenantId,
          code: `m${counter}`,
          employees: 60,
          offices: 2
        });

        await cached(tenantId);
        const before = await cached(tenantId);

        expect(before.cache).toBe("hit");

        await mutation.apply(tenantId, seeded.officeIds);

        const after = await cached(tenantId);
        const liveAfter = await live(tenantId);

        expect(after.cache).toBe("miss");
        expect(groupsOf(after)).toBe(groupsOf(liveAfter));
        // It really changed what a live computation says, so a stale row would
        // have been wrong.
        expect(groupsOf(after)).not.toBe(groupsOf(before));
        // And the corrected figures are cached again.
        const again = await cached(tenantId);

        expect(again.cache).toBe("hit");
        expect(groupsOf(again)).toBe(groupsOf(liveAfter));
      });
    }

    test("a stored row from another logic version is not served", async () => {
      const tenantId = nextTenant();
      await seedWorkforceTenant({
        tenantId,
        code: "logic",
        employees: 60,
        offices: 2
      });

      const first = await cached(tenantId);

      await getAdminSql()`
        UPDATE awcms_hr_workforce_group_aggregates
        SET source_fingerprint = regexp_replace(source_fingerprint, 'g[0-9]+[|]', 'g0|')
        WHERE tenant_id = ${tenantId}
      `;

      const after = await cached(tenantId);

      expect(after.cache).toBe("miss");
      expect(groupsOf(after)).toBe(groupsOf(first));
    });

    test("a stored row from another definition (contract version or threshold) is not served", async () => {
      const tenantId = nextTenant();
      await seedWorkforceTenant({
        tenantId,
        code: "def",
        employees: 60,
        offices: 2
      });

      await cached(tenantId);
      await getAdminSql()`
        UPDATE awcms_hr_workforce_group_aggregates
        SET source_fingerprint = regexp_replace(source_fingerprint, '^v[0-9]+', 'v0'),
            groups = '[]'::jsonb
        WHERE tenant_id = ${tenantId}
      `;

      const after = await cached(tenantId);

      expect(after.cache).toBe("miss");
      expect(groupsOf(after)).toBe(groupsOf(await live(tenantId)));
      expect(JSON.parse(groupsOf(after)).length).toBeGreaterThan(0);
    });
  });

  test("small-group suppression holds on a hit: no number, no office id", async () => {
    const tenantId = nextTenant();
    // Four employees in one office: below the five-contributor threshold.
    await seedWorkforceTenant({
      tenantId,
      code: "small",
      employees: 4,
      offices: 1
    });

    const miss = await cached(tenantId);
    const hit = await cached(tenantId);

    expect(hit.cache).toBe("hit");
    expect(groupsOf(hit)).toBe(groupsOf(miss));

    const groups = (hit as { groups: Record<string, unknown>[] }).groups;

    expect(groups).toHaveLength(1);
    expect(groups[0]!.suppressed).toBe(true);
    expect(groups[0]).not.toHaveProperty("facts");
    expect(groups[0]).not.toHaveProperty("contributorsBand");
    // The stored row itself keeps no office id for a suppressed group.
    expect(groups[0]!.group).toEqual({ officeId: null });

    const rows = (await getAdminSql()`
      SELECT groups FROM awcms_hr_workforce_group_aggregates
      WHERE tenant_id = ${tenantId}
    `) as { groups: { group: { officeId: string | null } }[] }[];

    expect(rows[0]!.groups.every((g) => g.group.officeId === null)).toBe(true);
  });

  test("a stored row of a shape the code cannot produce is not served", async () => {
    const tenantId = nextTenant();
    await seedWorkforceTenant({
      tenantId,
      code: "shape",
      employees: 60,
      offices: 2
    });

    const first = await cached(tenantId);

    await getAdminSql()`
      UPDATE awcms_hr_workforce_group_aggregates
      SET groups = '[{"group":{"officeId":"x"},"suppressed":true,"reason":"small_group"}]'::jsonb
      WHERE tenant_id = ${tenantId}
    `;

    const after = await cached(tenantId);

    expect(after.cache).toBe("miss");
    expect(groupsOf(after)).toBe(groupsOf(first));
  });

  test("tenants are isolated: the stored rows are per tenant under RLS and one tenant's aggregate is never returned for another", async () => {
    const a = nextTenant();
    const b = nextTenant();
    await seedWorkforceTenant({
      tenantId: a,
      code: "iso-a",
      employees: 50,
      offices: 1
    });
    await seedWorkforceTenant({
      tenantId: b,
      code: "iso-b",
      employees: 80,
      offices: 1,
      withShifts: 20
    });

    const resultA = await cached(a);
    const resultB = await cached(b);

    expect(groupsOf(resultA)).not.toBe(groupsOf(resultB));
    expect(groupsOf(await cached(a))).toBe(groupsOf(await live(a)));
    expect(groupsOf(await cached(b))).toBe(groupsOf(await live(b)));

    // The runtime role scoped to A sees A's row and no row of B.
    const seenByA = await withTenantOrThrow(
      getRuntimeSql(),
      a,
      (tx) =>
        tx`SELECT tenant_id FROM awcms_hr_workforce_group_aggregates` as Promise<
          { tenant_id: string }[]
        >
    );

    expect(seenByA.map((row) => row.tenant_id)).toEqual([a]);

    // A write naming another tenant is refused by the policy.
    let refused = false;

    try {
      await withTenantOrThrow(
        getRuntimeSql(),
        a,
        (tx) => tx`
          INSERT INTO awcms_hr_workforce_group_aggregates
            (tenant_id, week_start, source_fingerprint, groups)
          VALUES (${b}, DATE '2026-10-26', 'x', '[]'::jsonb)
        `
      );
    } catch {
      refused = true;
    }

    expect(refused).toBe(true);

    // The runtime role can never delete a stored aggregate.
    let deleteRefused = false;

    try {
      await withTenantOrThrow(
        getRuntimeSql(),
        a,
        (tx) => tx`DELETE FROM awcms_hr_workforce_group_aggregates`
      );
    } catch {
      deleteRefused = true;
    }

    expect(deleteRefused).toBe(true);
  });

  test("the too-large refusal is evaluated on every call, before the cache", async () => {
    const tenantId = nextTenant();
    await seedWorkforceTenant({
      tenantId,
      code: "big",
      employees: 30,
      offices: 1
    });

    await cached(tenantId);

    const refused = await withTenantOrThrow(getRuntimeSql(), tenantId, (tx) =>
      listGroupFiguresCached(tx, tenantId, WINDOW, FIXTURE_NOW_SETTLED, 10)
    );

    expect(refused.tooLarge).toBe(true);
  });
});
