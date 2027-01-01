/**
 * Issue #2434: the age purge (`data-lifecycle:archive-purge`) deletes only rows
 * that may go. It used to look at the age alone, so a confirmed newsletter
 * subscriber, an active OMES server and an enrolled worker were deleted some
 * weeks after they were created.
 *
 * Everything runs as `awcms_worker`, the role of the scheduled job, and through
 * `runDataLifecycleArchivePurge`, the function the job calls. Ages are written
 * with the database clock. Gated on `DATABASE_URL` (harness section Gating).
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
  getWorkerRoleSql,
  integrationEnabled,
  reassertRuntimeRoleLogins,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import {
  AGE_PURGE_FLOOR_POLICIES,
  pinPolicyExpression
} from "../../scripts/security-readiness";
import {
  parseTableColumns,
  readMigrations
} from "../../scripts/subject-data-registry-check";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { listModules } from "../../src/modules";
import type { ArchivePort } from "../../src/modules/data-lifecycle/domain/archive-port";
import {
  runDataLifecycleArchivePurge,
  runGenericPurgePass
} from "../../src/modules/data-lifecycle/application/archive-purge-job";
import { decommissionServer } from "../../src/modules/omes-control/application/server-directory";
import { promoteNextApprovedOperation } from "../../src/modules/omes-control/application/worker-job-queue";

const TENANT = "a2434000-0000-4000-8000-00000000000a";

/** Keeps what was archived, so a test can compare it with what was purged. */
let archived: { key: string; id: string }[] = [];
const memoryArchive = {
  kind: "local_offline",
  write: async (input: {
    descriptorKey: string;
    rows: Record<string, unknown>[];
  }) => {
    for (const row of input.rows) {
      archived.push({ key: input.descriptorKey, id: String(row.id) });
    }

    return {
      artifactLocation: "memory",
      rowCount: input.rows.length,
      checksumHex: "0".repeat(64),
      restoreProcedureRef: "test"
    };
  },
  // The engine marks rows only when the artifact verifies (Issue #1397).
  verify: async () => true
} as unknown as ArchivePort;

const ago = (days: number): string => `now() - interval '${days} days'`;
const text = (value: string): string => `'${value}'`;

/**
 * Seeds one row from SQL expressions. `parents: false` suspends the foreign
 * keys for a row whose parent is not what is under test; CHECKs still apply.
 */
async function seed(
  table: string,
  values: Record<string, string>,
  parents = true
): Promise<string> {
  return getAdminSql().begin(async (tx) => {
    if (!parents) {
      await tx.unsafe("SET LOCAL session_replication_role = replica");
    }

    const columns = Object.keys(values);
    const rows = (await tx.unsafe(
      `INSERT INTO ${table} (tenant_id, ${columns.join(", ")})
       VALUES ('${TENANT}', ${columns.map((c) => values[c]).join(", ")})
       RETURNING id`
    )) as { id: string }[];

    return rows[0]!.id;
  });
}

/** Which of the named rows are still there. */
async function left(
  table: string,
  rows: Record<string, string>
): Promise<string[]> {
  const found = (await getAdminSql().unsafe(
    `SELECT id FROM ${table} WHERE tenant_id = '${TENANT}'`
  )) as { id: string }[];
  const ids = new Set(found.map((row) => row.id));

  return Object.keys(rows).filter((name) => ids.has(rows[name]!));
}

const run = (dryRun = false) =>
  runDataLifecycleArchivePurge(
    getWorkerRoleSql(),
    { dryRun, correlationId: "age-purge-live-rows" },
    { archivePort: memoryArchive, tenants: [{ id: TENANT }] as never }
  );

const generic = listModules()
  .flatMap((module) => module.dataLifecycle ?? [])
  .filter((descriptor) => descriptor.executionMode === "generic");

let sequence = 0;
const unique = (prefix: string): string => `${prefix}-${++sequence}`;

function subscriber(
  status: string,
  days: number,
  sentDays = days,
  leftDays = Math.min(days, 360)
) {
  const address = text(`${unique(status)}@example.com`);

  return seed("awcms_newsletter_subscribers", {
    email: address,
    email_normalized: address,
    status: text(status),
    unsubscribe_token_hash: text(unique("u")),
    confirmation_sent_at: ago(sentDays),
    confirmed_at: status === "pending" ? "NULL" : ago(days),
    consent_at: status === "pending" ? "NULL" : ago(days),
    unsubscribed_at: status === "unsubscribed" ? ago(leftDays) : "NULL",
    suppressed_at: status === "suppressed" ? ago(days) : "NULL",
    suppression_reason: status === "suppressed" ? text("test") : "NULL",
    created_at: ago(days),
    updated_at: ago(days)
  });
}

function server(serverId: string, status: string, updatedDays: number) {
  return seed("awcms_omes_servers", {
    server_id: text(serverId),
    hostname: text(`${serverId}.example.com`),
    status: text(status),
    created_at: ago(Math.max(400, updatedDays)),
    updated_at: ago(updatedDays)
  });
}

