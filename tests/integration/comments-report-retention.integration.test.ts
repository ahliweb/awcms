/**
 * Retention of `awcms_comments_reports` (Issue #1933, owner decisions of 9
 * December 2026, class "Telemetri": anonymise the reporter hash and empty the
 * free text 90 days after the report was RESOLVED, delete 13 months (395 days)
 * after it was resolved, never touch an `open` report) against a real
 * PostgreSQL.
 *
 * Every age is written with the DATABASE clock (`now() - make_interval(...)`),
 * never a JS `Date`: the sweep and the sql/985 floors compare with the
 * database's `now()`. Boundaries are probed an hour either side of the window.
 *
 * The resolution stamp is written by a trigger that ignores what a statement
 * supplies, so a fixture is aged by switching that trigger off for ONE statement
 * (the superuser/owner admin connection, never the roles under test).
 *
 * The scheduled path runs AS `awcms_worker` (a real login, not `SET ROLE`),
 * because the point of sql/985 is what that role cannot do.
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
import {
  anonymizeResolvedReports,
  purgeResolvedReports
} from "../../src/modules/comments/application/comment-retention";
import { moderateComment } from "../../src/modules/comments/application/comment-moderation";
import { reportComment } from "../../src/modules/comments/application/comment-service";
import { legalHoldGuardPortAdapter } from "../../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import {
  createLegalHold,
  fetchActiveLegalHoldsForPlanning,
  releaseLegalHold
} from "../../src/modules/data-lifecycle/application/legal-hold-service";
import {
  COMMENTS_REPORTS_RETENTION_FLOOR_POLICIES,
  COMMENTS_REPORTS_RETENTION_TRIGGERS,
  pinPolicyExpression,
  pinTriggerFunction,
  probeCommentsReportRetentionFloors
} from "../../scripts/security-readiness";

const TENANT_A = "a1933a00-0000-4000-8000-00000000000a";
const TENANT_B = "a1933a00-0000-4000-8000-00000000000b";
const ACTOR = "a1933a00-0000-4000-8000-0000000000cc";
const noHold: LegalHoldGuardPort = { isDescriptorHeld: async () => false };
const HOURS_PER_DAY = 24;
const days = (n: number): number => n * HOURS_PER_DAY;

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

const commentByTenant = new Map<string, string>();

async function seedTenants(): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES
      (${TENANT_A}, 'tenant-a-1933', 'Tenant A', 'active'),
      (${TENANT_B}, 'tenant-b-1933', 'Tenant B', 'active')
    ON CONFLICT (id) DO NOTHING
  `;
  commentByTenant.clear();

  for (const tenant of [TENANT_A, TENANT_B]) {
    const thread = (await admin`
      INSERT INTO awcms_comments_threads
        (tenant_id, resource_type, resource_id, locale, url, comment_count)
      VALUES (${tenant}, 'blog_post', 'post-1933', 'en', '/blog/x/post', 1)
      RETURNING id
    `) as { id: string }[];
    const comment = (await admin`
      INSERT INTO awcms_comments_comments (tenant_id, thread_id, body_text)
      VALUES (${tenant}, ${thread[0]!.id}, 'a comment')
      RETURNING id
    `) as { id: string }[];

    commentByTenant.set(tenant, comment[0]!.id);
  }
}

type SeedReport = {
  tenantId?: string;
  status: "open" | "reviewed" | "dismissed";
  /** Time since the report was resolved, in hours, on the DATABASE clock. */
  resolvedHoursAgo?: number;
  /**
   * Time since the report was CREATED, in hours (the anonymisation clock).
   * Defaults to `resolvedHoursAgo`, or 0 for a report that is not resolved.
   */
  createdHoursAgo?: number;
  detail?: string | null;
  reason?: "spam" | "abuse" | "offensive" | "other";
  hash?: string;
};

