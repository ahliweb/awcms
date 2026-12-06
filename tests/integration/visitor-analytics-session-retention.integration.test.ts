/**
 * Retention of `awcms_visitor_sessions` (Issue #1686, owner decision K19:
 * anonymise the hashes and the address after 90 days, delete after 13 months,
 * keep the rollups) against a real PostgreSQL.
 *
 * Every age is written with the DATABASE clock (`now() - make_interval(...)`),
 * never a JS `Date`: the purge's session steps and the sql/610 floors both
 * compare with the database's `now()`, so a fixture aged on the application
 * clock would be testing the skew between two clocks instead of the rule.
 * Boundaries are probed an hour either side of the window, not a day.
 *
 * The scheduled path is run AS `awcms_worker` (a real login, not `SET ROLE` from
 * a superuser), because the point of sql/610 is what that role cannot do:
 *   - the age every floor rests on (`last_seen_at`) is not a column it can write;
 *   - its UPDATE values are bounded by `awcms_visitor_sessions_worker_guard`;
 *   - its DELETE is bounded per row by a RESTRICTIVE policy.
 * The same function also runs as the runtime role (`awcms_app`), which is the
 * on-demand endpoint's path.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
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
  assertRejected,
  getAdminSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  reassertRuntimeRoleLogins,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import type { LegalHoldGuardPort } from "../../src/modules/_shared/ports/legal-hold-guard-port";
import { legalHoldGuardPortAdapter } from "../../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import {
  createLegalHold,
  fetchActiveLegalHoldsForPlanning,
  releaseLegalHold
} from "../../src/modules/data-lifecycle/application/legal-hold-service";
import {
  purgeVisitorAnalyticsData,
  type RetentionPurgeResult
} from "../../src/modules/visitor-analytics/application/retention-purge";
import { VISITOR_ANALYTICS_SETTINGS_DEFAULTS } from "../../src/modules/visitor-analytics/domain/visitor-analytics-settings";
import {
  VISITOR_SESSIONS_RETENTION_FLOOR_POLICIES,
  VISITOR_SESSIONS_RETENTION_TRIGGERS,
  pinPolicyExpression,
  pinTriggerFunction,
  probeVisitorSessionRetentionFloors
} from "../../scripts/security-readiness";

const TENANT_A = "a1686a00-0000-4000-8000-00000000000a";
const TENANT_B = "a1686a00-0000-4000-8000-00000000000b";
const ACTOR = "a1686a00-0000-4000-8000-0000000000cc";
const noHold: LegalHoldGuardPort = { isDescriptorHeld: async () => false };
const SETTINGS = VISITOR_ANALYTICS_SETTINGS_DEFAULTS;

async function expectRefused(
  promise: Promise<unknown>,
  what: string,
  code: string
): Promise<void> {
  let error: Error & { errno?: unknown };

  try {
    error = (await assertRejected(promise, what)) as typeof error;
  } finally {
    resetDatabaseCircuitBreakerForTests();
  }

  expect(String(error.errno), `${what}: ${error.message}`).toBe(code);
}

async function seedTenants(): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES
      (${TENANT_A}, 'tenant-a-1686', 'Tenant A', 'active'),
      (${TENANT_B}, 'tenant-b-1686', 'Tenant B', 'active')
    ON CONFLICT (id) DO NOTHING
  `;
}

type SeedSession = {
  tenantId?: string;
  /** Idle time, in hours, on the DATABASE clock. */
  idleHours: number;
  ipAddress?: string | null;
  loginSnapshot?: string | null;
  anonymized?: boolean;
  label?: string;
};