/** A `pending` row from before sql/158: its CHECK is NOT VALID, so it may exist. */
function enrollmentWithoutChallenge(createdDays: number): Promise<string> {
  return getAdminSql().begin(async (tx) => {
    const name = "awcms_omes_enrollments_pending_challenge_check";
    const [check] = (await tx`
      SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conname = ${name}
    `) as { definition: string }[];
    await tx.unsafe(
      `ALTER TABLE awcms_omes_enrollments DROP CONSTRAINT ${name}`
    );
    const [row] = (await tx.unsafe(
      `INSERT INTO awcms_omes_enrollments (tenant_id, server_id, worker_id, status, created_at)
       VALUES ('${TENANT}', 'srv-live', '${unique("worker")}', 'pending', ${ago(createdDays)})
       RETURNING id`
    )) as { id: string }[];
    await tx.unsafe(
      `ALTER TABLE awcms_omes_enrollments ADD CONSTRAINT ${name} ${check!.definition}`
    );

    return row!.id;
  });
}

function enrollment(
  status: string,
  updatedDays: number,
  challengeDays = 400,
  serverId = "srv-live"
) {
  return seed("awcms_omes_enrollments", {
    server_id: text(serverId),
    worker_id: text(unique("worker")),
    status: text(status),
    enrollment_challenge_hash: text(unique("hash")),
    challenge_expires_at: ago(challengeDays),
    created_at: ago(400),
    updated_at: ago(updatedDays)
  });
}

function request(status: string, updatedDays: number) {
  return seed("awcms_omes_operation_requests", {
    request_id: text(unique("req")),
    server_id: text("srv-live"),
    operation: text("status"),
    status: text(status),
    created_at: ago(400),
    updated_at: ago(updatedDays)
  });
}

function job(
  state: string,
  updatedDays: number,
  requestId: string | null = null,
  key = unique("idem")
) {
  return seed("awcms_omes_jobs", {
    job_id: text(unique("job")),
    operation_request_id: requestId ? text(requestId) : "NULL",
    server_id: text("srv-live"),
    operation: text("status"),
    state: text(state),
    idempotency_key: text(key),
    created_at: ago(Math.max(400, updatedDays)),
    updated_at: ago(updatedDays)
  });
}

function result(key: string, days: number) {
  return seed("awcms_omes_worker_results", {
    server_id: text("srv-live"),
    worker_id: text("worker"),
    correlation_id: text(unique("corr")),
    idempotency_key: text(key),
    operation: text("status"),
    reported_state: text("succeeded"),
    started_at: ago(days),
    completed_at: ago(days),
    created_at: ago(days)
  });
}

/** Without its triggers and parents: only the purge is under test. */
function taxSnapshot(createdDays: number, taxDays: number): Promise<string> {
  return seed(
    "awcms_tax_snapshots",
    {
      kind: text("sale"),
      document_type: text("order"),
      document_id: text(unique("doc")),
      rule_version_id: "gen_random_uuid()",
      profile_code: text("retail"),
      version_no: "1",
      tax_date: `((now() AT TIME ZONE INTERVAL '0')::date - ${taxDays})`,
      currency_code: text("USD"),
      pricing_mode: text("exclusive"),
      rounding_mode: text("half_up"),
      rounding_scale: "2",
      rounding_level: text("line"),
      rule_definition: "'{}'::jsonb",
      lines: "'[]'::jsonb",
      component_totals: "'[]'::jsonb",
      treatment_totals: "'[]'::jsonb",
      net_total: "10",
      tax_total: "1",
      gross_total: "11",
      input_hash: text("hash"),
      created_at: ago(createdDays)
    },
    false
  );
}

const suite = integrationEnabled ? describe : describe.skip;

