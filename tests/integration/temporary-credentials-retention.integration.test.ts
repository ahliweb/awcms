/**
 * Retention of the four "Kredensial sementara" tables (Issue #1833, epic #1397,
 * owner decision of 6 December 2026: delete 30 days AFTER EXPIRY) against a real
 * PostgreSQL:
 *
 *   awcms_sessions, awcms_mfa_challenges, awcms_session_handoff_codes,
 *   awcms_oidc_auth_requests
 *
 * Every age is written with the DATABASE clock (`now() - make_interval(...)`),
 * never a JS `Date`: the sql/860 floors compare with the database's `now()`, so a
 * fixture aged on the application clock would be testing the skew between two
 * clocks instead of the rule. Boundaries are probed an hour either side of the
 * 30 days.
 *
 * The scheduled path is run AS `awcms_worker` (a real login, not `SET ROLE` from a
 * superuser), because the point of sql/860 is what that role cannot do:
 *   - it deletes only rows whose `expires_at` is more than 30 days past, whatever
 *     the engine (or an injected statement) asks, by a RESTRICTIVE policy;
 *   - it cannot write `expires_at` (no UPDATE), cannot INSERT, and cannot read any
 *     credential column (SELECT is column-only: id, tenant_id, expires_at).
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
import type { ArchivePort } from "../../src/modules/data-lifecycle/domain/archive-port";
import { runDataLifecycleArchivePurge } from "../../src/modules/data-lifecycle/application/archive-purge-job";
import {
  TEMPORARY_CREDENTIAL_RETENTION_FLOOR_POLICIES,
  TEMPORARY_CREDENTIAL_TABLES,
  pinPolicyExpression,
  probeTemporaryCredentialRetentionFloors
} from "../../scripts/security-readiness";

const TENANT_A = "a1833a00-0000-4000-8000-00000000000a";
const TENANT_B = "a1833a00-0000-4000-8000-00000000000b";

/** The descriptors are not archivable, so the engine must never ask to archive. */
const noArchive = {
  kind: "local_offline",
  write: async () => {
    throw new Error("temporary credentials must never be archived");
  }
} as unknown as ArchivePort;

const hours = (days: number): number => days * 24;

/** `$1` tenant, `$2` hours before now() the row expired (negative = future). */
const EXPIRES = "now() - make_interval(hours => $2::int)";
const INSERT_SQL: Record<string, string> = {
  awcms_sessions: `INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
    VALUES ($1, gen_random_uuid(), 'sha256:' || gen_random_uuid()::text, ${EXPIRES}) RETURNING id`,
  awcms_mfa_challenges: `INSERT INTO awcms_mfa_challenges (tenant_id, identity_id, challenge_token_hash, expires_at)
    VALUES ($1, gen_random_uuid(), 'sha256:' || gen_random_uuid()::text, ${EXPIRES}) RETURNING id`,
  awcms_session_handoff_codes: `INSERT INTO awcms_session_handoff_codes
      (tenant_id, client_id, code_hash, identity_id, assurance_level, redirect_uri,
       issued_by_session_id, created_at, expires_at)
    VALUES ($1, gen_random_uuid(),
      'ho-sha256:' || replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''),
      gen_random_uuid(), 'aal1', 'https://test.example/cb', gen_random_uuid(),
      ${EXPIRES} - interval '30 seconds', ${EXPIRES}) RETURNING id`,
  awcms_oidc_auth_requests: `INSERT INTO awcms_oidc_auth_requests
      (tenant_id, provider_id, state_hash, nonce, code_verifier, purpose, expires_at)
    VALUES ($1, gen_random_uuid(), 'sha256:' || gen_random_uuid()::text, 'n', 'v', 'login', ${EXPIRES}) RETURNING id`
};

/**
 * Seeded by the superuser with the foreign keys suspended
 * (`session_replication_role = replica`): the parents (identity, client,
 * provider) are not what is under test, and the superuser bypasses RLS so the
 * row lands where it is told. CHECK constraints still apply.
 */