/** Seeded by the superuser: it bypasses RLS, so the row lands where it is told. */
async function seedSession(input: SeedSession): Promise<string> {
  const tenantId = input.tenantId ?? TENANT_A;
  const key = input.anonymized
    ? `anonymized:${crypto.randomUUID()}`
    : `sha256:${input.label ?? crypto.randomUUID()}`;
  const rows = (await getAdminSql()`
    INSERT INTO awcms_visitor_sessions
      (tenant_id, visitor_key_hash, area, ip_hash, ip_address,
       user_agent_hash, login_identifier_snapshot, city, region, country_code,
       timezone, browser_name, os_name, device_type, is_human,
       first_seen_at, last_seen_at)
    VALUES
      (${tenantId}, ${key}, 'public',
       ${input.anonymized ? null : "sha256:iphash"},
       ${input.ipAddress === undefined ? null : input.ipAddress},
       ${input.anonymized ? null : "sha256:uahash"},
       ${input.loginSnapshot === undefined ? null : input.loginSnapshot},
       ${input.anonymized ? null : "Palangka Raya"},
       ${input.anonymized ? null : "Kalimantan Tengah"},
       'ID', 'Asia/Jakarta', 'Firefox', 'Linux', 'desktop', true,
       now() - make_interval(hours => ${input.idleHours}),
       now() - make_interval(hours => ${input.idleHours}))
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

type SessionRow = {
  id: string;
  tenant_id: string;
  visitor_key_hash: string;
  ip_hash: string | null;
  ip_address: string | null;
  user_agent_hash: string | null;
  login_identifier_snapshot: string | null;
  identity_id: string | null;
  city: string | null;
  region: string | null;
  country_code: string | null;
  timezone: string | null;
  browser_name: string | null;
  os_name: string | null;
  device_type: string | null;
  first_seen_at: string;
  last_seen_at: string;
};

async function readSessions(
  tenantId = TENANT_A
): Promise<Map<string, SessionRow>> {
  const rows = (await getAdminSql()`
    SELECT id, tenant_id, visitor_key_hash, ip_hash, host(ip_address) AS ip_address,
           user_agent_hash, login_identifier_snapshot, identity_id, city, region,
           country_code, timezone, browser_name, os_name, device_type,
           first_seen_at::text AS first_seen_at, last_seen_at::text AS last_seen_at
    FROM awcms_visitor_sessions WHERE tenant_id = ${tenantId}
  `) as SessionRow[];

  return new Map(rows.map((row) => [row.id, row]));
}

function isAnonymized(row: SessionRow): boolean {
  return row.visitor_key_hash.startsWith("anonymized:");
}

/** One purge pass as `sql`, in `tenantId`. */
function purgeAs(
  sql: Bun.SQL,
  options: {
    tenantId?: string;
    guard?: LegalHoldGuardPort;
    batchLimit?: number;
    settings?: Partial<typeof SETTINGS>;
  } = {}
): Promise<RetentionPurgeResult> {
  const tenantId = options.tenantId ?? TENANT_A;

  return withTenantOrThrow(sql, tenantId, (tx) =>
    purgeVisitorAnalyticsData(
      tx,
      tenantId,
      { ...SETTINGS, ...options.settings },
      new Date(),
      options.guard ?? noHold,
      options.batchLimit === undefined ? {} : { batchLimit: options.batchLimit }
    )
  );
}

const HOURS_PER_DAY = 24;
const days = (n: number): number => n * HOURS_PER_DAY;

const suite = integrationEnabled ? describe : describe.skip;

suite("visitor_analytics session retention (integration, Issue #1686)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });
  afterAll(async () => {
    await teardownIntegrationDatabase();
  });
  beforeEach(async () => {
    await resetDatabase();
    await reassertRuntimeRoleLogins();
    await seedTenants();
  });

  const asWorker = (): Bun.SQL => getWorkerRoleSql();
  const asApp = (): Bun.SQL => getRuntimeSql();

  /** The scheduled path needs the real worker login; skip, loudly, where the cluster has none. */
  function workerTest(name: string, body: () => Promise<void>): void {
    test(name, async () => {
      if (!workerRoleActivated) {
        console.warn(`SKIPPED (awcms_worker is not activated): ${name}`);

        return;
      }

      await body();
    });
  }

  workerTest(
    "anonymise boundary: 90 days minus an hour is untouched, 90 days plus an hour is anonymised (as awcms_worker)",
    async () => {
      const young = await seedSession({
        idleHours: days(90) - 1,
        ipAddress: "203.0.113.7",
        loginSnapshot: "reader@example.test"
      });
      const idle = await seedSession({
        idleHours: days(90) + 1,
        ipAddress: "203.0.113.8",
        loginSnapshot: "reader2@example.test"
      });
      const before = await readSessions();

      const result = await purgeAs(asWorker(), {
        // The raw-detail clear is a separate, earlier window; keep it out of
        // this test so a still-present address proves the YOUNG row untouched.
        settings: { rawDetailRetentionDays: 400 }
      });

      expect(result.sessionsAnonymized).toBe(1);
      expect(result.sessionsDeleted).toBe(0);

      const after = await readSessions();

      // The young row is byte-identical, every column.
      expect(after.get(young)).toEqual(before.get(young)!);

      const anonymised = after.get(idle)!;
      expect(isAnonymized(anonymised)).toBe(true);
      expect(anonymised.visitor_key_hash).toMatch(/^anonymized:[0-9a-f-]{36}$/);
      for (const column of [
        "ip_hash",
        "ip_address",
        "user_agent_hash",
        "login_identifier_snapshot",
        "identity_id",
        "city",
        "region"
      ] as const) {
        expect(anonymised[column], column).toBeNull();
      }

      // What an anonymised row is KEPT for, and its age, are untouched.
      for (const column of [
        "country_code",
        "timezone",
        "browser_name",
        "os_name",
        "device_type",
        "first_seen_at",
        "last_seen_at",
        "tenant_id"
      ] as const) {
        expect(anonymised[column], column).toBe(before.get(idle)![column]);
      }
    }
  );

  workerTest(
    "delete boundary: 12 months is kept (anonymised), 14 months is deleted; 395 days minus an hour is kept and plus an hour is deleted",
    async () => {
      const twelveMonths = await seedSession({ idleHours: days(365) });
      const fourteenMonths = await seedSession({ idleHours: days(426) });
      const justInside = await seedSession({ idleHours: days(395) - 1 });
      const justOutside = await seedSession({ idleHours: days(395) + 1 });

      const result = await purgeAs(asWorker());

      expect(result.sessionsDeleted).toBe(2);

      const after = await readSessions();

      expect(after.has(fourteenMonths)).toBe(false);
      expect(after.has(justOutside)).toBe(false);
      expect(after.has(twelveMonths)).toBe(true);
      expect(after.has(justInside)).toBe(true);
      // Kept rows past 90 days are anonymised, not left holding hashes.
      expect(isAnonymized(after.get(twelveMonths)!)).toBe(true);
      expect(isAnonymized(after.get(justInside)!)).toBe(true);
    }
  );

  workerTest(
    "a row due for deletion is deleted, not anonymised first (the counts say so)",
    async () => {
      await seedSession({ idleHours: days(500) });
      await seedSession({ idleHours: days(100) });

      const result = await purgeAs(asWorker());

      expect(result.sessionsDeleted).toBe(1);
      expect(result.sessionsAnonymized).toBe(1);
    }
  );

  workerTest(
    "the rollups are never anonymised or deleted by the session steps, and nothing under 90 days is touched",
    async () => {
      const keptDays = [1, 100, 426, 700];

      for (const age of keptDays) {
        await getAdminSql()`
          INSERT INTO awcms_visitor_daily_rollups
            (tenant_id, date, area, human_unique_visitors, human_pageviews,
             top_paths)
          VALUES (${TENANT_A}, (now() - make_interval(days => ${age}))::date,
                  'public', ${age}, ${age * 3}, '[{"path":"/a","count":1}]'::jsonb)
        `;
      }

      const rollupsBefore = await getAdminSql()`
        SELECT date::text AS date, area, human_unique_visitors, human_pageviews,
               top_paths FROM awcms_visitor_daily_rollups
        WHERE tenant_id = ${TENANT_A} ORDER BY date
      `;
      const young = await seedSession({
        idleHours: days(60),
        ipAddress: "203.0.113.20"
      });
      await seedSession({ idleHours: days(500) });
      await seedSession({ idleHours: days(120) });

      const result = await purgeAs(asWorker(), {
        // Only the raw-detail window is shortened here: the 60-day row's
        // address goes at 30 days, its hashes must NOT go before 90.
        settings: { rawDetailRetentionDays: 30 }
      });

      expect(result.rollupsDeleted).toBe(0);

      const rollupsAfter = await getAdminSql()`
        SELECT date::text AS date, area, human_unique_visitors, human_pageviews,
               top_paths FROM awcms_visitor_daily_rollups
        WHERE tenant_id = ${TENANT_A} ORDER BY date
      `;

      expect(rollupsAfter).toEqual(rollupsBefore);

      const row = (await readSessions()).get(young)!;

      expect(isAnonymized(row)).toBe(false);
      expect(row.ip_hash).toBe("sha256:iphash");
      expect(row.user_agent_hash).toBe("sha256:uahash");
      // ...but the raw address (an earlier, separate window) is already gone.
      expect(row.ip_address).toBeNull();
    }
  );

  workerTest(
    "a session that still has an event is anonymised but not deleted",
    async () => {
      const sessionId = await seedSession({ idleHours: days(426) });

      await getAdminSql()`
        INSERT INTO awcms_visit_events
          (tenant_id, visitor_session_id, occurred_at, method, area,
           path_sanitized, human_status)
        VALUES (${TENANT_A}, ${sessionId}, now() - interval '1 day', 'GET',
                'public', '/recent', 'human')
      `;

      const result = await purgeAs(asWorker());

      expect(result.sessionsDeleted).toBe(0);
      expect(result.eventsDeleted).toBe(0);

      const row = (await readSessions()).get(sessionId)!;

      expect(row).toBeDefined();
      expect(isAnonymized(row)).toBe(true);
    }
  );

  workerTest(
    "above the batch limit every eligible row is reached, and rows already anonymised do not starve the rest",
    async () => {
      // Six rows already anonymised and OLDER than everything else: if the
      // selection did not filter them out in SQL, the first batches (oldest
      // first) would be spent on them and nothing would ever be anonymised.
      for (let i = 0; i < 6; i += 1) {
        await seedSession({ idleHours: days(300) + i, anonymized: true });
      }
      const eligible: string[] = [];
      for (let i = 0; i < 8; i += 1) {
        eligible.push(await seedSession({ idleHours: days(100) + i }));
      }
      const young = await seedSession({ idleHours: days(10) });

      const first = await purgeAs(asWorker(), { batchLimit: 3 });

      expect(first.sessionsAnonymized).toBe(3);
      expect(first.hasMore).toBe(true);

      let passes = 1;
      let total = first.sessionsAnonymized;
      let more = first.hasMore;

      while (more && passes < 20) {
        const pass = await purgeAs(asWorker(), { batchLimit: 3 });

        total += pass.sessionsAnonymized;
        more = pass.hasMore;
        passes += 1;
      }

      expect(total).toBe(8);
      expect(more).toBe(false);
      expect(passes).toBe(3);

      const after = await readSessions();

      for (const id of eligible)
        expect(isAnonymized(after.get(id)!)).toBe(true);
      expect(isAnonymized(after.get(young)!)).toBe(false);

      // Idempotent: a further pass finds nothing.
      const again = await purgeAs(asWorker(), { batchLimit: 3 });

      expect(again.sessionsAnonymized).toBe(0);
      expect(again.hasMore).toBe(false);
    }
  );

  workerTest("the purge of one tenant never touches another", async () => {
    const b = await seedSession({
      tenantId: TENANT_B,
      idleHours: days(500),
      ipAddress: "203.0.113.30"
    });
    const bIdle = await seedSession({
      tenantId: TENANT_B,
      idleHours: days(120)
    });
    await seedSession({ idleHours: days(500) });

    await purgeAs(asWorker(), { tenantId: TENANT_A });

    const afterB = await readSessions(TENANT_B);

    expect(afterB.has(b)).toBe(true);
    expect(isAnonymized(afterB.get(bIdle)!)).toBe(false);
    expect(afterB.get(b)!.ip_address).toBe("203.0.113.30");
  });

  workerTest(
    "a legal hold on the sessions descriptor, on the events descriptor or on the tenant stops the whole purge; release resumes it",
    async () => {
      const idle = await seedSession({
        idleHours: days(120),
        ipAddress: "203.0.113.40"
      });
      const gone = await seedSession({ idleHours: days(500) });

      for (const key of [
        "visitor_analytics.visitor_sessions",
        "visitor_analytics.visit_events",
        null
      ]) {
        await withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
          createLegalHold(tx, TENANT_A, ACTOR, {
            descriptorKey: key,
            scopeDescription: "Preserve data for an ongoing legal matter.",
            reason: "Litigation hold opened 2026-12 - do not purge.",
            authorityReference: "Court order 2026-12-CV-001",
            endsAt: null
          })
        );

        const held = await purgeAs(asWorker(), {
          guard: legalHoldGuardPortAdapter
        });

        expect(held).toEqual({
          eventsDeleted: 0,
          sessionsRawDetailCleared: 0,
          sessionsAnonymized: 0,
          sessionsDeleted: 0,
          rollupsDeleted: 0,
          hasMore: false
        });

        const preserved = await readSessions();

        expect(preserved.has(gone)).toBe(true);
        expect(preserved.get(idle)!.ip_address).toBe("203.0.113.40");
        expect(isAnonymized(preserved.get(idle)!)).toBe(false);

        await withTenantOrThrow(getRuntimeSql(), TENANT_A, async (tx) => {
          for (const hold of await fetchActiveLegalHoldsForPlanning(
            tx,
            TENANT_A
          )) {
            await releaseLegalHold(tx, TENANT_A, ACTOR, hold.id, {
              releaseReason: "Legal matter concluded 2026-12."
            });
          }
        });

        // Restore the unheld state for the next key: re-seed nothing, the rows
        // are still there, so the loop's next hold meets the same fixture.
      }

      const released = await purgeAs(asWorker(), {
        guard: legalHoldGuardPortAdapter
      });

      expect(released.sessionsDeleted).toBe(1);
      expect(released.sessionsAnonymized).toBe(1);
      expect((await readSessions()).has(gone)).toBe(false);
    }
  );

  test("the same purge as the runtime role (the on-demand endpoint's path) behaves identically", async () => {
    const young = await seedSession({
      idleHours: days(89),
      loginSnapshot: "someone@example.test"
    });
    const idle = await seedSession({ idleHours: days(91) });
    const gone = await seedSession({ idleHours: days(426) });
    // No database floor binds this role, so only the application keeps a row
    // that is 12 months old: this is what proves the 395-day cutoff itself.
    const twelveMonths = await seedSession({ idleHours: days(365) });

    const result = await purgeAs(asApp(), {
      settings: { rawDetailRetentionDays: 400 }
    });

    expect(result.sessionsAnonymized).toBe(2);
    expect(result.sessionsDeleted).toBe(1);

    const after = await readSessions();

    expect(after.has(gone)).toBe(false);
    expect(after.has(twelveMonths)).toBe(true);
    expect(isAnonymized(after.get(twelveMonths)!)).toBe(true);
    expect(isAnonymized(after.get(idle)!)).toBe(true);
    expect(isAnonymized(after.get(young)!)).toBe(false);
    expect(after.get(young)!.login_identifier_snapshot).toBe(
      "someone@example.test"
    );
  });

  describe("the floor holds WITHOUT the application (awcms_worker, real login)", () => {
    workerTest(
      "the worker cannot write last_seen_at, the age every floor rests on",
      async () => {
        const id = await seedSession({ idleHours: days(10) });

        await expectRefused(
          withTenantOrThrow(
            asWorker(),
            TENANT_A,
            (tx) =>
              tx`UPDATE awcms_visitor_sessions
                 SET last_seen_at = now() - interval '999 days' WHERE id = ${id}`
          ),
          "the worker back-dating last_seen_at",
          "42501"
        );
        await expectRefused(
          withTenantOrThrow(
            asWorker(),
            TENANT_A,
            (tx) =>
              tx`UPDATE awcms_visitor_sessions
                 SET first_seen_at = now() - interval '999 days' WHERE id = ${id}`
          ),
          "the worker back-dating first_seen_at",
          "42501"
        );
      }
    );

    workerTest(
      "the worker cannot delete a session idle for less than 395 days, whatever it asks",
      async () => {
        const young = await seedSession({ idleHours: days(100) });
        const justInside = await seedSession({ idleHours: days(395) - 1 });
        const old = await seedSession({ idleHours: days(395) + 1 });

        const deleted = (await withTenantOrThrow(
          asWorker(),
          TENANT_A,
          (tx) =>
            tx`DELETE FROM awcms_visitor_sessions
               WHERE id IN (${young}, ${justInside}, ${old}) RETURNING id`
        )) as { id: string }[];

        expect(deleted.map((row) => row.id)).toEqual([old]);
      }
    );

    workerTest(
      "the worker cannot anonymise a session under 90 days, anonymise it partly, or write values that are not NULL or the sentinel",
      async () => {
        const young = await seedSession({
          idleHours: days(10),
          ipAddress: "203.0.113.50"
        });
        const idle = await seedSession({
          idleHours: days(120),
          ipAddress: "203.0.113.51"
        });

        const run = (
          _row: string,
          statement: (tx: Bun.SQL) => Promise<unknown>
        ) => withTenantOrThrow(asWorker(), TENANT_A, (tx) => statement(tx));

        await expectRefused(
          run(
            young,
            (tx) =>
              tx`UPDATE awcms_visitor_sessions SET
                 ip_address = NULL, ip_hash = NULL, user_agent_hash = NULL,
                 login_identifier_snapshot = NULL, identity_id = NULL,
                 city = NULL, region = NULL,
                 visitor_key_hash = 'anonymized:' || gen_random_uuid()::text
               WHERE id = ${young}`
          ),
          "anonymising a 10-day session",
          "23514"
        );
        await expectRefused(
          run(
            idle,
            (tx) =>
              tx`UPDATE awcms_visitor_sessions SET ip_hash = NULL WHERE id = ${idle}`
          ),
          "rewriting only a hash",
          "23514"
        );
        await expectRefused(
          run(
            idle,
            (tx) =>
              tx`UPDATE awcms_visitor_sessions SET
                 ip_address = NULL, ip_hash = NULL, user_agent_hash = NULL,
                 login_identifier_snapshot = NULL, identity_id = NULL,
                 city = NULL, region = NULL, visitor_key_hash = 'sha256:forged'
               WHERE id = ${idle}`
          ),
          "a visitor_key_hash that is not the sentinel",
          "23514"
        );
        // LOW-1 (audit): a value that merely starts with the sentinel prefix
        // is a covert write channel (the raw address smuggled into the key
        // while every other column is erased). Only the exact shape the purge
        // writes (`anonymized:` + a lowercase uuid) passes.
        for (const forged of [
          "anonymized:exfil-203.0.113.5",
          "anonymized:",
          "anonymized:00000000-0000-0000-0000-00000000000g",
          "anonymized:00000000-0000-0000-0000-000000000000-extra",
          "ANONYMIZED:00000000-0000-0000-0000-000000000000"
        ]) {
          await expectRefused(
            run(
              idle,
              (tx) =>
                tx`UPDATE awcms_visitor_sessions SET
                   ip_address = NULL, ip_hash = NULL, user_agent_hash = NULL,
                   login_identifier_snapshot = NULL, identity_id = NULL,
                   city = NULL, region = NULL, visitor_key_hash = ${forged}
                 WHERE id = ${idle}`
            ),
            `a visitor_key_hash that only starts with the prefix (${forged})`,
            "23514"
          );
        }
        await expectRefused(
          run(
            idle,
            (tx) =>
              tx`UPDATE awcms_visitor_sessions SET ip_address = '198.51.100.1'
               WHERE id = ${idle}`
          ),
          "writing an address",
          "23514"
        );
        await expectRefused(
          run(
            idle,
            (tx) =>
              tx`UPDATE awcms_visitor_sessions SET
                 ip_address = NULL, ip_hash = NULL, user_agent_hash = NULL,
                 login_identifier_snapshot = NULL, identity_id = NULL,
                 city = 'kept', region = NULL,
                 visitor_key_hash = 'anonymized:' || gen_random_uuid()::text
               WHERE id = ${idle}`
          ),
          "anonymising but leaving a city",
          "23514"
        );

        // Nothing above changed a row.
        const after = await readSessions();

        expect(isAnonymized(after.get(idle)!)).toBe(false);
        expect(after.get(idle)!.ip_address).toBe("203.0.113.51");
        expect(after.get(young)!.ip_address).toBe("203.0.113.50");

        // Erasing raw detail, at any age, is allowed.
        await withTenantOrThrow(
          asWorker(),
          TENANT_A,
          (tx) =>
            tx`UPDATE awcms_visitor_sessions SET ip_address = NULL,
                 login_identifier_snapshot = NULL WHERE id = ${young}`
        );
        expect((await readSessions()).get(young)!.ip_address).toBeNull();
      }
    );

    workerTest(
      "the runtime role is not bound by the worker's guard (collector and subject erasure still write)",
      async () => {
        const id = await seedSession({ idleHours: days(5) });

        await withTenantOrThrow(
          asApp(),
          TENANT_A,
          (tx) =>
            tx`UPDATE awcms_visitor_sessions SET last_seen_at = now(),
                 ip_hash = 'sha256:fresh', city = 'Sampit' WHERE id = ${id}`
        );
        expect((await readSessions()).get(id)!.city).toBe("Sampit");
      }
    );
  });

  test("security:readiness pins the policy and the guard trigger exactly, and its behavioural probe passes", async () => {
    const admin = getAdminSql();

    for (const pin of VISITOR_SESSIONS_RETENTION_FLOOR_POLICIES) {
      expect(await pinPolicyExpression(admin, pin)).toBeNull();
    }

    for (const pin of VISITOR_SESSIONS_RETENTION_TRIGGERS) {
      expect(await pinTriggerFunction(admin, pin)).toBeNull();
    }

    if (!workerRoleActivated) return;

    const probe = await probeVisitorSessionRetentionFloors(admin);

    expect(probe.finding).toBeUndefined();
    expect(probe.ran).toBe(true);
  });

  test("a guard loosened from the exact uuid shape back to the prefix turns the pin red", async () => {
    const admin = getAdminSql();
    const [row] = (await admin.unsafe(
      `SELECT pg_get_functiondef('awcms_visitor_sessions_worker_guard'::regproc) AS def`
    )) as { def: string }[];
    const def = row!.def;
    const loosened = def.replace(
      /NEW\.visitor_key_hash !~ '[^']*'/,
      "NEW.visitor_key_hash NOT LIKE 'anonymized:%'"
    );

    expect(loosened).not.toBe(def);

    let found: string[] = [];

    try {
      await admin.begin(async (tx) => {
        await tx.unsafe(loosened);
        for (const pin of VISITOR_SESSIONS_RETENTION_TRIGGERS) {
          const finding = await pinTriggerFunction(
            tx as unknown as Bun.SQL,
            pin
          );

          if (finding) found.push(finding);
        }
        throw new Error("rollback");
      });
    } catch {
      // rollback-by-throw: the mutation is never committed.
    }

    expect(found.length).toBeGreaterThan(0);
  });

  test("mutations of the controls turn the pins red", async () => {
    const admin = getAdminSql();
    const findings = async (statements: string[]): Promise<string[]> => {
      try {
        await admin.begin(async (tx) => {
          for (const statement of statements) await tx.unsafe(statement);

          const found: string[] = [];

          for (const pin of VISITOR_SESSIONS_RETENTION_FLOOR_POLICIES) {
            const finding = await pinPolicyExpression(
              tx as unknown as Bun.SQL,
              pin
            );

            if (finding) found.push(finding);
          }

          for (const pin of VISITOR_SESSIONS_RETENTION_TRIGGERS) {
            const finding = await pinTriggerFunction(
              tx as unknown as Bun.SQL,
              pin
            );

            if (finding) found.push(finding);
          }

          throw Object.assign(new Error("rollback"), { found });
        });
      } catch (error) {
        return (error as { found?: string[] }).found ?? [String(error)];
      }

      return [];
    };

    // Widened floor.
    expect(
      (
        await findings([
          `DROP POLICY awcms_visitor_sessions_worker_retention_floor ON awcms_visitor_sessions`,
          `CREATE POLICY awcms_visitor_sessions_worker_retention_floor ON awcms_visitor_sessions AS RESTRICTIVE FOR DELETE TO awcms_worker USING (last_seen_at < now() - interval '30 days')`
        ])
      ).length
    ).toBeGreaterThan(0);
    // `true OR` widening.
    expect(
      (
        await findings([
          `DROP POLICY awcms_visitor_sessions_worker_retention_floor ON awcms_visitor_sessions`,
          `CREATE POLICY awcms_visitor_sessions_worker_retention_floor ON awcms_visitor_sessions AS RESTRICTIVE FOR DELETE TO awcms_worker USING (true OR last_seen_at < now() - interval '395 days')`
        ])
      ).length
    ).toBeGreaterThan(0);
    // Policy gone.
    expect(
      (
        await findings([
          `DROP POLICY awcms_visitor_sessions_worker_retention_floor ON awcms_visitor_sessions`
        ])
      ).length
    ).toBeGreaterThan(0);
    // Guard disabled.
    expect(
      (
        await findings([
          `ALTER TABLE awcms_visitor_sessions DISABLE TRIGGER awcms_visitor_sessions_worker_guard`
        ])
      ).length
    ).toBeGreaterThan(0);
    // Guard reworded (the 90-day floor loosened).
    expect(
      (
        await findings([
          `CREATE OR REPLACE FUNCTION awcms_visitor_sessions_worker_guard() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END; $f$`
        ])
      ).length
    ).toBeGreaterThan(0);
  });
});
