/**
 * Pure tests for the legal hold / retention sweep serialization (Issue #1938,
 * finding L4 of the PR #1936 audit). No database: a recording tagged-template
 * stub captures the SQL each function issues, and a source scan pins who may
 * consult the legal hold guard.
 *
 * The behavioural proof (two real sessions, a hold committed while a sweep
 * batch is in flight, nothing held is deleted or anonymized) is
 * `tests/integration/legal-hold-sweep-serialization.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { JOB_LOCK_NAMESPACE } from "../src/lib/jobs/advisory-lock";
import {
  TENANT_RETENTION_LOCK_NAMESPACE,
  lockTenantRetentionExclusive,
  lockTenantRetentionShared
} from "../src/lib/database/tenant-retention-lock";
import { legalHoldGuardPortAdapter } from "../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import {
  LEGAL_HOLD_RETENTION_BUSY_RETRY_AFTER_SECONDS,
  LegalHoldLockTimeoutError,
  createLegalHold,
  fetchActiveLegalHoldsForSweep,
  isLockWaitFailure
} from "../src/modules/data-lifecycle/application/legal-hold-service";

const ROOT = join(import.meta.dir, "..");
const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

type Recorded = { text: string; values: unknown[] };

/** A `Bun.SQL`-shaped tagged-template stub that records each statement and answers with `rowsFor`. */
function recordingTx(
  rowsFor: (text: string) => unknown[] = () => [],
  failOn?: RegExp
): { tx: Bun.SQL; log: Recorded[] } {
  const log: Recorded[] = [];
  const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?").replace(/\s+/g, " ").trim();

    log.push({ text, values });

    if (failOn?.test(text)) {
      return Promise.reject(new Error("stop-after-recorded"));
    }

    return Promise.resolve(rowsFor(text));
  }) as unknown as Bun.SQL;

  return { tx, log };
}

function listTsFiles(directory: string): string[] {
  const files: string[] = [];

  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);

    if (statSync(path).isDirectory()) {
      files.push(...listTsFiles(path));
    } else if (path.endsWith(".ts")) {
      files.push(path);
    }
  }

  return files;
}

const sourceFiles = [
  ...listTsFiles(join(ROOT, "src")),
  ...listTsFiles(join(ROOT, "scripts"))
]
  .map((path) => relative(ROOT, path))
  .filter((path) => !path.endsWith(".d.ts"));

function read(path: string): string {
  return readFileSync(join(ROOT, path), "utf8");
}

/** The text of one top-level `export async function <name>(` up to the next top-level export. */
function functionBody(source: string, name: string): string {
  const start = source.indexOf(`export async function ${name}(`);

  expect(start, `${name} must exist`).toBeGreaterThanOrEqual(0);

  const next = source.indexOf("\nexport ", start + 1);

  return source.slice(start, next === -1 ? undefined : next);
}

describe("tenant retention lock: key design", () => {
  test("its namespace is not the job-runner namespace", () => {
    expect(TENANT_RETENTION_LOCK_NAMESPACE).not.toBe(JOB_LOCK_NAMESPACE);
    expect(Number.isInteger(TENANT_RETENTION_LOCK_NAMESPACE)).toBe(true);
    // Two int4 form: both halves must fit a signed 32-bit integer.
    expect(TENANT_RETENTION_LOCK_NAMESPACE).toBeLessThan(2 ** 31);
    expect(TENANT_RETENTION_LOCK_NAMESPACE).toBeGreaterThan(0);
  });

  test("no other two-int4 advisory lock in src/ or scripts/ shares its namespace", () => {
    const owners = sourceFiles.filter((path) => {
      const source = read(path);

      return (
        path !== "src/lib/database/tenant-retention-lock.ts" &&
        source.includes(
          String(TENANT_RETENTION_LOCK_NAMESPACE).replace(
            /(\d)(?=(\d{3})+$)/g,
            "$1_"
          )
        )
      );
    });

    expect(owners).toEqual([]);
  });

  test("the shared form is `pg_advisory_xact_lock_shared` on (namespace, hashtext(uuid::text))", async () => {
    const { tx, log } = recordingTx();

    await lockTenantRetentionShared(tx, TENANT);

    expect(log).toHaveLength(1);
    expect(log[0]!.text).toContain("pg_advisory_xact_lock_shared(");
    expect(log[0]!.text).toContain("hashtext(?::uuid::text)");
    expect(log[0]!.values).toEqual([TENANT_RETENTION_LOCK_NAMESPACE, TENANT]);
  });

  test("the exclusive form is the non-shared `pg_advisory_xact_lock` on the SAME key", async () => {
    const shared = recordingTx();
    const exclusive = recordingTx();

    await lockTenantRetentionShared(shared.tx, TENANT);
    await lockTenantRetentionExclusive(exclusive.tx, TENANT);

    expect(exclusive.log[0]!.text).toContain("pg_advisory_xact_lock(");
    expect(exclusive.log[0]!.text).not.toContain("_shared");
    expect(exclusive.log[0]!.values).toEqual(shared.log[0]!.values);
    expect(
      exclusive.log[0]!.text.replace("pg_advisory_xact_lock(", "KEY(")
    ).toBe(
      shared.log[0]!.text.replace("pg_advisory_xact_lock_shared(", "KEY(")
    );
  });

  test("it is transaction-scoped: no session-level lock function is used", () => {
    const source = read("src/lib/database/tenant-retention-lock.ts");
    const code = source
      .split("\n")
      .filter(
        (line) => !line.trim().startsWith("*") && !line.trim().startsWith("/*")
      )
      .join("\n");

    expect(code).not.toMatch(/pg_(try_)?advisory_lock/);
    expect(code).not.toContain("pg_advisory_unlock");
    expect(code).not.toContain("pg_try_advisory");
  });
});