/** Seeded by the admin connection; the stamp is switched off for the aging UPDATE only. */
async function seedReport(input: SeedReport): Promise<string> {
  const tenantId = input.tenantId ?? TENANT_A;
  const admin = getAdminSql();
  const rows = (await admin`
    INSERT INTO awcms_comments_reports
      (tenant_id, comment_id, reporter_ip_hash, reason_code, detail, status,
       created_at)
    VALUES
      (${tenantId}, ${commentByTenant.get(tenantId)!},
       ${input.hash ?? `sha256:${crypto.randomUUID()}`},
       ${input.reason ?? "spam"},
       ${input.detail === undefined ? "free text the reporter typed" : input.detail},
       ${input.status},
       now() - make_interval(hours => ${input.createdHoursAgo ?? input.resolvedHoursAgo ?? 0}))
    RETURNING id
  `) as { id: string }[];
  const id = rows[0]!.id;

  if (input.status !== "open") {
    await admin.begin(async (tx) => {
      await tx`ALTER TABLE awcms_comments_reports DISABLE TRIGGER awcms_comments_reports_resolved_stamp`;
      await tx`
        UPDATE awcms_comments_reports
        SET resolved_at = now() - make_interval(hours => ${input.resolvedHoursAgo ?? 0})
        WHERE id = ${id}
      `;
      await tx`ALTER TABLE awcms_comments_reports ENABLE TRIGGER awcms_comments_reports_resolved_stamp`;
    });
  }

  return id;
}

type ReportRow = {
  id: string;
  tenant_id: string;
  comment_id: string;
  reporter_ip_hash: string;
  reporter_email_hash: string | null;
  reason_code: string;
  detail: string | null;
  status: string;
  created_at: string;
  resolved_at: string | null;
};

async function readReports(
  tenantId = TENANT_A
): Promise<Map<string, ReportRow>> {
  const rows = (await getAdminSql()`
    SELECT id, tenant_id, comment_id, reporter_ip_hash, reporter_email_hash,
           reason_code, detail, status, created_at::text AS created_at,
           resolved_at::text AS resolved_at
    FROM awcms_comments_reports WHERE tenant_id = ${tenantId}
  `) as ReportRow[];

  return new Map(rows.map((row) => [row.id, row]));
}

const isAnonymized = (row: ReportRow): boolean =>
  row.reporter_ip_hash.startsWith("anonymized:");

/** The sweep's two report passes, in the order the job runs them, as `sql`. */
async function sweepAs(
  sql: Bun.SQL,
  options: { tenantId?: string; guard?: LegalHoldGuardPort } = {}
): Promise<{ deleted: number; anonymized: number; held: boolean }> {
  const tenantId = options.tenantId ?? TENANT_A;
  const guard = options.guard ?? noHold;
  const deleted = await withTenantOrThrow(sql, tenantId, (tx) =>
    purgeResolvedReports(tx, tenantId, guard)
  );
  const anonymized = await withTenantOrThrow(sql, tenantId, (tx) =>
    anonymizeResolvedReports(tx, tenantId, guard)
  );

  return {
    deleted: deleted.count,
    anonymized: anonymized.count,
    held: deleted.skippedForLegalHold || anonymized.skippedForLegalHold
  };
}

const suite = integrationEnabled ? describe : describe.skip;