suite("the age purge spares rows that still count (#2434)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });
  afterAll(async () => {
    await teardownIntegrationDatabase();
  });
  beforeEach(async () => {
    archived = [];
    await resetDatabase();
    await reassertRuntimeRoleLogins();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
      VALUES (${TENANT}, 'tenant-2434', 'Tenant 2434', 'active')
      ON CONFLICT (id) DO NOTHING
    `;
  });

  function workerTest(name: string, body: () => Promise<void>): void {
    test(name, async () => {
      // Not a skip: a green result without the role would prove nothing.
      if (!workerRoleActivated) {
        throw new Error("awcms_worker is not activated; apply sql/ first.");
      }

      await body();
    });
  }

  workerTest(
    "tax: a snapshot dated ahead stays, and does not stop the older ones (#1447)",
    async () => {
      const rows = {
        old: await taxSnapshot(5000, 5000),
        // The database keeps this one until its tax date is old enough.
        datedAhead: await taxSnapshot(4900, 100),
        // Younger than a row that has to stay: the archive waits for that row.
        behindIt: await taxSnapshot(4800, 4800),
        recent: await taxSnapshot(4000, 4000)
      };
      const { descriptorFailures } = await run();

      expect(descriptorFailures).toEqual([]);
      expect(await left("awcms_tax_snapshots", rows)).toEqual([
        "datedAhead",
        "behindIt",
        "recent"
      ]);
      expect(archived.filter((row) => row.key === "tax.snapshots")).toEqual([
        { key: "tax.snapshots", id: rows.old }
      ]);
    }
  );

  workerTest(
    "tax: around the end of the period, no selected row is refused (#1447)",
    async () => {
      const rows = {
        // The first day that goes, in a database whose time zone is UTC.
        gone: await taxSnapshot(5000, 4020),
        insideTheMargin: await taxSnapshot(4900, 4019)
      };
      const { descriptorFailures } = await run();

      expect(descriptorFailures).toEqual([]);
      expect(await left("awcms_tax_snapshots", rows)).toEqual([
        "insideTheMargin"
      ]);
    }
  );

  workerTest(
    "newsletter: only an unconfirmed request goes, 30 days after its last confirmation mail",
    async () => {
      const rows = {
        active: await subscriber("active", 400),
        unsubscribed: await subscriber("unsubscribed", 400),
        suppressed: await subscriber("suppressed", 400),
        pendingOld: await subscriber("pending", 31),
        pendingYoung: await subscriber("pending", 29),
        // Joined again after leaving: the row keeps its first `created_at`.
        askedAgain: await subscriber("pending", 400, 2)
      };
      await run();

      expect(await left("awcms_newsletter_subscribers", rows)).toEqual([
        "active",
        "unsubscribed",
        "suppressed",
        "pendingYoung",
        "askedAgain"
      ]);
    }
  );

  workerTest(
    "newsletter: an address that left goes one year after it left (#2449)",
    async () => {
      const rows = {
        leftLongAgo: await subscriber("unsubscribed", 500, 500, 366),
        leftAlmostAYearAgo: await subscriber("unsubscribed", 500, 500, 364),
        active: await subscriber("active", 500),
        suppressed: await subscriber("suppressed", 500)
      };
      const stays = ["leftAlmostAYearAgo", "active", "suppressed"];
      const hold = await seed("awcms_data_lifecycle_legal_holds", {
        descriptor_key: text("newsletter.subscribers"),
        scope_description: text("scope"),
        reason: text("reason long enough"),
        authority_reference: text("ref"),
        requested_by: "gen_random_uuid()"
      });
      await run();
      expect(await left("awcms_newsletter_subscribers", rows)).toHaveLength(4);

      await getAdminSql()`
        UPDATE awcms_data_lifecycle_legal_holds
        SET status = 'released', released_at = now(),
            released_by = gen_random_uuid(), release_reason = 'over'
        WHERE id = ${hold}
      `;
      await run(true);
      expect(await left("awcms_newsletter_subscribers", rows)).toHaveLength(4);
      // Counted alone: the delete policy would hide a job that selects too much.
      expect(
        await getAdminSql()`
          SELECT purgeable_count FROM awcms_data_lifecycle_runs
          WHERE tenant_id = ${TENANT}
            AND descriptor_key = 'newsletter.subscribers'
          ORDER BY created_at DESC LIMIT 1
        `
      ).toEqual([{ purgeable_count: 1 }]);
      await run();
      expect(await left("awcms_newsletter_subscribers", rows)).toEqual(stays);

      // The database holds the year too, whatever a job selects.
      const again = {
        ...rows,
        leftLongAgo: await subscriber("unsubscribed", 500, 500, 366)
      };
      await withTenantOrThrow(getWorkerRoleSql(), TENANT, (tx) =>
        tx.unsafe(
          `DELETE FROM awcms_newsletter_subscribers WHERE tenant_id = $1`,
          [TENANT]
        )
      );
      expect(await left("awcms_newsletter_subscribers", again)).toEqual(stays);
    }
  );

  workerTest(
    "OMES: servers, worker enrollments and the repository settings in use stay",
    async () => {
      const servers = {
        live: await server("srv-live", "online", 400),
        silent: await server("srv-silent", "offline", 400),
        retiredLately: await server("srv-late", "decommissioned", 10),
        retired: await server("srv-gone", "decommissioned", 366)
      };
      const enrollments = {
        enrolled: await enrollment("enrolled", 399),
        revokedLately: await enrollment("revoked", 5),
        revoked: await enrollment("revoked", 31),
        expired: await enrollment("expired", 31),
        pendingOpen: await enrollment("pending", 399, -1),
        pendingLapsed: await enrollment("pending", 399, 31),
        pendingNoEnd: await enrollmentWithoutChallenge(31),
        pendingNoEndYoung: await enrollmentWithoutChallenge(29),
        ofRetired: await enrollment("enrolled", 399, 400, "srv-late"),
        ofRetiredLong: await enrollment("enrolled", 399, 400, "srv-gone"),
        // An earlier purge may have deleted the server record by mistake.
        serverLost: await enrollment("enrolled", 399, 400, "srv-unknown")
      };
      const settings = {
        repository: await seed("awcms_omes_repository_progress_config", {
          owner: text("example"),
          name: text("example"),
          created_at: ago(4000)
        })
      };
      await run();

      // Its enrollment goes first, so the retired server goes one run later.
      expect(await left("awcms_omes_servers", servers)).toContain("retired");
      expect(await left("awcms_omes_enrollments", enrollments)).toEqual([
        "enrolled",
        "revokedLately",
        "pendingOpen",
        "pendingNoEndYoung",
        "ofRetired",
        "serverLost"
      ]);
      expect(
        await left("awcms_omes_repository_progress_config", settings)
      ).toEqual(["repository"]);

      await run();
      expect(await left("awcms_omes_servers", servers)).toEqual([
        "live",
        "silent",
        "retiredLately"
      ]);
    }
  );

  workerTest(
    "OMES: open work stays, and finished work counts its days from the end",
    async () => {
      const failed = await request("approved", 399);
      const recent = await request("approved", 399);
      const requests = {
        requested: await request("requested", 399),
        approvedUnsent: await request("approved", 399),
        approvedDone: failed,
        approvedDoneLately: recent,
        rejected: await request("rejected", 61),
        rejectedLately: await request("rejected", 5)
      };
      const jobs = {
        queued: await job("queued", 399),
        running: await job("running", 399),
        doneLately: await job("completed", 5),
        done: await job("completed", 61),
        ofRequestDone: await job("failed", 61, failed),
        ofRequestLately: await job("completed", 5, recent)
      };
      await run();

      expect(await left("awcms_omes_operation_requests", requests)).toEqual([
        "requested",
        "approvedUnsent",
        "approvedDoneLately",
        "rejectedLately"
      ]);
      // The job of a request goes one run after the request, never before it.
      expect(await left("awcms_omes_jobs", jobs)).toEqual([
        "queued",
        "running",
        "doneLately",
        "ofRequestDone",
        "ofRequestLately"
      ]);

      await run();
      expect(await left("awcms_omes_jobs", jobs)).not.toContain(
        "ofRequestDone"
      );
    }
  );

  workerTest(
    "OMES: purging a job never sends its approved operation a second time",
    async () => {
      const approved = await request("approved", 399);
      await job("completed", 61, approved);

      for (let day = 0; day < 3; day += 1) {
        await run();
        const again = await getAdminSql().begin((tx) =>
          promoteNextApprovedOperation(tx, TENANT, "srv-live")
        );
        expect(again).toBeNull();
      }
      const jobs = (await getAdminSql()`
        SELECT count(*)::int AS n FROM awcms_omes_jobs WHERE tenant_id = ${TENANT}
      `) as { n: number }[];
      expect(jobs[0]!.n).toBe(0);
    }
  );

  workerTest(
    "OMES: a result keeps its own 730 days, so its job waits for it",
    async () => {
      const jobs = {
        young: await job("completed", 100, null, "idem-young"),
        old: await job("completed", 731, null, "idem-old")
      };
      const results = {
        young: await result("idem-young", 100),
        old: await result("idem-old", 731)
      };
      await run();
      await run();

      expect(await left("awcms_omes_worker_results", results)).toEqual([
        "young"
      ]);
      expect(await left("awcms_omes_jobs", jobs)).toEqual(["young"]);
    }
  );

  workerTest(
    "OMES: the state of a server goes after it was decommissioned, and an open approval stays",
    async () => {
      const servers = {
        live: await server("srv-live", "online", 1),
        // Longer ago than the period of the deployments, not of the postures.
        retired: await server("srv-late", "decommissioned", 400),
        retiredLong: await server("srv-gone", "decommissioned", 731)
      };
      const deployment = (serverId: string) =>
        seed("awcms_omes_deployments", {
          deployment_id: text(unique("dep")),
          server_id: text(serverId),
          created_at: ago(400),
          updated_at: ago(181)
        });
      const posture = (serverId: string) =>
        seed("awcms_omes_ai_privacy_posture", {
          server_id: text(serverId),
          authority: text("awcms"),
          classification_mode: text("unknown"),
          destination_class: text("local"),
          status: text("PASS"),
          projected_at: ago(731),
          correlation_id: text(unique("corr")),
          received_at: ago(731)
        });
      const approval = (decision: string, decided: string) =>
        seed("awcms_omes_ai_egress_approvals", {
          correlation_id: text(unique("corr")),
          idempotency_key: text(unique("idem")),
          server_id: text("srv-live"),
          policy_version: text("1"),
          classification: text("CONFIDENTIAL"),
          destination: text("private_endpoint"),
          reason_code: text(
            "AI_EGRESS_APPROVAL_REQUIRED_CONFIDENTIAL_PRIVATE_ENDPOINT"
          ),
          requested_approve: "true",
          decision: text(decision),
          decided_at: decided,
          created_at: ago(1000)
        });
      const deployments = {
        live: await deployment("srv-live"),
        retired: await deployment("srv-late"),
        retiredLong: await deployment("srv-gone"),
        // An earlier purge may have deleted the server record by mistake.
        serverLost: await deployment("srv-unknown")
      };
      const postures = {
        live: await posture("srv-live"),
        retired: await posture("srv-late"),
        retiredLong: await posture("srv-gone"),
        serverLost: await posture("srv-unknown")
      };
      const approvals = {
        pending: await approval("pending", "NULL"),
        approvedLately: await approval("approved", ago(10)),
        approved: await approval("approved", ago(731)),
        denied: await approval("denied", ago(731))
      };
      await run();

      expect(await left("awcms_omes_deployments", deployments)).toEqual([
        "live",
        "serverLost"
      ]);
      expect(await left("awcms_omes_ai_privacy_posture", postures)).toEqual([
        "live",
        "retired",
        "serverLost"
      ]);
      expect(await left("awcms_omes_ai_egress_approvals", approvals)).toEqual([
        "pending",
        "approvedLately"
      ]);

      // The server record is what its rows are judged by, so it goes last.
      await run();
      expect(await left("awcms_omes_servers", servers)).toEqual([
        "live",
        "retired"
      ]);
    }
  );

  workerTest(
    "a link that still works stays: an invitation sent again and a reset token with a long life",
    async () => {
      const invitation = (created: number, expires: number) =>
        seed(
          "awcms_invitations",
          {
            login_identifier: text(`${unique("guest")}@example.com`),
            display_name: text("Guest"),
            token_hash: text(unique("hash")),
            invited_by_tenant_user_id: "gen_random_uuid()",
            issued_at: ago(expires + 7),
            expires_at: ago(expires),
            created_at: ago(created)
          },
          false
        );
      const token = (created: number, expires: number) =>
        seed(
          "awcms_password_reset_tokens",
          {
            identity_id: "gen_random_uuid()",
            token_hash: text(unique("hash")),
            issued_at: ago(created),
            expires_at: ago(expires),
            created_at: ago(created)
          },
          false
        );
      const invitations = {
        sentAgain: await invitation(95, -2),
        lapsed: await invitation(120, 91)
      };
      const tokens = {
        valid: await token(8, -1),
        lapsed: await token(9, 8)
      };
      await run();

      expect(await left("awcms_invitations", invitations)).toEqual([
        "sentAgain"
      ]);
      expect(await left("awcms_password_reset_tokens", tokens)).toEqual([
        "valid"
      ]);
    }
  );

  workerTest(
    "support grants: one that kept audit rows still name does not stop the others",
    async () => {
      const grant = () =>
        seed(
          "awcms_delegated_access_grants",
          {
            partner_tenant_id: "gen_random_uuid()",
            role_id: "gen_random_uuid()",
            approved_by_tenant_user_id: "gen_random_uuid()",
            purpose: text("support"),
            access_code_hash: text(unique("hash")),
            created_at: ago(500),
            expires_at: ago(480)
          },
          false
        );
      const grants = {
        named: await grant(),
        decided: await grant(),
        free: await grant()
      };
      await seed("awcms_audit_events", {
        module_key: text("identity_access"),
        action: text("read"),
        resource_type: text("test"),
        severity: text("info"),
        message: text("test"),
        delegated_grant_id: text(grants.named),
        actor_tenant_id: text(TENANT),
        created_at: ago(490)
      });
      await seed("awcms_abac_decision_logs", {
        module_key: text("identity_access"),
        activity_code: text("test"),
        action: text("read"),
        decision: text("allow"),
        reason: text("test"),
        delegated_grant_id: text(grants.decided),
        created_at: ago(300)
      });
      const outcome = await run();

      expect(outcome.descriptorFailures).toEqual([]);
      expect(await left("awcms_delegated_access_grants", grants)).toEqual([
        "named",
        "decided"
      ]);
    }
  );

  workerTest(
    "a support grant that still works can never be old enough to go",
    async () => {
      const live = seed(
        "awcms_delegated_access_grants",
        {
          partner_tenant_id: "gen_random_uuid()",
          role_id: "gen_random_uuid()",
          approved_by_tenant_user_id: "gen_random_uuid()",
          purpose: text("support"),
          access_code_hash: text(unique("hash")),
          created_at: ago(32),
          expires_at: ago(-1)
        },
        false
      );

      // tx-swallow-ok: the refusal is the assertion; `seed` owns the transaction.
      const error = (await live.then(
        () => null,
        (reason: unknown) => reason
      )) as { errno?: unknown } | null;
      expect(String(error?.errno)).toBe("23514");
    }
  );

  workerTest(
    "subject requests: an open one stays and holds nothing back, and only an archived row is purged",
    async () => {
      // The purge asks about the account a record is about, so it has to exist.
      const admin = getAdminSql();
      const [profile] = (await admin`
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        VALUES (${TENANT}, 'person', 'Subject') RETURNING id
      `) as { id: string }[];
      const [identity] = (await admin`
        INSERT INTO awcms_identities
          (tenant_id, profile_id, login_identifier, password_hash)
        VALUES (${TENANT}, ${profile!.id}, 'subject@example.test', 'hash')
        RETURNING id
      `) as { id: string }[];
      const [account] = (await admin`
        INSERT INTO awcms_tenant_users (tenant_id, identity_id)
        VALUES (${TENANT}, ${identity!.id}) RETURNING id
      `) as { id: string }[];
      const subjectRequest = (
        status: string,
        created: number,
        decided: number | null
      ) =>
        seed(
          "awcms_subject_requests",
          {
            subject_tenant_user_id: text(account!.id),
            requested_by: "gen_random_uuid()",
            request_type: text("erasure"),
            status: text(status),
            reason: text("test"),
            decided_by: decided === null ? "NULL" : "gen_random_uuid()",
            decided_at: decided === null ? "NULL" : ago(decided),
            requested_at: ago(created),
            created_at: ago(created)
          },
          false
        );
      const rows = {
        first: await subjectRequest("completed", 2800, 2790),
        open: await subjectRequest("pending_approval", 2700, null),
        later: await subjectRequest("completed", 2650, 2640),
        decidedLately: await subjectRequest("rejected", 2600, 5)
      };
      const ids = () =>
        archived
          .filter((row) => row.key === "data_lifecycle.subject_requests")
          .map((row) => row.id);
      await run();

      expect(ids()).toEqual([rows.first, rows.later]);
      expect(await left("awcms_subject_requests", rows)).toEqual([
        "open",
        "decidedLately"
      ]);

      // Decided long ago after all: though older than what is already purged,
      // it is archived first and then purged.
      await getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`
          UPDATE awcms_subject_requests
          SET status = 'rejected', decided_by = gen_random_uuid(),
              decided_at = now() - interval '2690 days'
          WHERE id = ${rows.open}
        `;
      });
      await run();

      expect(ids()).toEqual([rows.first, rows.later, rows.open]);
      expect(await left("awcms_subject_requests", rows)).toEqual([
        "decidedLately"
      ]);
    }
  );

  workerTest(
    "the dry run counts exactly what the purge deletes, for every table",
    async () => {
      await subscriber("active", 400);
      await subscriber("pending", 31);
      await subscriber("pending", 400, 2);
      await server("srv-live", "online", 400);
      await server("srv-gone", "decommissioned", 366);
      await enrollment("enrolled", 399);
      await enrollment("revoked", 31);
      await job("queued", 399);
      await job("completed", 61);
      await request("requested", 399);
      await request("rejected", 61);
      await seed("awcms_omes_repository_progress_config", {
        owner: text("example"),
        name: text("example"),
        created_at: ago(4000)
      });
      await run(true);

      const counts = async () => {
        const rows = (await getAdminSql()`
          SELECT DISTINCT ON (descriptor_key)
                 descriptor_key AS key, purgeable_count AS counted, purged_count AS purged
          FROM awcms_data_lifecycle_runs
          WHERE tenant_id = ${TENANT}
          ORDER BY descriptor_key, created_at DESC
        `) as { key: string; counted: number; purged: number }[];

        return new Map(
          rows
            .filter((row) => generic.some((d) => d.key === row.key))
            .map((row) => [row.key, row])
        );
      };
      const planned = await counts();
      await run();
      const done = await counts();

      expect(planned.size).toBe(generic.length);
      for (const [key, plan] of planned) {
        expect({ key, count: done.get(key)!.purged }).toEqual({
          key,
          count: plan.counted
        });
      }
      // The query of docs/awcms/data-lifecycle.md for operators.
      const audited = (await getAdminSql()`
        SELECT resource_type AS key, count(*)::int AS runs,
               sum((attributes->>'purgedCount')::int)::int AS deleted_rows
        FROM awcms_audit_events
        WHERE module_key = 'data_lifecycle' AND action = 'purge'
        GROUP BY resource_type
      `) as { key: string; runs: number; deleted_rows: number }[];
      expect(
        audited.find((row) => row.key === "newsletter.subscribers")
      ).toEqual({ key: "newsletter.subscribers", runs: 1, deleted_rows: 1 });

      expect(planned.get("newsletter.subscribers")!.counted).toBe(1);
      expect(planned.get("omes_control.servers")!.counted).toBe(1);
      expect(planned.get("omes_control.enrollments")!.counted).toBe(1);
      expect(planned.get("omes_control.jobs")!.counted).toBe(1);
      expect(planned.get("omes_control.operation_requests")!.counted).toBe(1);
    }
  );

  workerTest(
    "a row that comes back to life while the purge waits for it stays",
    async () => {
      const failed = await job("failed", 61);
      const descriptor = generic.find((d) => d.key === "omes_control.jobs")!;
      const gate = Promise.withResolvers<void>();
      const locked = Promise.withResolvers<void>();
      const retry = getAdminSql().begin(async (tx) => {
        await tx`UPDATE awcms_omes_jobs SET state = 'queued', updated_at = now() WHERE id = ${failed}`;
        locked.resolve();
        await gate.promise;
      });
      await locked.promise;
      const purge = runGenericPurgePass(
        getWorkerRoleSql(),
        descriptor,
        TENANT,
        new Date(Date.now() - 60 * 86_400_000),
        "race"
      );

      // Release the retry only once the purge is really waiting for its lock.
      for (let i = 0; i < 100; i += 1) {
        const waiting = (await getAdminSql()`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query LIKE '%awcms_omes_jobs%'
        `) as { n: number }[];
        if (waiting[0]!.n > 0) break;
        await Bun.sleep(20);
      }
      gate.resolve();
      await retry;

      expect((await purge).count).toBe(0);
      expect(await left("awcms_omes_jobs", { failed })).toEqual(["failed"]);
    }
  );

  test("a second decommission does not restart the period of the server", async () => {
    const id = await server("srv-late", "online", 400);
    const decommission = (after?: (tx: Bun.SQL) => Promise<void>) =>
      withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
        const { outcome } = await decommissionServer(
          tx,
          TENANT,
          id,
          new Date()
        );
        await after?.(tx);

        return outcome;
      });
    const clock = async () =>
      (
        (await getAdminSql()`
          SELECT updated_at < now() - interval '9 days' AS kept
          FROM awcms_omes_servers WHERE id = ${id}
        `) as { kept: boolean }[]
      )[0]!.kept;

    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const first = decommission(async (tx) => {
      await tx`
        UPDATE awcms_omes_servers SET updated_at = now() - interval '10 days'
        WHERE id = ${id}
      `;
      started.resolve();
      await gate.promise;
    });
    await started.promise;
    // Reads the server as online, then waits for the row lock of the first.
    const second = decommission();
    for (let i = 0; ; i++) {
      const waiting = (await getAdminSql()`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND query LIKE '%awcms_omes_servers%'
      `) as { n: number }[];
      if (waiting[0]!.n > 0) break;
      if (i > 500) throw new Error("The second request never waited.");
      await Bun.sleep(20);
    }
    gate.resolve();

    expect(await first).toBe("decommissioned");
    expect(await second).toBe("already_decommissioned");
    expect(await clock()).toBe(true);
    expect(await decommission()).toBe("already_decommissioned");
    expect(await clock()).toBe(true);
  });

  workerTest(
    "the database refuses the deletes of a job that still runs the old code",
    async () => {
      const subscribers = {
        active: await subscriber("active", 400),
        unsubscribed: await subscriber("unsubscribed", 400),
        suppressed: await subscriber("suppressed", 400),
        pending: await subscriber("pending", 31)
      };
      const servers = {
        live: await server("srv-live", "online", 400),
        retired: await server("srv-gone", "decommissioned", 366)
      };
      const enrollments = {
        enrolled: await enrollment("enrolled", 399),
        pendingOpen: await enrollment("pending", 399, -1),
        revoked: await enrollment("revoked", 31),
        pendingNoEnd: await enrollmentWithoutChallenge(31)
      };
      const grant = (created: number, expires: number) =>
        seed(
          "awcms_delegated_access_grants",
          {
            partner_tenant_id: "gen_random_uuid()",
            role_id: "gen_random_uuid()",
            approved_by_tenant_user_id: "gen_random_uuid()",
            purpose: text("support"),
            access_code_hash: text(unique("hash")),
            created_at: ago(created),
            expires_at: ago(expires)
          },
          false
        );
      const grants = {
        endedLately: await grant(100, 89),
        endedLongAgo: await grant(100, 91)
      };
      const answered = unique("idem");
      const jobs = {
        queued: await job("queued", 399),
        running: await job("running", 399),
        finishedLately: await job("completed", 13),
        ofRequest: await job("completed", 399, await request("completed", 399)),
        withResult: await job("completed", 399, null, answered),
        finished: await job("completed", 15),
        failed: await job("failed", 15),
        cancelled: await job("cancelled", 15)
      };
      await result(answered, 399);
      const byAge = (table: string) =>
        withTenantOrThrow(getWorkerRoleSql(), TENANT, (tx) =>
          tx.unsafe(
            `DELETE FROM ${table} WHERE (id) IN (SELECT id FROM ${table}
             WHERE tenant_id = $1 AND created_at < now() - interval '30 days')`,
            [TENANT]
          )
        );
      await byAge("awcms_newsletter_subscribers");
      await byAge("awcms_omes_servers");
      await byAge("awcms_omes_enrollments");
      await byAge("awcms_delegated_access_grants");
      await byAge("awcms_omes_jobs");

      expect(await left("awcms_omes_jobs", jobs)).toEqual([
        "queued",
        "running",
        "finishedLately",
        "ofRequest",
        "withResult"
      ]);

      expect(await left("awcms_delegated_access_grants", grants)).toEqual([
        "endedLately"
      ]);
      expect(await left("awcms_newsletter_subscribers", subscribers)).toEqual([
        "active",
        "unsubscribed",
        "suppressed"
      ]);
      expect(await left("awcms_omes_servers", servers)).toEqual(["live"]);
      expect(await left("awcms_omes_enrollments", enrollments)).toEqual([
        "enrolled",
        "pendingOpen"
      ]);
      // tx-swallow-ok: the refusal is the assertion; the helper owns the transaction.
      const refused = (await byAge(
        "awcms_omes_repository_progress_config"
      ).then(
        () => null,
        (reason: unknown) => reason
      )) as { errno?: unknown } | null;
      expect(String(refused?.errno)).toBe("42501");
    }
  );

  test("the six floors are the reviewed ones, and a loosened one is noticed", async () => {
    const admin = getAdminSql();
    expect(AGE_PURGE_FLOOR_POLICIES.length).toBe(6);

    for (const pin of AGE_PURGE_FLOOR_POLICIES) {
      expect(await pinPolicyExpression(admin, pin)).toBeNull();
      const rolledBack = new Error("roll back");
      // tx-swallow-ok: the throw is the rollback; `begin` owns the transaction.
      await admin
        .begin(async (tx) => {
          await tx.unsafe(
            `ALTER POLICY ${pin.policy} ON ${pin.table} USING (true)`
          );
          expect(await pinPolicyExpression(tx, pin)).not.toBeNull();
          throw rolledBack;
        })
        .catch((error: unknown) => {
          if (error !== rolledBack) throw error;
        });
    }
  });

  test("the columns the gate reads from sql/ are the real ones", async () => {
    const parsed = parseTableColumns(readMigrations());

    for (const { tableName } of generic) {
      const rows = (await getAdminSql()`
        SELECT attname AS name FROM pg_attribute
        WHERE attrelid = to_regclass(${tableName}) AND attnum > 0 AND NOT attisdropped
        ORDER BY attname
      `) as { name: string }[];
      expect({
        tableName,
        columns: [...(parsed.get(tableName) ?? [])].sort()
      }).toEqual({ tableName, columns: rows.map((row) => row.name).sort() });
    }
  });

  test("every condition reads a column the worker may read and a value the table knows", async () => {
    for (const { tableName, purgeableRows } of generic) {
      if (purgeableRows?.rows !== "only") continue;

      const own = purgeableRows.anyOf.flat().flatMap((condition) => {
        if ("column" in condition) return [{ table: tableName, condition }];
        if ("rowIn" in condition) {
          return condition.where.map((c) => ({
            table: condition.rowIn,
            condition: c
          }));
        }

        return [];
      });

      for (const { table, condition } of own) {
        const [row] = (await getAdminSql()`
          SELECT has_column_privilege('awcms_worker', ${table}, ${condition.column}, 'SELECT') AS readable,
                 (SELECT string_agg(pg_get_constraintdef(oid), ' ') FROM pg_constraint
                  WHERE conrelid = to_regclass(${table}) AND contype = 'c') AS checks,
                 (SELECT format_type(atttypid, NULL) FROM pg_attribute
                  WHERE attrelid = to_regclass(${table}) AND attname = ${condition.column}) AS type
        `) as { readable: boolean; checks: string; type: string }[];
        expect({ table, column: condition.column, ...row! }).toMatchObject({
          readable: true
        });
        if ("before" in condition) {
          // A date is compared as midnight in the time zone of the session, so
          // it may be off by less than a day. The default period of the tax
          // snapshots is two days longer than the database asks for.
          expect(row!.type).toBe(
            `${table}.${condition.column}` === "awcms_tax_snapshots.tax_date"
              ? "date"
              : "timestamp with time zone"
          );
        }
        if ("in" in condition) {
          for (const value of condition.in) {
            expect(row!.checks).toContain(`'${value}'::text`);
          }
        }
      }
    }
  });

  test("every table that points at a purged one is accounted for", async () => {
    const tables = generic.map((d) => d.tableName);
    const rows = (await getAdminSql()`
      SELECT DISTINCT conrelid::regclass::text AS child, confrelid::regclass::text AS parent,
             confdeltype::text AS on_delete
      FROM pg_constraint WHERE contype = 'f'
    `) as { child: string; parent: string; on_delete: string }[];

    expect(
      rows
        .filter((row) => tables.includes(row.parent))
        .map((row) => `${row.parent} <- ${row.child} (${row.on_delete})`)
        .sort()
    ).toEqual([
      // a: no action, so the parent waits (`noRowIn`); c: goes with its parent;
      // n: the reference is cleared.
      // awcms_offices and awcms_roles are kept forever (#1397): the purge selects
      // no row of them, so nothing waits on these references.
      "awcms_blog_ads <- awcms_blog_ad_placements (a)",
      "awcms_blog_menus <- awcms_blog_menu_items (a)",
      "awcms_blog_terms <- awcms_blog_post_terms (a)",
      "awcms_blog_terms <- awcms_blog_terms (a)",
      "awcms_delegated_access_grants <- awcms_abac_decision_logs (a)",
      "awcms_delegated_access_grants <- awcms_audit_events (a)",
      "awcms_inbox_conversations <- awcms_inbox_activity (c)",
      "awcms_inbox_conversations <- awcms_inbox_conversation_tags (c)",
      "awcms_inbox_conversations <- awcms_inbox_notes (c)",
      "awcms_invitations <- awcms_invitation_policies (c)",
      "awcms_offices <- awcms_hr_attendance_events (a)",
      "awcms_offices <- awcms_hr_employment_terms (a)",
      "awcms_offices <- awcms_hr_geofences (a)",
      "awcms_offices <- awcms_hr_shift_assignments (a)",
      "awcms_offices <- awcms_hr_shift_templates (a)",
      "awcms_offices <- awcms_inventory_locations (a)",
      "awcms_offices <- awcms_offices (a)",
      "awcms_omes_enrollments <- awcms_omes_worker_nonces (c)",
      // Longer period than its job, so the job waits for it (`noRowIn`).
      "awcms_omes_jobs <- awcms_omes_worker_results (c)",
      "awcms_omes_operation_requests <- awcms_omes_jobs (n)",
      "awcms_reporting_scheduled_exports <- awcms_reporting_export_runs (a)",
      "awcms_roles <- awcms_access_assignments (a)",
      "awcms_roles <- awcms_access_policies (a)",
      "awcms_roles <- awcms_business_scope_assignments (a)",
      "awcms_roles <- awcms_delegated_access_grants (a)",
      "awcms_roles <- awcms_invitation_policies (a)",
      "awcms_roles <- awcms_role_permissions (a)"
    ]);
  });
});