describe("the lock is taken before the hold read and before the hold insert", () => {
  test("legalHoldGuardPortAdapter.isDescriptorHeld locks SHARED first, then reads the holds", async () => {
    const { tx, log } = recordingTx();

    await legalHoldGuardPortAdapter.isDescriptorHeld(
      tx,
      TENANT,
      "logging.audit_events"
    );

    expect(log).toHaveLength(2);
    expect(log[0]!.text).toContain("pg_advisory_xact_lock_shared(");
    expect(log[1]!.text).toContain("awcms_data_lifecycle_legal_holds");
  });

  test("the lock and the read are SEPARATE statements, so the read takes a fresh snapshot after the lock", async () => {
    const { tx, log } = recordingTx();

    await fetchActiveLegalHoldsForSweep(tx, TENANT);

    expect(log[0]!.text).not.toContain("awcms_data_lifecycle_legal_holds");
    expect(log[1]!.text).not.toContain("pg_advisory");
  });

  test("a hold found after the lock is honoured", async () => {
    const { tx } = recordingTx((text) =>
      text.includes("awcms_data_lifecycle_legal_holds")
        ? [
            {
              id: "h1",
              tenant_id: TENANT,
              descriptor_key: "logging.audit_events",
              status: "active"
            }
          ]
        : []
    );

    expect(
      await legalHoldGuardPortAdapter.isDescriptorHeld(
        tx,
        TENANT,
        "logging.audit_events"
      )
    ).toBe(true);
  });

  test("createLegalHold takes the EXCLUSIVE lock before the INSERT, and only after validation", async () => {
    const { tx, log } = recordingTx(
      () => [],
      /INSERT INTO awcms_data_lifecycle_legal_holds/
    );

    await expect(
      createLegalHold(tx, TENANT, TENANT, {
        descriptorKey: null,
        scopeDescription: "Preserve everything for the matter.",
        reason: "Litigation hold opened for the matter at hand.",
        authorityReference: "Court order 2026-CV-001",
        endsAt: null
      })
    ).rejects.toThrow("stop-after-recorded");

    expect(log).toHaveLength(2);
    expect(log[0]!.text).toContain("pg_advisory_xact_lock(");
    expect(log[0]!.text).not.toContain("_shared");
    expect(log[1]!.text).toContain(
      "INSERT INTO awcms_data_lifecycle_legal_holds"
    );

    // An invalid hold is refused before any statement: it takes no lock.
    const invalid = recordingTx();
    const result = await createLegalHold(invalid.tx, TENANT, TENANT, {
      descriptorKey: "not.a.registered.descriptor",
      scopeDescription: "",
      reason: "",
      authorityReference: "",
      endsAt: null
    });

    expect(result.ok).toBe(false);
    expect(invalid.log).toEqual([]);
  });

  test("a lock wait that times out (57014) is a retryable refusal, not an anonymous failure", async () => {
    const hold = {
      descriptorKey: null,
      scopeDescription: "Preserve everything for the matter.",
      reason: "Litigation hold opened for the matter at hand.",
      authorityReference: "Court order 2026-CV-001",
      endsAt: null
    };

    for (const errno of ["57014", "55P03", "40P01"]) {
      const log: Recorded[] = [];
      const failing = (() => {
        log.push({ text: "lock", values: [] });

        return Promise.reject(Object.assign(new Error("timeout"), { errno }));
      }) as unknown as Bun.SQL;

      await expect(
        createLegalHold(failing, TENANT, TENANT, hold)
      ).rejects.toBeInstanceOf(LegalHoldLockTimeoutError);
      // Nothing after the failed lock ran: no INSERT, no audit.
      expect(log).toHaveLength(1);
    }

    // An unrelated database error is NOT disguised as a busy refusal.
    const broken = (() =>
      Promise.reject(
        Object.assign(new Error("boom"), { errno: "23505" })
      )) as unknown as Bun.SQL;

    await expect(createLegalHold(broken, TENANT, TENANT, hold)).rejects.toThrow(
      "boom"
    );
    expect(isLockWaitFailure(new Error("plain"))).toBe(false);
  });

  test("the create route answers LegalHoldLockTimeoutError with 503 and Retry-After, and the contract documents it", () => {
    const route = read("src/pages/api/v1/data-lifecycle/legal-holds.ts");

    expect(route).toContain("error instanceof LegalHoldLockTimeoutError");
    expect(route).toMatch(/fail\(\s*503,\s*error\.code/);
    expect(route).toContain("Retry-After");
    expect(LEGAL_HOLD_RETENTION_BUSY_RETRY_AFTER_SECONDS).toBeGreaterThan(0);

    const spec = read("openapi/awcms-public-api.openapi.yaml");
    const post = spec.slice(
      spec.indexOf("operationId: dataLifecycleLegalHoldsCreate"),
      spec.indexOf("/api/v1/data-lifecycle/legal-holds/{id}/release:")
    );

    expect(post).toContain('"503":');
    expect(post).toContain("LEGAL_HOLD_RETENTION_BUSY");
  });

  test("releaseLegalHold takes no retention lock (releasing only allows more)", () => {
    const source = read(
      "src/modules/data-lifecycle/application/legal-hold-service.ts"
    );
    const release = functionBody(source, "releaseLegalHold");

    expect(release).not.toContain("lockTenantRetention");
  });
});

describe("who may consult the legal hold guard", () => {
  /**
   * Every file that calls `isDescriptorHeld(`. Adding a sweep is allowed, and
   * means adding it here — which is the review: the guard takes the tenant's
   * SHARED retention lock for the rest of the transaction it is called in, so
   * the sweep MUST run its DELETE/UPDATE in that SAME transaction, after the
   * call, and a preview or dry run is the only reader allowed not to.
   */
  const GUARD_CALLERS = [
    "src/lib/edge-cache/purge-queue.ts",
    "src/lib/retention/manual-purge-legal-hold.ts",
    "src/modules/comments/application/comment-retention.ts",
    "src/modules/crm-follow-up/application/crm-follow-up-retention-purge.ts",
    // Empties titles, in the transaction that asked (#2337).
    "src/modules/crm-follow-up/application/staff-title-erasure.ts",
    // Not a sweep: an erasure by hand asks, and erases in the same transaction.
    "src/modules/crm-leads/application/lead-legal-hold.ts",
    "src/modules/domain-event-runtime/application/delivery-retention-purge.ts",
    "src/modules/domain-event-runtime/application/event-retention-purge.ts",
    "src/modules/email/application/email-queue-purge.ts",
    "src/modules/form-drafts/application/form-draft-purge.ts",
    // Not a sweep: an erasure asks, and deletes in the same transaction (#2402).
    "src/modules/hr-workforce/application/hr-location-evidence-erasure.ts",
    "src/modules/logging/application/audit-purge.ts",
    "src/modules/media-library/application/media-registry-purge.ts",
    // Not a sweep: removing one address by hand asks, and erases in the same transaction (#2449).
    "src/modules/newsletter/application/subscriber-directory.ts",
    "src/modules/push-delivery/application/push-queue-purge.ts",
    "src/modules/reporting/application/export-retention-purge.ts",
    "src/modules/social-publishing/application/social-publishing-retention-purge.ts",
    "src/modules/sync-storage/application/object-queue-purge.ts",
    "src/modules/sync-storage/application/sync-retention-purge.ts",
    "src/modules/telegram-delivery/application/telegram-queue-purge.ts",
    // Not a sweep: ending a contact by hand asks, and erases in the same transaction.
    "src/modules/telegram-engagement/application/contact-legal-hold.ts",
    "src/modules/visitor-analytics/application/retention-purge.ts",
    // Not a sweep: a person's withdrawal asks, and erases in the same transaction (#2355).
    "src/modules/website-engagement/application/submission-directory.ts",
    // Not a sweep: one withdrawal asks, and erases in the same transaction (#2340).
    "src/modules/website-engagement/application/website-submission-withdrawal-port-adapter.ts",
    // Not a sweep: removing one suppression by hand asks, and deletes in the same transaction.
    "src/modules/whatsapp-delivery/application/whatsapp-consent-directory.ts",
    "src/modules/whatsapp-delivery/application/whatsapp-queue-purge.ts",
    // Not a sweep: an erasure asks, and writes in the same transaction (#2341).
    "src/modules/whatsapp-delivery/application/whatsapp-recipient-erasure.ts"
  ];

  test("the set of files calling isDescriptorHeld( is exactly the reviewed inventory", () => {
    const callers = sourceFiles
      .filter((path) => /\.isDescriptorHeld\(/.test(read(path)))
      .sort();

    expect(callers).toEqual([...GUARD_CALLERS].sort());
  });

  test("the only implementation of the guard is the adapter, and it routes through the locking read", () => {
    const implementers = sourceFiles.filter((path) =>
      /const\s+\w+\s*:\s*LegalHoldGuardPort\s*=\s*\{/.test(read(path))
    );

    expect(implementers).toEqual([
      "src/modules/data-lifecycle/application/legal-hold-guard-port-adapter.ts"
    ]);

    const adapter = read(implementers[0]!);

    expect(adapter).toContain("fetchActiveLegalHoldsForSweep(");
    expect(adapter).not.toContain("fetchActiveLegalHoldsForPlanning(");
  });

  test("fetchActiveLegalHoldsForPlanning (lock-free) is read-only planning only", () => {
    const callers = sourceFiles
      .filter((path) => /fetchActiveLegalHoldsForPlanning\(/.test(read(path)))
      .sort();

    // The definition, the locking wrapper that calls it, the dry-run API, and
    // the delegated-descriptor dry-run snapshot. Nothing else.
    expect(callers).toEqual([
      "src/modules/data-lifecycle/application/archive-purge-job.ts",
      "src/modules/data-lifecycle/application/legal-hold-service.ts",
      "src/pages/api/v1/data-lifecycle/dry-run.ts"
    ]);

    const job = read(
      "src/modules/data-lifecycle/application/archive-purge-job.ts"
    );

    for (const name of ["runGenericArchivePass", "runGenericPurgePass"]) {
      const body = functionBody(job, name);

      expect(body, name).toContain("fetchActiveLegalHoldsForSweep(");
      expect(body, name).not.toContain("fetchActiveLegalHoldsForPlanning(");
    }
  });

  test("the generic purge pass reads the holds and DELETEs inside ONE withTenantOrThrow callback", () => {
    const body = functionBody(
      read("src/modules/data-lifecycle/application/archive-purge-job.ts"),
      "runGenericPurgePass"
    );

    expect(body.match(/withTenantOrThrow\(/g)?.length).toBe(1);
    expect(body.indexOf("fetchActiveLegalHoldsForSweep(")).toBeLessThan(
      body.indexOf("DELETE FROM")
    );
  });

  test("a sweep consults the guard before it mutates, inside the same function body", () => {
    // The ordering half of the contract, checked per file: in the first
    // function that calls the guard, no DELETE/UPDATE precedes the first call
    // unless it is the documented non-gated state change (telegram/whatsapp
    // expire a queued message and delete nothing).

    for (const path of GUARD_CALLERS) {
      if (NON_GATED_STATE_CHANGE.has(path)) {
        continue;
      }

      const source = read(path);
      const firstGuard = source.indexOf(".isDescriptorHeld(");
      const before = source
        .slice(0, firstGuard)
        .split("\n")
        .filter(
          (line) =>
            !line.trim().startsWith("*") && !line.trim().startsWith("//")
        )
        .join("\n");
      // The first function's own preamble may not mutate: a DELETE FROM / UPDATE x SET
      // statement ahead of the first guard call would run unguarded.
      const lastFunction = before.lastIndexOf("export async function");
      const preamble = before.slice(lastFunction === -1 ? 0 : lastFunction);

      expect(preamble, path).not.toMatch(/\bDELETE FROM\b/);
      expect(preamble, path).not.toMatch(/\bUPDATE\s+\w+\s+SET\b/);
    }
  });

  /** Expire a queued message (a state change that deletes nothing) before the gated deletes. */
  const NON_GATED_STATE_CHANGE = new Set([
    "src/modules/telegram-delivery/application/telegram-queue-purge.ts",
    "src/modules/whatsapp-delivery/application/whatsapp-queue-purge.ts"
  ]);

  /** Top-level functions of a source file, as `[name, text]` (code only, comments blanked). */
  function topLevelFunctions(source: string): [string, string][] {
    const stripped = source
      .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
      .replace(/^\s*\/\/.*$/gm, "");
    const starts = [
      ...stripped.matchAll(/^(?:export\s+)?(?:async\s+)?function\s+(\w+)/gm)
    ];

    return starts.map((match, index) => [
      match[1]!,
      stripped.slice(match.index, starts[index + 1]?.index ?? stripped.length)
    ]);
  }

  const DESTRUCTIVE =
    /\bDELETE FROM\b|\bUPDATE\s+\w+(?:\s+(?:AS\s+)?\w+)?\s+SET\b/;

  /**
   * The rule the whole fix rests on, checked per function: a function that asks
   * the guard AND runs a destructive statement must do both inside ONE
   * transaction callback. A function that opens its own transaction twice (the
   * hold checked in one, the mutation in another) or mutates outside one has
   * exactly the race this issue closes: the shared lock lives only as long as
   * the transaction that took it. A function with NO callback of its own takes
   * its `tx` from the caller, which is then the caller's transaction (the
   * caller sites are in the inventory above and were reviewed).
   */
  test("per guard-calling function, the hold check and the destructive statements share ONE transaction", () => {
    let checked = 0;

    for (const path of GUARD_CALLERS) {
      for (const [name, body] of topLevelFunctions(read(path))) {
        if (!body.includes(".isDescriptorHeld(") || !DESTRUCTIVE.test(body)) {
          continue;
        }

        checked += 1;

        const transactions =
          body.match(/\bwithTenant(?:OrThrow)?\(|\.begin\(/g)?.length ?? 0;

        expect(
          transactions,
          `${path}#${name}: the hold check and the DELETE/UPDATE must be inside ONE withTenantOrThrow callback (found ${transactions}); a second transaction, or none, reopens the race of Issue #1938`
        ).toBeLessThanOrEqual(1);

        // And the check comes first (telegram/whatsapp expire a queued message
        // first, a documented state change that deletes nothing).
        if (NON_GATED_STATE_CHANGE.has(path)) continue;

        expect(
          body.indexOf(".isDescriptorHeld("),
          `${path}#${name}`
        ).toBeLessThan(body.search(DESTRUCTIVE));
      }
    }

    // The scan must actually see the sweeps, or it passes by looking at nothing.
    expect(checked).toBeGreaterThanOrEqual(20);
  });

  test("a guard-calling function never mutates outside a transaction callback", () => {
    // Anything that deletes files or rows must not follow the hold check in
    // another transaction; the reporting purge used to remove artifact files
    // between two transactions.
    const body = read(
      "src/modules/reporting/application/export-retention-purge.ts"
    );
    const purge = topLevelFunctions(body).find(
      ([name]) => name === "purgeExpiredExportRuns"
    )![1];

    expect(purge.match(/withTenantOrThrow\(/g)?.length).toBe(1);
    expect(purge.indexOf(".isDescriptorHeld(")).toBeLessThan(
      purge.indexOf("removeArtifact(tenantId")
    );
    expect(purge.indexOf("removeArtifact(tenantId")).toBeLessThan(
      purge.indexOf("DELETE FROM awcms_reporting_export_runs")
    );
  });

  test("telegram and whatsapp take the retention lock before their ungated expiry UPDATE", () => {
    for (const path of [
      "src/modules/telegram-delivery/application/telegram-queue-purge.ts",
      "src/modules/whatsapp-delivery/application/whatsapp-queue-purge.ts"
    ]) {
      const source = read(path);

      expect(
        source.indexOf("await lockTenantRetentionShared("),
        path
      ).toBeGreaterThan(-1);
      expect(
        source.indexOf("await lockTenantRetentionShared("),
        path
      ).toBeLessThan(source.indexOf("UPDATE awcms_"));
    }
  });
});

describe("sweeps whose hold check lives inside a SQL function", () => {
  /**
   * `awcms_crm_lead_retention_sweep` (sql/981), `awcms_anonymize_retained_profiles`
   * (sql/940) and the checker's re-check `awcms_retention_anonymization_eligible`
   * (sql/881) read the legal holds themselves, in the same statement as their
   * writes. A statement is one READ COMMITTED snapshot, so the TypeScript
   * wrapper must take the tenant's SHARED retention lock first, in the same
   * transaction. The two purge functions of sql/795 and sql/947 have exactly
   * one TypeScript caller, the workflow purge (Issue #1818, ADR-0185 S3), and
   * both of its wrappers are named below.
   */
  const SQL_FUNCTION_WRAPPERS: [string, string, string][] = [
    [
      "src/modules/crm-leads/application/lead-retention.ts",
      "sweepLeadRetention",
      "awcms_crm_lead_retention_sweep("
    ],
    [
      "src/modules/data-lifecycle/application/retained-profile-anonymization.ts",
      "anonymizeRetainedProfiles",
      "awcms_anonymize_retained_profiles("
    ],
    [
      "src/modules/data-lifecycle/application/erasure-notices.ts",
      "listProfileErasureNoticeCandidates",
      "awcms_profile_erasure_notice_candidates("
    ],
    [
      "src/modules/data-lifecycle/application/account-erasure-notices.ts",
      "listAccountErasureNoticeCandidates",
      "awcms_account_erasure_notice_candidates("
    ],
    [
      "src/modules/data-lifecycle/application/retention-anonymization.ts",
      "isStillDueForRetentionAnonymization",
      "awcms_retention_anonymization_eligible("
    ],
    [
      "src/modules/workflow-approval/application/workflow-retention-purge.ts",
      "purgeWorkflowInstance",
      "awcms_workflow_purge_instance("
    ],
    [
      "src/modules/workflow-approval/application/workflow-retention-purge.ts",
      "listWorkflowPurgeCandidates",
      "awcms_workflow_purge_candidates("
    ],
    [
      "src/modules/workflow-approval/application/workflow-delegation-purge.ts",
      "purgeWorkflowDelegation",
      "awcms_workflow_purge_delegation("
    ],
    [
      "src/modules/workflow-approval/application/workflow-delegation-purge.ts",
      "listWorkflowDelegationPurgeCandidates",
      "awcms_workflow_delegation_purge_candidates("
    ]
  ];

  test("each wrapper takes the shared lock before the statement that calls the function", () => {
    for (const [path, name, sqlFunction] of SQL_FUNCTION_WRAPPERS) {
      const body = functionBody(read(path), name);
      const lock = body.indexOf(
        "await lockTenantRetentionShared(tx, tenantId)"
      );

      expect(lock, `${path} ${name}`).toBeGreaterThan(-1);
      expect(lock, `${path} ${name}`).toBeLessThan(body.indexOf(sqlFunction));
    }
  });

  test("no other TypeScript file calls a legal-hold-aware destructive SQL function", () => {
    const destructive = [
      "awcms_crm_lead_retention_sweep(",
      "awcms_anonymize_retained_profiles(",
      "awcms_profile_erasure_notice_candidates(",
      "awcms_account_erasure_notice_candidates(",
      "awcms_workflow_purge_instance(",
      "awcms_workflow_purge_candidates(",
      "awcms_workflow_purge_delegation(",
      "awcms_workflow_delegation_purge_candidates("
    ];
    const wrapperPaths = new Set(SQL_FUNCTION_WRAPPERS.map(([path]) => path));

    for (const path of sourceFiles) {
      // The readiness probes call these inside a rolled-back transaction.
      if (
        path.startsWith("scripts/lib/") ||
        path.includes("security-readiness")
      ) {
        continue;
      }

      const source = read(path);

      for (const fn of destructive) {
        if (source.includes(fn)) {
          expect(wrapperPaths.has(path), `${path} calls ${fn}`).toBe(true);
        }
      }
    }
  });
});