async function seed(
  table: string,
  tenantId: string,
  hoursExpiredAgo: number
): Promise<string> {
  return getAdminSql().begin(async (tx) => {
    await tx.unsafe("SET LOCAL session_replication_role = replica");

    const rows = (await tx.unsafe(INSERT_SQL[table]!, [
      tenantId,
      hoursExpiredAgo
    ])) as { id: string }[];

    return rows[0]!.id;
  });
}

async function exists(table: string, id: string): Promise<boolean> {
  const rows = (await getAdminSql().unsafe(
    `SELECT 1 FROM ${table} WHERE id = $1`,
    [id]
  )) as unknown[];

  return rows.length > 0;
}

async function expectRefused(
  promise: Promise<unknown>,
  what: string,
  code = "42501"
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
      (${TENANT_A}, 'tenant-a-1833', 'Tenant A', 'active'),
      (${TENANT_B}, 'tenant-b-1833', 'Tenant B', 'active')
    ON CONFLICT (id) DO NOTHING
  `;
}

type Plan = {
  due: string[];
  kept: string[];
};

/** Two rows past the line, three on the right side of it, on one table. */
async function seedBoundary(table: string, tenantId: string): Promise<Plan> {
  return {
    due: [
      await seed(table, tenantId, hours(45)),
      await seed(table, tenantId, hours(30) + 1)
    ],
    kept: [
      await seed(table, tenantId, hours(30) - 1),
      await seed(table, tenantId, hours(1)),
      // Not expired yet: an active credential.
      await seed(table, tenantId, -1)
    ]
  };
}

/**
 * The engine walks every registered descriptor for the tenant; only OURS are in
 * scope here (the archivable ones of other modules fail on purpose against this
 * test's refusing archive port).
 */
function ownFailures(result: { descriptorFailures: string[] }): string[] {
  return result.descriptorFailures.filter((entry) =>
    entry.includes(":identity_access.")
  );
}

const suite = integrationEnabled ? describe : describe.skip;

suite("temporary credentials retention (integration, Issue #1833)", () => {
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

  const purgeAs = (tenants: string[], now?: Date) =>
    runDataLifecycleArchivePurge(
      getWorkerRoleSql(),
      { dryRun: false, correlationId: "temporary-credentials-retention" },
      {
        archivePort: noArchive,
        tenants: tenants.map((id) => ({ id })) as never,
        ...(now ? { now } : {})
      }
    );

  workerTest(
    "boundary, as awcms_worker: expired 30 days plus an hour is deleted, 30 days minus an hour, one day and not-yet-expired are kept, on all four tables",
    async () => {
      const plans = new Map<string, Plan>();

      for (const table of TEMPORARY_CREDENTIAL_TABLES) {
        plans.set(table, await seedBoundary(table, TENANT_A));
      }

      // A session revoked 45 days ago whose own expiry is still ahead is not
      // expired: the clock is `expires_at`, so it is kept (sql/860 header).
      const revokedEarly = (await getAdminSql().begin(async (tx) => {
        await tx.unsafe("SET LOCAL session_replication_role = replica");

        return (await tx`
          INSERT INTO awcms_sessions
            (tenant_id, identity_id, token_hash, expires_at, revoked_at)
          VALUES (${TENANT_A}, gen_random_uuid(),
                  ${`sha256:${crypto.randomUUID()}`},
                  now() + interval '1 hour', now() - interval '45 days')
          RETURNING id
        `) as { id: string }[];
      })) as { id: string }[];

      const result = await purgeAs([TENANT_A]);

      expect(ownFailures(result)).toEqual([]);
      expect(result.totalPurged).toBeGreaterThanOrEqual(8);

      for (const [table, plan] of plans) {
        for (const id of plan.due) {
          expect(await exists(table, id), `${table} ${id} is due`).toBe(false);
        }

        for (const id of plan.kept) {
          expect(await exists(table, id), `${table} ${id} is kept`).toBe(true);
        }
      }

      expect(await exists("awcms_sessions", revokedEarly[0]!.id)).toBe(true);
    }
  );

  workerTest(
    "a dry run deletes nothing, and the worker's counting snapshot is readable (no permission denied)",
    async () => {
      const plan = await seedBoundary("awcms_sessions", TENANT_A);

      const result = await runDataLifecycleArchivePurge(
        getWorkerRoleSql(),
        { dryRun: true, correlationId: "temporary-credentials-dry" },
        { archivePort: noArchive, tenants: [{ id: TENANT_A }] as never }
      );

      expect(ownFailures(result)).toEqual([]);

      for (const id of [...plan.due, ...plan.kept]) {
        expect(await exists("awcms_sessions", id)).toBe(true);
      }
    }
  );

  workerTest(
    "the pass of one tenant never touches another's rows",
    async () => {
      const bRows: [string, string][] = [];

      for (const table of TEMPORARY_CREDENTIAL_TABLES) {
        await seedBoundary(table, TENANT_A);
        bRows.push([table, await seed(table, TENANT_B, hours(45))]);
      }

      await purgeAs([TENANT_A]);

      for (const [table, id] of bRows) {
        expect(await exists(table, id), `${table} of tenant B`).toBe(true);
      }
    }
  );

  workerTest(
    "more than one batch: every expired row goes, in several passes, and the rows inside the window stay",
    async () => {
      // Above the descriptors' batchLimit (5000), so a single pass cannot reach
      // them all and the engine has to keep going.
      await getAdminSql().begin(async (tx) => {
        await tx.unsafe("SET LOCAL session_replication_role = replica");
        await tx`
          INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
          SELECT ${TENANT_A}, gen_random_uuid(),
                 'sha256:' || gen_random_uuid()::text,
                 now() - interval '31 days' - make_interval(secs => g)
          FROM generate_series(1, 5010) AS g
        `;
      });

      const kept = [
        await seed("awcms_sessions", TENANT_A, hours(30) - 1),
        await seed("awcms_sessions", TENANT_A, -1)
      ];

      await purgeAs([TENANT_A]);

      const left = (await getAdminSql()`
        SELECT count(*)::int AS n FROM awcms_sessions WHERE tenant_id = ${TENANT_A}
      `) as { n: number }[];

      expect(left[0]!.n).toBe(kept.length);

      for (const id of kept)
        expect(await exists("awcms_sessions", id)).toBe(true);
    }
  );

  workerTest(
    "an engine told that it is ten years from now still cannot remove a credential that expired less than 30 days ago (the database floor)",
    async () => {
      const plans = new Map<string, Plan>();

      for (const table of TEMPORARY_CREDENTIAL_TABLES) {
        plans.set(table, await seedBoundary(table, TENANT_A));
      }

      const farFuture = new Date(Date.now() + 10 * 365 * 24 * 60 * 60 * 1000);

      await purgeAs([TENANT_A], farFuture);

      for (const [table, plan] of plans) {
        for (const id of plan.kept) {
          expect(await exists(table, id), `${table} ${id} survives`).toBe(true);
        }

        for (const id of plan.due) {
          expect(await exists(table, id), `${table} ${id} is due`).toBe(false);
        }
      }
    }
  );

  describe("the floor holds WITHOUT the application (awcms_worker, real login)", () => {
    workerTest(
      "an unconditional DELETE removes only rows expired for more than 30 days, in the worker's own tenant, on every table",
      async () => {
        for (const table of TEMPORARY_CREDENTIAL_TABLES) {
          const plan = await seedBoundary(table, TENANT_A);
          const other = await seed(table, TENANT_B, hours(45));

          const deleted = (await withTenantOrThrow(
            getWorkerRoleSql(),
            TENANT_A,
            (tx) => tx.unsafe(`DELETE FROM ${table} RETURNING id`)
          )) as { id: string }[];

          expect(
            deleted.map((row) => row.id).sort(),
            `${table} deleted set`
          ).toEqual([...plan.due].sort());

          for (const id of [...plan.kept, other]) {
            expect(await exists(table, id), `${table} ${id}`).toBe(true);
          }
        }
      }
    );

    workerTest(
      "the worker cannot move expires_at (the column the floor rests on), insert a row, or update any column",
      async () => {
        for (const table of TEMPORARY_CREDENTIAL_TABLES) {
          const id = await seed(table, TENANT_A, hours(1));

          await expectRefused(
            withTenantOrThrow(getWorkerRoleSql(), TENANT_A, (tx) =>
              tx.unsafe(
                `UPDATE ${table} SET expires_at = now() - interval '999 days' WHERE id = $1`,
                [id]
              )
            ),
            `${table}: the worker back-dating expires_at`
          );
          await expectRefused(
            withTenantOrThrow(getWorkerRoleSql(), TENANT_A, (tx) =>
              tx.unsafe(
                `UPDATE ${table} SET tenant_id = tenant_id WHERE id = $1`,
                [id]
              )
            ),
            `${table}: any UPDATE as the worker`
          );
          await expectRefused(
            withTenantOrThrow(getWorkerRoleSql(), TENANT_A, (tx) =>
              tx.unsafe(
                `INSERT INTO ${table} (tenant_id, expires_at) VALUES ($1, now())`,
                [TENANT_A]
              )
            ),
            `${table}: any INSERT as the worker`
          );
        }
      }
    );

    workerTest(
      "the worker cannot read a credential column of any of the four tables",
      async () => {
        const credentialColumns: [string, string][] = [
          ["awcms_sessions", "token_hash"],
          ["awcms_mfa_challenges", "challenge_token_hash"],
          ["awcms_session_handoff_codes", "code_hash"],
          ["awcms_oidc_auth_requests", "state_hash"],
          ["awcms_oidc_auth_requests", "nonce"],
          ["awcms_oidc_auth_requests", "code_verifier"]
        ];

        for (const [table, column] of credentialColumns) {
          await seed(table, TENANT_A, hours(1));
          await expectRefused(
            withTenantOrThrow(getWorkerRoleSql(), TENANT_A, (tx) =>
              tx.unsafe(`SELECT ${column} FROM ${table}`)
            ),
            `${table}.${column} as the worker`
          );
        }
      }
    );

    workerTest(
      "a worker session without a tenant context deletes nothing (RLS still confines it)",
      async () => {
        await seedBoundary("awcms_sessions", TENANT_A);

        // No `app.current_tenant_id` in the session: the tenant-isolation
        // policy matches nothing (or raises), so nothing may be removed.
        try {
          const rows = (await getWorkerRoleSql().begin(
            async (tx) => tx`DELETE FROM awcms_sessions RETURNING id`
          )) as unknown[];

          expect(rows.length).toBe(0);
        } catch {
          // Refused outright is as good as matching nothing.
        } finally {
          resetDatabaseCircuitBreakerForTests();
        }

        const left = (await getAdminSql()`
          SELECT count(*)::int AS n FROM awcms_sessions WHERE tenant_id = ${TENANT_A}
        `) as { n: number }[];

        expect(left[0]!.n).toBe(5);
      }
    );
  });

  test("security:readiness pins the four floors exactly, and its behavioural probe passes", async () => {
    const admin = getAdminSql();

    expect(TEMPORARY_CREDENTIAL_RETENTION_FLOOR_POLICIES.length).toBe(4);

    for (const pin of TEMPORARY_CREDENTIAL_RETENTION_FLOOR_POLICIES) {
      expect(await pinPolicyExpression(admin, pin)).toBeNull();
    }

    const probe = await probeTemporaryCredentialRetentionFloors(admin);

    expect(probe.finding).toBeUndefined();
    expect(probe.ran).toBe(true);
  });

  test("mutations of the floor turn the pins red", async () => {
    const admin = getAdminSql();
    const findings = async (statements: string[]): Promise<string[]> => {
      try {
        await admin.begin(async (tx) => {
          for (const statement of statements) await tx.unsafe(statement);

          const found: string[] = [];

          for (const pin of TEMPORARY_CREDENTIAL_RETENTION_FLOOR_POLICIES) {
            const finding = await pinPolicyExpression(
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
    const recreate = (table: string, using: string, to = "awcms_worker") => [
      `DROP POLICY ${table}_worker_retention_floor ON ${table}`,
      `CREATE POLICY ${table}_worker_retention_floor ON ${table} AS RESTRICTIVE FOR DELETE TO ${to} USING (${using})`
    ];

    for (const table of TEMPORARY_CREDENTIAL_TABLES) {
      // The 30 days shortened to one.
      expect(
        (
          await findings(
            recreate(table, "expires_at < now() - interval '1 day'")
          )
        ).length,
        `${table}: window shortened`
      ).toBeGreaterThan(0);
      // `true OR` widening.
      expect(
        (
          await findings(
            recreate(table, "true OR expires_at < now() - interval '30 days'")
          )
        ).length,
        `${table}: true OR`
      ).toBeGreaterThan(0);
      // The comparison reversed.
      expect(
        (
          await findings(
            recreate(table, "expires_at > now() - interval '30 days'")
          )
        ).length,
        `${table}: reversed`
      ).toBeGreaterThan(0);
      // Policy gone.
      expect(
        (
          await findings([
            `DROP POLICY ${table}_worker_retention_floor ON ${table}`
          ])
        ).length,
        `${table}: dropped`
      ).toBeGreaterThan(0);
      // Turned into a PERMISSIVE policy (it would then widen, not narrow).
      expect(
        (
          await findings([
            `DROP POLICY ${table}_worker_retention_floor ON ${table}`,
            `CREATE POLICY ${table}_worker_retention_floor ON ${table} FOR DELETE TO awcms_worker USING (expires_at < now() - interval '30 days')`
          ])
        ).length,
        `${table}: permissive`
      ).toBeGreaterThan(0);
      // Re-targeted at another role.
      expect(
        (
          await findings(
            recreate(
              table,
              "expires_at < now() - interval '30 days'",
              "awcms_app"
            )
          )
        ).length,
        `${table}: wrong role`
      ).toBeGreaterThan(0);
    }
  });

  test("the behavioural probe turns red when a floor is widened, and when the worker gains UPDATE or loses the tenant predicate", async () => {
    if (!workerRoleActivated) return;

    const admin = getAdminSql();
    const probeWith = async (
      mutate: string[],
      restore: string[]
    ): Promise<string | undefined> => {
      try {
        for (const statement of mutate) await admin.unsafe(statement);

        return (await probeTemporaryCredentialRetentionFloors(admin)).finding;
      } finally {
        for (const statement of restore) await admin.unsafe(statement);
      }
    };

    // Floor widened to one day on sessions: the 30-days-minus-an-hour row goes.
    expect(
      await probeWith(
        [
          "ALTER POLICY awcms_sessions_worker_retention_floor ON awcms_sessions USING (expires_at < now() - interval '1 day')"
        ],
        [
          "ALTER POLICY awcms_sessions_worker_retention_floor ON awcms_sessions USING (expires_at < now() - interval '30 days')"
        ]
      )
    ).toContain("awcms_sessions");

    // The floor blocking everything (no positive control): due rows are left.
    expect(
      await probeWith(
        [
          "ALTER POLICY awcms_oidc_auth_requests_worker_retention_floor ON awcms_oidc_auth_requests USING (false)"
        ],
        [
          "ALTER POLICY awcms_oidc_auth_requests_worker_retention_floor ON awcms_oidc_auth_requests USING (expires_at < now() - interval '30 days')"
        ]
      )
    ).toContain("awcms_oidc_auth_requests");

    // The worker gaining UPDATE on a table: it could move expires_at.
    expect(
      await probeWith(
        ["GRANT UPDATE ON awcms_mfa_challenges TO awcms_worker"],
        ["REVOKE UPDATE ON awcms_mfa_challenges FROM awcms_worker"]
      )
    ).toContain("holds UPDATE on expires_at");

    // The tenant-isolation predicate dropped: another tenant's row goes too.
    expect(
      await probeWith(
        [
          "ALTER POLICY awcms_session_handoff_codes_tenant_isolation ON awcms_session_handoff_codes USING (true)"
        ],
        [
          "ALTER POLICY awcms_session_handoff_codes_tenant_isolation ON awcms_session_handoff_codes USING (tenant_id = current_setting('app.current_tenant_id')::uuid)"
        ]
      )
    ).toContain("awcms_session_handoff_codes");

    // And restored: green again.
    const clean = await probeTemporaryCredentialRetentionFloors(admin);

    expect(clean.finding).toBeUndefined();
  });
});
