/**
 * Pure half of the `workflow:purge` job tests (Issue #1818, ADR-0185 slice S3).
 * No database: the two-key switch, the dedicated-role login guards, the source
 * rules that keep the job from deleting by any route but the reviewed function,
 * and the order of the statements the wrappers issue.
 *
 * The behaviour against a real PostgreSQL (only eligible rows removed, a held
 * instance survives, a hold committed while a batch is in flight is honoured,
 * other tenants untouched, rerun idempotent, dry run deletes nothing) is
 * `tests/integration/workflow-purge-job.integration.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  assertNoSharedLogins,
  getWorkflowPurgeDatabaseClient,
  SHARED_LOGIN_ENV_NAMES
} from "../src/lib/database/workflow-purge-client";
import { workflowPurgeLoginProblems } from "../scripts/validate-env";
import { stripComments } from "../scripts/lib/source-text";
import { TENANT_RETENTION_LOCK_NAMESPACE } from "../src/lib/database/tenant-retention-lock";
import {
  WORKFLOW_PURGE_BATCH_LIMIT,
  WORKFLOW_PURGE_SKIP_SQLSTATES,
  isSkippableWorkflowPurgeError,
  listWorkflowPurgeCandidates,
  purgeWorkflowInstance
} from "../src/modules/workflow-approval/application/workflow-retention-purge";
import {
  WORKFLOW_PURGE_RETENTION_DAYS,
  isWorkflowPurgeEnabled,
  resolveWorkflowPurgeMode
} from "../src/modules/workflow-approval/domain/workflow-purge-config";
import { workflowApprovalModule } from "../src/modules/workflow-approval/module";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const INSTANCE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OWN = "postgres://awcms_workflow_purge:secret@db:5432/awcms";

const read = (path: string): string => readFileSync(path, "utf8");

type Recorded = { text: string; values: unknown[] };

function recordingTx(rows: unknown[] = []): { tx: Bun.SQL; log: Recorded[] } {
  const log: Recorded[] = [];
  const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    log.push({ text: strings.join("?").replace(/\s+/g, " ").trim(), values });

    return Promise.resolve(rows);
  }) as unknown as Bun.SQL;

  return { tx, log };
}

describe("the two-key switch: dry run unless --commit AND WORKFLOW_PURGE_ENABLED=true", () => {
  const ON = { WORKFLOW_PURGE_ENABLED: "true" };

  test("with no flag it is a dry run, whatever the environment says", () => {
    expect(resolveWorkflowPurgeMode([], {})).toEqual({
      kind: "run",
      dryRun: true,
      onlyTenantId: undefined
    });
    expect(resolveWorkflowPurgeMode([], ON)).toMatchObject({ dryRun: true });
  });

  test("--commit with the environment gate deletes", () => {
    expect(resolveWorkflowPurgeMode(["--commit"], ON)).toEqual({
      kind: "run",
      dryRun: false,
      onlyTenantId: undefined
    });
  });

  test("--commit WITHOUT the gate is refused, not quietly counted", () => {
    for (const env of [
      {},
      { WORKFLOW_PURGE_ENABLED: "false" },
      { WORKFLOW_PURGE_ENABLED: "1" },
      { WORKFLOW_PURGE_ENABLED: "" }
    ]) {
      const mode = resolveWorkflowPurgeMode(["--commit"], env);

      expect(mode.kind).toBe("refused");
      expect(mode.kind === "refused" && mode.reason).toContain(
        "WORKFLOW_PURGE_ENABLED"
      );
    }
  });

  test("--dry-run always wins, even with --commit and the gate", () => {
    expect(
      resolveWorkflowPurgeMode(["--commit", "--dry-run"], ON)
    ).toMatchObject({ kind: "run", dryRun: true });
    expect(
      resolveWorkflowPurgeMode(["--commit", "--dry-run"], {})
    ).toMatchObject({ kind: "run", dryRun: true });
  });

  test("the gate is exactly 'true'", () => {
    expect(isWorkflowPurgeEnabled({ WORKFLOW_PURGE_ENABLED: "true" })).toBe(
      true
    );
    expect(isWorkflowPurgeEnabled({ WORKFLOW_PURGE_ENABLED: " TRUE " })).toBe(
      true
    );
    expect(isWorkflowPurgeEnabled({ WORKFLOW_PURGE_ENABLED: "yes" })).toBe(
      false
    );
    expect(isWorkflowPurgeEnabled({})).toBe(false);
  });

  test("--tenant restricts the run to one tenant and must be a uuid, once", () => {
    expect(
      resolveWorkflowPurgeMode(
        ["--commit", `--tenant=${TENANT.toUpperCase()}`],
        ON
      )
    ).toEqual({ kind: "run", dryRun: false, onlyTenantId: TENANT });

    for (const argv of [
      ["--tenant"],
      ["--tenant="],
      ["--tenant=not-a-uuid"],
      ["--tenant", TENANT],
      [`--tenant=${TENANT}`, `--tenant=${TENANT}`]
    ]) {
      expect(resolveWorkflowPurgeMode(argv, ON).kind).toBe("refused");
    }
  });
});

describe("the job holds no login but its own", () => {
  // Tests here set the shared logins; restore them so later DB-gated test
  // files in the same process do not see a fake DATABASE_URL and try to connect.
  const SAVED_ENV = {
    DATABASE_URL: process.env.DATABASE_URL,
    WORKER_DATABASE_URL: process.env.WORKER_DATABASE_URL,
    WORKFLOW_PURGE_DATABASE_URL: process.env.WORKFLOW_PURGE_DATABASE_URL
  };

  afterEach(() => {
    for (const [name, value] of Object.entries(SAVED_ENV)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  test("names exactly the app, worker and setup logins", () => {
    expect([...SHARED_LOGIN_ENV_NAMES].sort()).toEqual(
      ["DATABASE_URL", "SETUP_DATABASE_URL", "WORKER_DATABASE_URL"].sort()
    );
  });

  test("each shared login refuses when set, and is fine when blank or absent", () => {
    for (const name of SHARED_LOGIN_ENV_NAMES) {
      expect(() =>
        assertNoSharedLogins({ [name]: "postgres://someone:x@db/awcms" })
      ).toThrow(name);
      expect(() => assertNoSharedLogins({ [name]: "   " })).not.toThrow();
      expect(() => assertNoSharedLogins({})).not.toThrow();
    }
  });

  test("there is no fallback: a missing or blank URL refuses", () => {
    process.env.DATABASE_URL = "postgres://awcms_app:a@db/awcms";
    process.env.WORKER_DATABASE_URL = "postgres://awcms_worker:w@db/awcms";
    delete process.env.WORKFLOW_PURGE_DATABASE_URL;

    expect(() => getWorkflowPurgeDatabaseClient()).toThrow(
      /WORKFLOW_PURGE_DATABASE_URL is required/
    );

    process.env.WORKFLOW_PURGE_DATABASE_URL = "   ";

    expect(() => getWorkflowPurgeDatabaseClient()).toThrow(
      /WORKFLOW_PURGE_DATABASE_URL is required/
    );
  });

  test("config:validate refuses a URL sharing the app, worker or setup user, and one without a user", () => {
    for (const name of SHARED_LOGIN_ENV_NAMES) {
      expect(
        workflowPurgeLoginProblems({
          WORKFLOW_PURGE_DATABASE_URL: "postgres://shared_user:x@db/awcms",
          [name]: "postgres://shared_user:y@db/awcms"
        })
      ).toHaveLength(1);
    }

    expect(
      workflowPurgeLoginProblems({
        WORKFLOW_PURGE_DATABASE_URL: OWN,
        DATABASE_URL: "postgres://awcms_app:a@db/awcms",
        WORKER_DATABASE_URL: "postgres://awcms_worker:w@db/awcms",
        SETUP_DATABASE_URL: "postgres://awcms_setup:s@db/awcms"
      })
    ).toEqual([]);
    expect(
      workflowPurgeLoginProblems({
        WORKFLOW_PURGE_DATABASE_URL: "postgres://db/awcms"
      })
    ).toHaveLength(1);
  });
});

describe("the job can delete only through the reviewed function", () => {
  const app = stripComments(
    read(
      "src/modules/workflow-approval/application/workflow-retention-purge.ts"
    )
  );
  const script = stripComments(read("scripts/workflow-purge.ts"));

  test("no DELETE, UPDATE or INSERT statement of its own touches a workflow table", () => {
    for (const source of [app, script]) {
      expect(source).not.toMatch(/\bDELETE\s+FROM\b/i);
      expect(source).not.toMatch(/\bTRUNCATE\b/i);
      expect(source).not.toMatch(/\bUPDATE\s+awcms_/i);
      expect(source).not.toMatch(/\bINSERT\s+INTO\s+awcms_workflow/i);
      expect(source).not.toMatch(/\bFROM\s+awcms_workflow_(?!purge_)/i);
    }
  });

  test("the script never reaches a shared-role client", () => {
    expect(script).not.toMatch(
      /\b(getDatabaseClient|getWorkerDatabaseClient|getSetupDatabaseClient)\s*\(/
    );
    expect(script).toContain("assertNoSharedLogins()");
    expect(script).toContain("assertConnectedAsWorkflowPurgeRole(connection)");
  });

  test("every tenant is walked, whatever its status, and the script refuses to start before it connects", () => {
    expect(app).toContain("fetchRetentionTenants(");
    expect(app).not.toMatch(/fetchActiveTenants|status\s*=\s*'active'/);
    expect(script.indexOf("resolveWorkflowPurgeMode(")).toBeLessThan(
      script.indexOf("await openPurgeConnection()")
    );
  });

  test("the dry run path never calls the purge function", () => {
    const start = app.indexOf("export async function runWorkflowPurgeDryRun");
    const body = app.slice(start);

    expect(body).toContain("listWorkflowPurgeCandidates(");
    expect(body).not.toContain("purgeWorkflowInstance(");
    expect(body).not.toContain("awcms_workflow_purge_instance");
  });

  test("the delegation phase (sql/956) never deletes by its own statement, and its audit counters are the ones the policy admits", () => {
    const delegations = read(
      "src/modules/workflow-approval/application/workflow-delegation-purge.ts"
    );
    const migration = read(
      "sql/956_awcms_workflow_purge_delegations_and_hold_grace.sql"
    );

    expect(delegations).not.toMatch(/DELETE\s+FROM/i);
    expect(delegations).toContain("awcms_workflow_purge_delegation(");

    const dryStart = delegations.indexOf(
      "export async function runWorkflowDelegationDryRun"
    );

    expect(delegations.slice(dryStart)).not.toContain(
      "purgeWorkflowDelegation("
    );

    for (const key of [
      "delegationsPurged",
      "delegationsSkipped",
      "purge_delegations",
      "workflow_delegation_purge"
    ]) {
      expect(delegations).toContain(key);
      expect(migration).toContain(`'${key}'`);
    }
  });

  test("the audit row is written after the purges, in its own transaction, with counts only", () => {
    expect(app).toContain("recordAuditEvent(");
    expect(app.indexOf("purgeWorkflowInstance(tx")).toBeLessThan(
      app.indexOf("recordWorkflowPurgeBatchAudit(\n        sql")
    );
    // The attributes are the counters the RESTRICTIVE policy of sql/947 admits.
    const policy = read("sql/947_awcms_workflow_purge_job_slice.sql");

    for (const key of [
      "instancesPurged",
      "decisionsDeleted",
      "assignmentsDeleted",
      "joinArrivalsDeleted",
      "tasksDeleted",
      "instancesSkipped",
      "passes"
    ]) {
      expect(policy).toContain(`'${key}'`);
    }
  });
});

describe("the wrappers take the tenant's shared retention lock first, in the same transaction", () => {
  test("listWorkflowPurgeCandidates locks SHARED, then reads, with the cursor as text", async () => {
    const { tx, log } = recordingTx([
      { instance_id: INSTANCE, completed_at: "2024-05-01 10:00:00.123456+00" }
    ]);

    const page = await listWorkflowPurgeCandidates(tx, TENANT, 10, {
      completedAt: "2024-04-01 00:00:00.000001+00",
      instanceId: INSTANCE
    });

    expect(log).toHaveLength(2);
    expect(log[0]!.text).toContain("pg_advisory_xact_lock_shared(");
    expect(log[0]!.values).toEqual([TENANT_RETENTION_LOCK_NAMESPACE, TENANT]);
    expect(log[1]!.text).toContain("awcms_workflow_purge_candidates(");
    // Microseconds survive: the cursor travels as text, never as a JS Date.
    expect(log[1]!.values).toContain("2024-04-01 00:00:00.000001+00");
    expect(page).toEqual([
      { instanceId: INSTANCE, completedAt: "2024-05-01 10:00:00.123456+00" }
    ]);
  });

  test("the first page sends no cursor", async () => {
    const { tx, log } = recordingTx([]);

    await listWorkflowPurgeCandidates(tx, TENANT, 10, null);

    expect(log[1]!.values).toEqual([TENANT, 10, null, null]);
  });

  test("purgeWorkflowInstance locks SHARED, then calls the function, as two statements", async () => {
    const { tx, log } = recordingTx([
      {
        purged: true,
        decisions_deleted: 4,
        assignments_deleted: 2,
        join_arrivals_deleted: 1,
        tasks_deleted: 2
      }
    ]);

    const result = await purgeWorkflowInstance(tx, TENANT, INSTANCE);

    expect(log).toHaveLength(2);
    expect(log[0]!.text).toContain("pg_advisory_xact_lock_shared(");
    expect(log[0]!.text).not.toContain("awcms_workflow_purge");
    expect(log[1]!.text).toContain("awcms_workflow_purge_instance(");
    expect(log[1]!.values).toEqual([TENANT, INSTANCE]);
    expect(result).toEqual({
      purged: true,
      decisionsDeleted: 4,
      assignmentsDeleted: 2,
      joinArrivalsDeleted: 1,
      tasksDeleted: 2
    });
  });

  test("an answer with no row is 'not purged', never a purge", async () => {
    const { tx } = recordingTx([]);

    expect((await purgeWorkflowInstance(tx, TENANT, INSTANCE)).purged).toBe(
      false
    );
  });
});

describe("what is a skip and what is a failure", () => {
  test("the skip list is exactly the retryable SQLSTATEs of the S2 notes", () => {
    expect([...WORKFLOW_PURGE_SKIP_SQLSTATES].sort()).toEqual(
      ["23503", "40001", "40P01", "55000", "55P03", "57014"].sort()
    );
  });

  test("a Postgres error with a skip SQLSTATE is skipped; any other error is a failure", () => {
    for (const errno of WORKFLOW_PURGE_SKIP_SQLSTATES) {
      expect(
        isSkippableWorkflowPurgeError(Object.assign(new Error("x"), { errno }))
      ).toBe(true);
    }

    for (const errno of ["42501", "23505", "XX000", "22023"]) {
      expect(
        isSkippableWorkflowPurgeError(Object.assign(new Error("x"), { errno }))
      ).toBe(false);
    }

    expect(isSkippableWorkflowPurgeError(new Error("plain"))).toBe(false);
    expect(isSkippableWorkflowPurgeError(null)).toBe(false);
  });

  test("the page size is below the SQL clamp", () => {
    expect(WORKFLOW_PURGE_BATCH_LIMIT).toBeGreaterThan(0);
    expect(WORKFLOW_PURGE_BATCH_LIMIT).toBeLessThanOrEqual(1000);
  });
});

describe("the job descriptor and the schedule", () => {
  const job = workflowApprovalModule.jobs?.find(
    (entry) => entry.command === "bun run workflow:purge"
  );

  test("it is declared, scheduled daily, and waits for a first-run review", () => {
    expect(job).toBeDefined();
    expect(job!.schedule).toMatchObject({
      mode: "cron",
      backlog: "review-before-first-run"
    });
  });

  test("the generated crontab carries the line COMMENTED OUT, so installing it deletes nothing", () => {
    const crontab = read("ops/awcms-jobs.crontab");
    const lines = crontab
      .split("\n")
      .filter((line) => line.includes("workflow:purge"));
    const jobLines = lines.filter((line) => line.includes("$AWCMS_RUN_JOB"));

    expect(jobLines).toHaveLength(1);
    expect(jobLines[0]!.startsWith("# ")).toBe(true);
    // The generator renders the line WITHOUT --commit: enabling it is an edit.
    expect(jobLines[0]).not.toContain("--commit");
  });

  test("the package script runs the entrypoint", () => {
    const scripts = JSON.parse(read("package.json")).scripts as Record<
      string,
      string
    >;

    expect(scripts["workflow:purge"]).toBe("bun scripts/workflow-purge.ts");
  });
});

describe("the retention period (sql/1480, owner decision of 1 January 2027)", () => {
  test("the SQL literal is the named constant, everywhere the period is stated", () => {
    const sql = read(
      "sql/1480_awcms_workflow_history_retention_1825_days.sql"
    ).replace(/^--.*$/gm, "");

    expect(WORKFLOW_PURGE_RETENTION_DAYS).toBe(1825);
    // Instance and delegation eligibility, their candidate scans (two branches
    // for instances) and the four cut-offs of the dry-run breakdown.
    expect(
      sql.split(`now() - interval '${WORKFLOW_PURGE_RETENTION_DAYS} days'`)
    ).toHaveLength(10);
    expect(sql).not.toContain("interval '24 months'");
  });

  test("it changes no grant beyond re-creating the breakdown's own", () => {
    const sql = read(
      "sql/1480_awcms_workflow_history_retention_1825_days.sql"
    ).replace(/^--.*$/gm, "");

    expect(sql.match(/^GRANT [^;]+;/gm)).toEqual([
      "GRANT EXECUTE ON FUNCTION awcms_workflow_purge_dry_run_breakdown(uuid, integer)\n  TO awcms_workflow_purge;"
    ]);
  });
});