suite("comments report retention (integration, Issue #1933)", () => {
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

  describe("the resolution stamp", () => {
    test("moderation resolves an open report and the database stamps the clock", async () => {
      const open = await seedReport({ status: "open" });

      expect((await readReports()).get(open)!.resolved_at).toBeNull();

      const result = await withTenantOrThrow(asApp(), TENANT_A, (tx) =>
        moderateComment(
          tx,
          TENANT_A,
          commentByTenant.get(TENANT_A)!,
          "approve",
          { reasonCode: null, actorUserId: ACTOR, note: null },
          async () => undefined
        )
      );

      expect(result.ok).toBe(true);

      const after = (await readReports()).get(open)!;

      expect(after.status).toBe("reviewed");
      expect(after.resolved_at).not.toBeNull();

      const [fresh] = (await getAdminSql()`
        SELECT resolved_at > now() - interval '1 minute' AS fresh
        FROM awcms_comments_reports WHERE id = ${open}
      `) as { fresh: boolean }[];

      expect(fresh!.fresh).toBe(true);
    });

    test("no writer can back-date the clock; re-opening clears it; a status flip keeps it", async () => {
      const open = await seedReport({ status: "open" });

      // A statement that names resolved_at explicitly is ignored.
      await withTenantOrThrow(
        asApp(),
        TENANT_A,
        (tx) =>
          tx`UPDATE awcms_comments_reports
             SET status = 'reviewed', resolved_at = now() - interval '999 days'
             WHERE id = ${open}`
      );

      const resolved = (await readReports()).get(open)!;
      const [age] = (await getAdminSql()`
        SELECT now() - resolved_at < interval '1 minute' AS recent
        FROM awcms_comments_reports WHERE id = ${open}
      `) as { recent: boolean }[];

      expect(age!.recent).toBe(true);

      await withTenantOrThrow(
        asApp(),
        TENANT_A,
        (tx) =>
          tx`UPDATE awcms_comments_reports SET status = 'dismissed',
             resolved_at = now() + interval '5 days' WHERE id = ${open}`
      );
      expect((await readReports()).get(open)!.resolved_at).toBe(
        resolved.resolved_at
      );

      await withTenantOrThrow(
        asApp(),
        TENANT_A,
        (tx) =>
          tx`UPDATE awcms_comments_reports SET status = 'open',
             resolved_at = now() WHERE id = ${open}`
      );
      expect((await readReports()).get(open)!.resolved_at).toBeNull();
    });

    test("a report that is born resolved is stamped, and an open one never carries a stamp", async () => {
      const [row] = (await getAdminSql()`
        INSERT INTO awcms_comments_reports
          (tenant_id, comment_id, reporter_ip_hash, reason_code, status,
           resolved_at)
        VALUES (${TENANT_A}, ${commentByTenant.get(TENANT_A)!}, 'sha256:a',
                'spam', 'dismissed', now() - interval '900 days'),
               (${TENANT_A}, ${commentByTenant.get(TENANT_A)!}, 'sha256:b',
                'abuse', 'open', now())
        RETURNING status, resolved_at IS NOT NULL AS stamped,
                  now() - resolved_at < interval '1 minute' AS recent
      `) as { status: string; stamped: boolean; recent: boolean }[];

      expect(row!.stamped).toBe(true);
      expect(row!.recent).toBe(true);

      const reports = [...(await readReports()).values()];
      const open = reports.find((r) => r.status === "open")!;

      expect(open.resolved_at).toBeNull();
    });
  });

  workerTest(
    "an open report is anonymised after 90 days from creation but never deleted, however old (as awcms_worker)",
    async () => {
      const ancient = await seedReport({
        status: "open",
        createdHoursAgo: days(900)
      });
      const fresh = await seedReport({ status: "open" });
      const beforeFresh = (await readReports()).get(fresh)!;
      const result = await sweepAs(asWorker());

      expect(result).toEqual({ deleted: 0, anonymized: 1, held: false });

      const after = await readReports();
      const row = after.get(ancient)!;

      // Anonymised, but still there, still open, still unresolved.
      expect(isAnonymized(row)).toBe(true);
      expect(row.detail).toBeNull();
      expect(row.status).toBe("open");
      expect(row.resolved_at).toBeNull();
      expect(after.get(fresh)).toEqual(beforeFresh);
    }
  );

  workerTest(
    "anonymise boundary: created 90 days minus an hour is untouched, plus an hour is anonymised, resolved or open (as awcms_worker)",
    async () => {
      const young = await seedReport({
        status: "reviewed",
        resolvedHoursAgo: days(90) - 1
      });
      const idle = await seedReport({
        status: "dismissed",
        resolvedHoursAgo: days(90) + 1,
        reason: "abuse"
      });
      // The clock is CREATION, not resolution: a report created long ago and
      // resolved only yesterday is anonymised, and an open one is too.
      const resolvedRecently = await seedReport({
        status: "reviewed",
        createdHoursAgo: days(120),
        resolvedHoursAgo: 24
      });
      const openIdle = await seedReport({
        status: "open",
        createdHoursAgo: days(90) + 1
      });
      const openYoung = await seedReport({
        status: "open",
        createdHoursAgo: days(90) - 1
      });
      const resolvedLongAfterCreation = await seedReport({
        status: "reviewed",
        createdHoursAgo: days(10),
        resolvedHoursAgo: 1
      });
      const before = await readReports();
      const result = await sweepAs(asWorker());

      expect(result).toEqual({ deleted: 0, anonymized: 3, held: false });

      const after = await readReports();

      // The young rows are byte-identical, every column.
      for (const id of [young, openYoung, resolvedLongAfterCreation]) {
        expect(after.get(id)).toEqual(before.get(id)!);
      }
      expect(isAnonymized(after.get(resolvedRecently)!)).toBe(true);
      expect(isAnonymized(after.get(openIdle)!)).toBe(true);
      expect(after.get(openIdle)!.status).toBe("open");

      const anonymised = after.get(idle)!;

      expect(anonymised.reporter_ip_hash).toMatch(
        /^anonymized:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
      );
      expect(anonymised.detail).toBeNull();
      // What an anonymised report is KEPT for, and its age, are untouched.
      for (const column of [
        "tenant_id",
        "comment_id",
        "reason_code",
        "status",
        "created_at",
        "resolved_at",
        "reporter_email_hash"
      ] as const) {
        expect(anonymised[column], column).toBe(before.get(idle)![column]);
      }

      // A second run finds nothing more.
      expect(await sweepAs(asWorker())).toEqual({
        deleted: 0,
        anonymized: 0,
        held: false
      });
    }
  );

  workerTest(
    "delete boundary: 395 days minus an hour is kept (anonymised), plus an hour is deleted; the counts say a due row is deleted, not rewritten first",
    async () => {
      const twelveMonths = await seedReport({
        status: "reviewed",
        resolvedHoursAgo: days(365)
      });
      const justInside = await seedReport({
        status: "reviewed",
        resolvedHoursAgo: days(395) - 1
      });
      const justOutside = await seedReport({
        status: "dismissed",
        resolvedHoursAgo: days(395) + 1
      });
      const fourteenMonths = await seedReport({
        status: "reviewed",
        resolvedHoursAgo: days(426)
      });
      const result = await sweepAs(asWorker());

      expect(result).toEqual({ deleted: 2, anonymized: 2, held: false });

      const after = await readReports();

      expect(after.has(justOutside)).toBe(false);
      expect(after.has(fourteenMonths)).toBe(false);
      expect(isAnonymized(after.get(twelveMonths)!)).toBe(true);
      expect(isAnonymized(after.get(justInside)!)).toBe(true);
    }
  );

  workerTest("the sweep of one tenant never touches another", async () => {
    const mine = await seedReport({
      status: "reviewed",
      resolvedHoursAgo: days(500)
    });
    const theirs = await seedReport({
      tenantId: TENANT_B,
      status: "reviewed",
      resolvedHoursAgo: days(500)
    });
    const theirsMiddle = await seedReport({
      tenantId: TENANT_B,
      status: "reviewed",
      resolvedHoursAgo: days(120)
    });
    const before = await readReports(TENANT_B);

    await sweepAs(asWorker(), { tenantId: TENANT_A });

    expect((await readReports()).has(mine)).toBe(false);
    expect(await readReports(TENANT_B)).toEqual(before);
    expect((await readReports(TENANT_B)).has(theirs)).toBe(true);
    expect(isAnonymized((await readReports(TENANT_B)).get(theirsMiddle)!)).toBe(
      false
    );
  });

  workerTest(
    "dedup still works after anonymisation: a new report from the same address is accepted once, then deduplicated",
    async () => {
      const hash = `sha256:${"ab".repeat(32)}`;
      const old = await seedReport({
        status: "reviewed",
        resolvedHoursAgo: days(120),
        hash,
        reason: "spam"
      });

      // Before the sweep the old report blocks a duplicate from that address.
      const blocked = await withTenantOrThrow(asApp(), TENANT_A, (tx) =>
        reportComment(tx, TENANT_A, commentByTenant.get(TENANT_A)!, {
          reporterIpHash: hash,
          reporterEmailHash: null,
          reason: "spam",
          detail: "again"
        })
      );

      expect(blocked.ok).toBe(true);
      expect((await readReports()).size).toBe(1);

      await sweepAs(asWorker());
      expect(isAnonymized((await readReports()).get(old)!)).toBe(true);

      // After it, the same address can report again (the row no longer
      // represents it), exactly once.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await withTenantOrThrow(asApp(), TENANT_A, (tx) =>
          reportComment(tx, TENANT_A, commentByTenant.get(TENANT_A)!, {
            reporterIpHash: hash,
            reporterEmailHash: null,
            reason: "spam",
            detail: "again"
          })
        );
      }

      const reports = [...(await readReports()).values()];

      expect(reports).toHaveLength(2);
      expect(reports.filter((r) => r.status === "open")).toHaveLength(1);

      // Several anonymised rows of one comment and reason do not collide.
      await seedReport({
        status: "reviewed",
        resolvedHoursAgo: days(130),
        reason: "spam"
      });
      await seedReport({
        status: "reviewed",
        resolvedHoursAgo: days(140),
        reason: "spam"
      });
      expect((await sweepAs(asWorker())).anonymized).toBe(2);
    }
  );

  workerTest(
    "a legal hold on the reports descriptor or on the tenant stops both passes; release resumes them",
    async () => {
      const idle = await seedReport({
        status: "reviewed",
        resolvedHoursAgo: days(120)
      });
      const gone = await seedReport({
        status: "reviewed",
        resolvedHoursAgo: days(500)
      });

      for (const key of ["comments.reports", null]) {
        await withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
          createLegalHold(tx, TENANT_A, ACTOR, {
            descriptorKey: key,
            scopeDescription: "Preserve data for an ongoing legal matter.",
            reason: "Litigation hold opened 2026-12 - do not purge.",
            authorityReference: "Court order 2026-12-CV-001",
            endsAt: null
          })
        );

        const held = await sweepAs(asWorker(), {
          guard: legalHoldGuardPortAdapter
        });

        expect(held).toEqual({ deleted: 0, anonymized: 0, held: true });
        expect((await readReports()).has(gone)).toBe(true);
        expect(isAnonymized((await readReports()).get(idle)!)).toBe(false);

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
      }

      const released = await sweepAs(asWorker(), {
        guard: legalHoldGuardPortAdapter
      });

      expect(released).toEqual({ deleted: 1, anonymized: 1, held: false });
    }
  );

  test("the same sweep as the runtime role behaves identically (no database floor binds it, so this proves the application cutoffs)", async () => {
    const young = await seedReport({
      status: "reviewed",
      resolvedHoursAgo: days(89)
    });
    const idle = await seedReport({
      status: "reviewed",
      resolvedHoursAgo: days(91)
    });
    const gone = await seedReport({
      status: "dismissed",
      resolvedHoursAgo: days(396)
    });
    const open = await seedReport({ status: "open" });
    // No database floor binds this role, so only the application keeps a report
    // that is 12 months old (and 395 days minus an hour): this is what proves
    // the application's own 395-day cutoff.
    const twelveMonths = await seedReport({
      status: "reviewed",
      resolvedHoursAgo: days(365)
    });
    const justInside = await seedReport({
      status: "reviewed",
      resolvedHoursAgo: days(395) - 1
    });
    const result = await sweepAs(asApp());

    expect(result).toEqual({ deleted: 1, anonymized: 3, held: false });

    const after = await readReports();

    expect(after.has(gone)).toBe(false);
    expect(isAnonymized(after.get(idle)!)).toBe(true);
    expect(isAnonymized(after.get(young)!)).toBe(false);
    expect(after.get(open)!.detail).not.toBeNull();
    expect(isAnonymized(after.get(twelveMonths)!)).toBe(true);
    expect(isAnonymized(after.get(justInside)!)).toBe(true);
  });

  test("the database refuses a report whose resolution clock disagrees with its status (CHECK, 23514)", async () => {
    // The stamp trigger already makes the two agree for every writer, so the
    // only way to meet a disagreeing row is to switch the trigger off: the CHECK
    // is what then refuses it. Each attempt runs in its own transaction that
    // rolls back, so the trigger is never left disabled.
    const admin = getAdminSql();
    const open = await seedReport({ status: "open" });
    const reviewed = await seedReport({
      status: "reviewed",
      resolvedHoursAgo: days(5)
    });

    await expectRefused(
      admin.begin(async (tx) => {
        await tx`ALTER TABLE awcms_comments_reports DISABLE TRIGGER awcms_comments_reports_resolved_stamp`;
        await tx`UPDATE awcms_comments_reports SET resolved_at = now() - interval '900 days' WHERE id = ${open}`;
      }),
      "an open report carrying a resolution clock",
      "23514"
    );
    await expectRefused(
      admin.begin(async (tx) => {
        await tx`ALTER TABLE awcms_comments_reports DISABLE TRIGGER awcms_comments_reports_resolved_stamp`;
        await tx`UPDATE awcms_comments_reports SET resolved_at = NULL WHERE id = ${reviewed}`;
      }),
      "a resolved report without a resolution clock",
      "23514"
    );

    const after = await readReports();

    expect(after.get(open)!.resolved_at).toBeNull();
    expect(after.get(reviewed)!.resolved_at).not.toBeNull();
  });

  describe("the floor holds WITHOUT the application (awcms_worker, real login)", () => {
    workerTest(
      "the worker's UPDATE is refused unless it anonymises a whole report created 90 days ago (any status); the clocks and status are not its columns",
      async () => {
        const open = await seedReport({ status: "open" });
        const openOld = await seedReport({
          status: "open",
          createdHoursAgo: days(100)
        });
        const young = await seedReport({
          status: "reviewed",
          resolvedHoursAgo: days(10)
        });
        const idle = await seedReport({
          status: "reviewed",
          resolvedHoursAgo: days(100)
        });
        const run = (statement: (tx: Bun.SQL) => Promise<unknown>) =>
          withTenantOrThrow(asWorker(), TENANT_A, (tx) => statement(tx));
        const anonymize =
          (id: string, hash = "'anonymized:' || gen_random_uuid()::text") =>
          (tx: Bun.SQL) =>
            tx.unsafe(
              `UPDATE awcms_comments_reports SET detail = NULL, reporter_ip_hash = ${hash} WHERE id = '${id}'`
            );

        await expectRefused(
          run(anonymize(open)),
          "anonymising a report created today",
          "23514"
        );
        await expectRefused(
          run(anonymize(young)),
          "anonymising a 10-day report",
          "23514"
        );
        await expectRefused(
          run(
            (tx) =>
              tx`UPDATE awcms_comments_reports SET detail = NULL WHERE id = ${idle}`
          ),
          "emptying only the detail",
          "23514"
        );
        await expectRefused(
          run(
            (tx) =>
              tx`UPDATE awcms_comments_reports SET detail = 'smuggled',
                 reporter_ip_hash = 'anonymized:' || gen_random_uuid()::text
                 WHERE id = ${idle}`
          ),
          "anonymising but leaving text in detail",
          "23514"
        );
        for (const forged of [
          "anonymized:exfil-203.0.113.5",
          "anonymized:",
          "anonymized:00000000-0000-0000-0000-00000000000g",
          "anonymized:00000000-0000-0000-0000-000000000000-extra",
          "ANONYMIZED:00000000-0000-0000-0000-000000000000",
          "sha256:forged"
        ]) {
          await expectRefused(
            run(anonymize(idle, `'${forged}'`)),
            `a hash that is not exactly the sentinel shape (${forged})`,
            "23514"
          );
        }
        // Not its columns at all: permission denied (42501).
        for (const statement of [
          `UPDATE awcms_comments_reports SET resolved_at = now() - interval '999 days' WHERE id = '${young}'`,
          `UPDATE awcms_comments_reports SET created_at = now() - interval '999 days' WHERE id = '${young}'`,
          `UPDATE awcms_comments_reports SET status = 'open' WHERE id = '${idle}'`,
          `UPDATE awcms_comments_reports SET reason_code = 'other' WHERE id = '${idle}'`,
          `UPDATE awcms_comments_reports SET reporter_email_hash = 'x' WHERE id = '${idle}'`
        ]) {
          await expectRefused(
            run((tx) => tx.unsafe(statement)),
            statement,
            "42501"
          );
        }
        // It cannot read the free text or the reason either.
        await expectRefused(
          run((tx) => tx.unsafe(`SELECT detail FROM awcms_comments_reports`)),
          "reading detail",
          "42501"
        );

        // Nothing above changed a row.
        const after = await readReports();

        expect(isAnonymized(after.get(idle)!)).toBe(false);
        expect(after.get(idle)!.detail).not.toBeNull();
        expect(after.get(young)!.detail).not.toBeNull();
        expect(after.get(open)!.status).toBe("open");

        // The one permitted shape works.
        await run(anonymize(idle));
        expect(isAnonymized((await readReports()).get(idle)!)).toBe(true);
        // ... for an open report too, once it is old enough, and it stays open.
        await run(anonymize(openOld));
        expect(isAnonymized((await readReports()).get(openOld)!)).toBe(true);
        expect((await readReports()).get(openOld)!.status).toBe("open");
      }
    );

    workerTest(
      "the worker's DELETE removes only a report resolved for 395 days, whatever the statement says",
      async () => {
        const ancientOpen = await seedReport({ status: "open" });
        await getAdminSql()`
          UPDATE awcms_comments_reports SET created_at = now() - interval '900 days'
          WHERE id = ${ancientOpen}
        `;
        const young = await seedReport({
          status: "reviewed",
          resolvedHoursAgo: days(10)
        });
        const middle = await seedReport({
          status: "reviewed",
          resolvedHoursAgo: days(394)
        });
        const old = await seedReport({
          status: "dismissed",
          resolvedHoursAgo: days(396)
        });
        const otherTenantOld = await seedReport({
          tenantId: TENANT_B,
          status: "reviewed",
          resolvedHoursAgo: days(500)
        });

        const removed = (await withTenantOrThrow(
          asWorker(),
          TENANT_A,
          (tx) => tx`DELETE FROM awcms_comments_reports RETURNING id`
        )) as { id: string }[];

        expect(removed.map((row) => row.id)).toEqual([old]);

        const after = await readReports();

        expect(after.has(ancientOpen)).toBe(true);
        expect(after.has(young)).toBe(true);
        expect(after.has(middle)).toBe(true);
        expect((await readReports(TENANT_B)).has(otherTenantOld)).toBe(true);
      }
    );

    workerTest(
      "the runtime role is not bound by the worker's guard (moderation and the public report route still write)",
      async () => {
        const id = await seedReport({ status: "open" });

        await withTenantOrThrow(
          asApp(),
          TENANT_A,
          (tx) =>
            tx`UPDATE awcms_comments_reports SET detail = 'edited' WHERE id = ${id}`
        );
        expect((await readReports()).get(id)!.detail).toBe("edited");
      }
    );
  });

  test("security:readiness pins the policy and both triggers exactly, and its behavioural probe passes", async () => {
    const admin = getAdminSql();

    for (const pin of COMMENTS_REPORTS_RETENTION_FLOOR_POLICIES) {
      expect(await pinPolicyExpression(admin, pin)).toBeNull();
    }

    for (const pin of COMMENTS_REPORTS_RETENTION_TRIGGERS) {
      expect(await pinTriggerFunction(admin, pin)).toBeNull();
    }

    if (!workerRoleActivated) return;

    const probe = await probeCommentsReportRetentionFloors(admin);

    expect(probe.finding).toBeUndefined();
    expect(probe.ran).toBe(true);
  });

  test("mutations of the controls turn the pins red (status predicate, windows, stamp, guard)", async () => {
    const admin = getAdminSql();
    const findings = async (statements: string[]): Promise<string[]> => {
      try {
        await admin.begin(async (tx) => {
          for (const statement of statements) await tx.unsafe(statement);

          const found: string[] = [];

          for (const pin of COMMENTS_REPORTS_RETENTION_FLOOR_POLICIES) {
            const finding = await pinPolicyExpression(
              tx as unknown as Bun.SQL,
              pin
            );

            if (finding) found.push(finding);
          }

          for (const pin of COMMENTS_REPORTS_RETENTION_TRIGGERS) {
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
    const floor = (using: string): string[] => [
      `DROP POLICY awcms_comments_reports_worker_retention_floor ON awcms_comments_reports`,
      `CREATE POLICY awcms_comments_reports_worker_retention_floor ON awcms_comments_reports AS RESTRICTIVE FOR DELETE TO awcms_worker USING (${using})`
    ];

    // The unmutated state is clean (so a red below is the mutation's doing).
    expect(await findings([])).toEqual([]);
    // The status predicate dropped, or loosened back to "not open": an open
    // report would become deletable (or a status added later would).
    expect(
      (await findings(floor("resolved_at < now() - interval '395 days'")))
        .length
    ).toBeGreaterThan(0);
    expect(
      (
        await findings(
          floor(
            "status <> 'open' AND resolved_at < now() - interval '395 days'"
          )
        )
      ).length
    ).toBeGreaterThan(0);
    // A shorter window, and a `true OR` widening.
    expect(
      (
        await findings(
          floor(
            "status IN ('reviewed', 'dismissed') AND resolved_at < now() - interval '30 days'"
          )
        )
      ).length
    ).toBeGreaterThan(0);
    expect(
      (
        await findings(
          floor(
            "true OR (status IN ('reviewed', 'dismissed') AND resolved_at < now() - interval '395 days')"
          )
        )
      ).length
    ).toBeGreaterThan(0);
    // Policy gone; triggers disabled; bodies reworded.
    expect(
      (
        await findings([
          `DROP POLICY awcms_comments_reports_worker_retention_floor ON awcms_comments_reports`
        ])
      ).length
    ).toBeGreaterThan(0);
    for (const trigger of [
      "awcms_comments_reports_worker_guard",
      "awcms_comments_reports_resolved_stamp"
    ]) {
      expect(
        (
          await findings([
            `ALTER TABLE awcms_comments_reports DISABLE TRIGGER ${trigger}`
          ])
        ).length
      ).toBeGreaterThan(0);
    }
    expect(
      (
        await findings([
          `CREATE OR REPLACE FUNCTION awcms_comments_reports_resolved_stamp() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$ BEGIN RETURN NEW; END; $f$`
        ])
      ).length
    ).toBeGreaterThan(0);
    // The guard loosened from the exact uuid shape to a prefix.
    const [row] = (await admin.unsafe(
      `SELECT pg_get_functiondef('awcms_comments_reports_worker_guard'::regproc) AS def`
    )) as { def: string }[];
    const loosened = row!.def.replace(
      /NEW\.reporter_ip_hash !~ '[^']*'/,
      "NEW.reporter_ip_hash NOT LIKE 'anonymized:%'"
    );

    expect(loosened).not.toBe(row!.def);
    expect((await findings([loosened])).length).toBeGreaterThan(0);
    // The 90-day anchor moved back from creation to resolution (the previous
    // decision): the pin must turn red.
    const reanchored = row!.def.replace(
      /OLD\.created_at >= now\(\)/,
      "OLD.resolved_at >= now()"
    );

    expect(reanchored).not.toBe(row!.def);
    expect((await findings([reanchored])).length).toBeGreaterThan(0);
  });
});
