/**
 * Purge of soft-deleted, unreferenced media registry rows (Issue #1819, from the
 * finding of #1691; owner decision of 7 December 2026, "Purge otomatis 180
 * hari"). A step of the existing `news-media:reconcile` job, registered as the
 * delegated adopter of the `media_library.news_media_objects` descriptor.
 *
 * ## Why a step of the existing job, and not `generic` or a new job
 *
 * - `generic` is wrong: the engine deletes by age alone, with no predicate. It
 *   would delete a live, attached object, and ignore every reference below.
 * - A new job would duplicate the worker runner, the crontab entry, the
 *   work-class and environment-allowlist rows and the telemetry, for a pure
 *   database step. `news-media:reconcile` already runs as `awcms_worker`, already
 *   iterates every tenant (active, suspended or inactive), and is the writer that removes the BYTES: the
 *   two halves of one lifecycle belong to one command.
 *
 * ## What it deletes, and what it never does
 *
 * A row is eligible when `deleted_at` is older than ONE cutoff, taken once per
 * tenant on the DATABASE clock (`now() - 180 days`), and no uuid column and no
 * jsonb document points at it (the two functions of `sql/870`). The same cutoff
 * is handed to the document scan and to every delete pass: a row that crosses
 * the 180 days while the scan runs was not scanned, so it must not be deletable
 * by a later pass with a newer clock (audit MEDIUM-3).
 *
 * It deletes the registry row only, and records the object key in a tombstone in
 * the SAME statement. It never calls R2 (ADR-0006). The bytes are protected for
 * 30 days from the PURGE (audit HIGH-1): the R2 step refuses a key whose
 * tombstone is younger, because the orphan-in-R2 rule ages an object by its own
 * `lastModified`, which for a purged row is always older than any grace. A
 * second sweep here removes the tombstones once the 30 days have passed.
 *
 * ## Why it cannot starve, and why it cannot starve the R2 step
 *
 * The batch is selected in SQL from the rows that WILL be deleted: a row held
 * back by a reference never occupies a slot. Passes run until one deletes
 * nothing (or the pass bound is hit, which the job reports as `partial`), oldest
 * `deleted_at` first. The step has its OWN time budget
 * (`MEDIA_REGISTRY_PURGE_TIME_BUDGET_MS`) and per-statement timeouts: when the
 * budget is spent the step ends `partial` and the R2 reconciliation still runs
 * (audit MEDIUM-2). The document scan runs only for a tenant that has an
 * eligible row no column references, once per run.
 *
 * ## Racing a restore or a new reference
 *
 * The delete repeats the age predicate, so a row restored between selection and
 * delete (`deleted_at` back to NULL) is skipped: under READ COMMITTED the
 * predicate is re-evaluated against the committed row. Content can no longer be
 * pointed at a soft-deleted object (the reference gate refuses anything that is
 * not verified/attached and not deleted), so the set of documents mentioning an
 * eligible row only shrinks while the job runs.
 *
 * ## Legal hold, and one tenant failing
 *
 * An active hold on `media_library.news_media_objects` (or a tenant-wide one)
 * skips that tenant's purge entirely, a dry run included (`LegalHoldGuardPort`,
 * ADR-0037). A tenant whose pass throws is counted and named by
 * `iterateTenantsInBatches`; the rest are processed and the job ends `partial`.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import {
  fetchRetentionTenants,
  iterateTenantsInBatches,
  type TenantBatchFailure
} from "../../../lib/jobs/batching";
import type { LegalHoldGuardPort } from "../../_shared/ports/legal-hold-guard-port";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  MEDIA_PURGED_BYTES_GRACE_DAYS,
  MEDIA_REGISTRY_AUDIT_KEY_LIMIT,
  MEDIA_REGISTRY_PASS_STATEMENT_TIMEOUT_MS,
  MEDIA_REGISTRY_PURGE_BATCH_LIMIT,
  MEDIA_REGISTRY_PURGE_TIME_BUDGET_MS,
  MEDIA_REGISTRY_RETENTION_DAYS,
  MEDIA_REGISTRY_SCAN_STATEMENT_TIMEOUT_MS,
  MEDIA_TOMBSTONE_SWEEP_BATCH_LIMIT
} from "../domain/media-registry-retention";
import {
  MEDIA_LIBRARY_NEWS_MEDIA_OBJECTS_LIFECYCLE_KEY,
  MEDIA_LIBRARY_PURGE_TOMBSTONES_LIFECYCLE_KEY
} from "../module";

export type MediaRegistryPurgeOptions = {
  dryRun?: boolean;
  signal?: AbortSignal;
  batchLimit?: number;
  maxPasses?: number;
  correlationId?: string;
  /** Defaults to `MEDIA_REGISTRY_PURGE_TIME_BUDGET_MS`. */
  timeBudgetMs?: number;
};

export type MediaRegistryPurgeSummary = {
  tenantsChecked: number;
  /** Rows hard-deleted (`dryRun`: rows that would be). */
  purged: number;
  /** Expired tombstones removed (`dryRun`: 0, nothing is swept). */
  tombstonesSwept: number;
  /** Tenants skipped because of an active legal hold. */
  tenantsHeld: number;
  /** Tenants whose backlog was NOT drained within the pass bound. */
  tenantsHitPassLimit: string[];
  failedTenants: TenantBatchFailure[];
  /** The caller's signal or the step's own time budget stopped the step early. */
  aborted: boolean;
};

type PassResult = { count: number; held?: boolean };

/** What one tenant's run decides once and shares with every pass. */
type TenantPlan = {
  /** `now() - 180 days` as the database wrote it (text keeps microseconds). */
  cutoff: string;
  /** Eligible rows a jsonb document or a legacy advertisement still mentions. */
  blocked: string[];
  /** Eligible rows no uuid column references (before `blocked`). */
  candidates: number;
};

async function limitStatement(
  tx: Bun.SQL,
  milliseconds: number
): Promise<void> {
  await tx`SELECT set_config('statement_timeout', ${String(milliseconds)}, true)`;
}

/**
 * One bounded pass for one tenant: at most `batchLimit` rows, and a tombstone for
 * each, written by the same statement.
 */
export async function purgeMediaRegistryPass(
  sql: Bun.SQL,
  tenantId: string,
  legalHoldGuard: LegalHoldGuardPort,
  plan: Pick<TenantPlan, "cutoff" | "blocked">,
  options: MediaRegistryPurgeOptions = {}
): Promise<PassResult> {
  const batchLimit = options.batchLimit ?? MEDIA_REGISTRY_PURGE_BATCH_LIMIT;

  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      if (
        await legalHoldGuard.isDescriptorHeld(
          tx,
          tenantId,
          MEDIA_LIBRARY_NEWS_MEDIA_OBJECTS_LIFECYCLE_KEY
        )
      ) {
        return { count: 0, held: true };
      }

      await limitStatement(tx, MEDIA_REGISTRY_PASS_STATEMENT_TIMEOUT_MS);

      const deleted = (await tx`
        WITH deleted AS (
          DELETE FROM awcms_news_media_objects
          WHERE tenant_id = ${tenantId}
            AND deleted_at IS NOT NULL
            AND deleted_at < ${plan.cutoff}::timestamptz
            AND id IN (
              SELECT m.id
              FROM awcms_news_media_objects m
              WHERE m.tenant_id = ${tenantId}
                AND m.deleted_at IS NOT NULL
                AND m.deleted_at < ${plan.cutoff}::timestamptz
                AND NOT awcms_media_object_has_column_reference(m.tenant_id, m.id)
                AND NOT (m.id = ANY(${tx.array([...plan.blocked], "uuid")}::uuid[]))
              ORDER BY m.deleted_at ASC, m.id ASC
              LIMIT ${batchLimit}
            )
          RETURNING id, tenant_id, object_key
        ), tombstoned AS (
          INSERT INTO awcms_news_media_purge_tombstones (tenant_id, object_key)
          SELECT tenant_id, object_key FROM deleted
          ON CONFLICT (tenant_id, object_key) DO NOTHING
        )
        SELECT id, object_key FROM deleted
      `) as { id: string; object_key: string }[];

      if (deleted.length > 0) {
        await recordAuditEvent(tx, {
          tenantId,
          moduleKey: "media_library",
          action: "news_media.registry.retention_purged",
          resourceType: "news_media_object",
          severity: "warning",
          message: `Purged ${deleted.length} soft-deleted, unreferenced media registry row(s) older than ${MEDIA_REGISTRY_RETENTION_DAYS} days.`,
          attributes: {
            retentionDays: MEDIA_REGISTRY_RETENTION_DAYS,
            bytesGraceDays: MEDIA_PURGED_BYTES_GRACE_DAYS,
            purgedCount: deleted.length,
            // Bounded, and no person in it: a key is a tenant id and a uuid.
            objectKeys: deleted
              .slice(0, MEDIA_REGISTRY_AUDIT_KEY_LIMIT)
              .map((row) => row.object_key),
            objectKeysTruncated: deleted.length > MEDIA_REGISTRY_AUDIT_KEY_LIMIT
          },
          correlationId: options.correlationId
        });
      }

      return { count: deleted.length };
    },
    { workClass: "maintenance" }
  );
}

async function isHeld(
  sql: Bun.SQL,
  tenantId: string,
  legalHoldGuard: LegalHoldGuardPort,
  key: string
): Promise<boolean> {
  return withTenantOrThrow(
    sql,
    tenantId,
    (tx) => legalHoldGuard.isDescriptorHeld(tx, tenantId, key),
    { workClass: "maintenance" }
  );
}

/**
 * Takes the tenant's ONE cutoff, counts the eligible rows no uuid column
 * references, and ONLY if there are some scans the documents for them (one scan
 * per tenant per run).
 */
async function planTenant(sql: Bun.SQL, tenantId: string): Promise<TenantPlan> {
  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      await limitStatement(tx, MEDIA_REGISTRY_SCAN_STATEMENT_TIMEOUT_MS);

      const cutoffRows = (await tx`
        SELECT (now() - make_interval(days => ${MEDIA_REGISTRY_RETENTION_DAYS}))::text AS cutoff
      `) as { cutoff: string }[];
      const cutoff = cutoffRows[0]!.cutoff;
      const countRows = (await tx`
        SELECT count(*)::int AS count
        FROM awcms_news_media_objects m
        WHERE m.tenant_id = ${tenantId}
          AND m.deleted_at IS NOT NULL
          AND m.deleted_at < ${cutoff}::timestamptz
          AND NOT awcms_media_object_has_column_reference(m.tenant_id, m.id)
      `) as { count: number }[];
      const count = countRows[0]!.count;

      if (count === 0) return { cutoff, blocked: [], candidates: 0 };

      const rows = (await tx`
        SELECT r AS id
        FROM awcms_media_registry_document_referenced_ids(${tenantId}, ${cutoff}::timestamptz) AS r
      `) as { id: string }[];

      return {
        cutoff,
        blocked: rows.map((row) => row.id),
        candidates: count
      };
    },
    { workClass: "maintenance" }
  );
}

/** Read-only preview: the rows a real run would purge for one tenant. */
async function countPurgeable(
  sql: Bun.SQL,
  tenantId: string,
  plan: TenantPlan
): Promise<number> {
  if (plan.candidates === 0) return 0;

  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      await limitStatement(tx, MEDIA_REGISTRY_SCAN_STATEMENT_TIMEOUT_MS);

      const rows = (await tx`
        SELECT count(*)::int AS count
        FROM awcms_news_media_objects m
        WHERE m.tenant_id = ${tenantId}
          AND m.deleted_at IS NOT NULL
          AND m.deleted_at < ${plan.cutoff}::timestamptz
          AND NOT awcms_media_object_has_column_reference(m.tenant_id, m.id)
          AND NOT (m.id = ANY(${tx.array([...plan.blocked], "uuid")}::uuid[]))
      `) as { count: number }[];

      return rows[0]?.count ?? 0;
    },
    { workClass: "maintenance" }
  );
}

/** One bounded sweep of the tombstones whose 30 days have passed. */
export async function sweepMediaPurgeTombstonesPass(
  sql: Bun.SQL,
  tenantId: string,
  legalHoldGuard: LegalHoldGuardPort,
  options: Pick<MediaRegistryPurgeOptions, "batchLimit"> = {}
): Promise<PassResult> {
  const batchLimit = options.batchLimit ?? MEDIA_TOMBSTONE_SWEEP_BATCH_LIMIT;

  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      if (
        await legalHoldGuard.isDescriptorHeld(
          tx,
          tenantId,
          MEDIA_LIBRARY_PURGE_TOMBSTONES_LIFECYCLE_KEY
        )
      ) {
        return { count: 0, held: true };
      }

      const deleted = (await tx`
        DELETE FROM awcms_news_media_purge_tombstones
        WHERE tenant_id = ${tenantId}
          AND purged_at < now() - make_interval(days => ${MEDIA_PURGED_BYTES_GRACE_DAYS})
          AND id IN (
            SELECT t.id
            FROM awcms_news_media_purge_tombstones t
            WHERE t.tenant_id = ${tenantId}
              AND t.purged_at < now() - make_interval(days => ${MEDIA_PURGED_BYTES_GRACE_DAYS})
            ORDER BY t.purged_at ASC, t.id ASC
            LIMIT ${batchLimit}
          )
        RETURNING id
      `) as { id: string }[];

      return { count: deleted.length };
    },
    { workClass: "maintenance" }
  );
}

export async function purgeMediaRegistryForAllTenants(
  sql: Bun.SQL,
  legalHoldGuard: LegalHoldGuardPort,
  options: MediaRegistryPurgeOptions = {}
): Promise<MediaRegistryPurgeSummary> {
  // The step's own budget joins the caller's signal: the budget ends THIS step,
  // the caller's signal (timeout, SIGTERM) ends the whole job.
  const budget = AbortSignal.timeout(
    options.timeBudgetMs ?? MEDIA_REGISTRY_PURGE_TIME_BUDGET_MS
  );
  const signal = options.signal
    ? AbortSignal.any([options.signal, budget])
    : budget;
  // Every tenant, whatever its status (Issue #1939): a soft-deleted object of a
  // suspended tenant ages past its window like any other.
  const tenants = await fetchRetentionTenants(sql);
  const plans = new Map<string, TenantPlan>();
  let tenantsHeld = 0;

  const planFor = async (tenantId: string): Promise<TenantPlan> => {
    let plan = plans.get(tenantId);

    if (!plan) {
      plan = await planTenant(sql, tenantId);
      plans.set(tenantId, plan);
    }

    return plan;
  };

  // Held is decided BEFORE the (expensive) planning, a dry run included: the
  // plan's answer would be thrown away, and a preview must not reveal the volume
  // of a tenant under legal hold.
  const heldBeforePlanning = async (tenantId: string): Promise<boolean> => {
    if (plans.has(tenantId)) return false;

    if (
      await isHeld(
        sql,
        tenantId,
        legalHoldGuard,
        MEDIA_LIBRARY_NEWS_MEDIA_OBJECTS_LIFECYCLE_KEY
      )
    ) {
      tenantsHeld += 1;

      return true;
    }

    return false;
  };

  if (options.dryRun) {
    // One read-only pass per tenant (`maxPasses: 1`): a count, never a delete, so
    // there is nothing to drain. A tenant whose count throws is named.
    const preview = await iterateTenantsInBatches<PassResult>(
      sql,
      async (tenantId) => {
        if (await heldBeforePlanning(tenantId)) return { count: 0, held: true };

        return {
          count: await countPurgeable(sql, tenantId, await planFor(tenantId))
        };
      },
      { maxPasses: 1, signal, tenants }
    );

    return {
      tenantsChecked: preview.tenants.length,
      purged: preview.totalCount,
      tombstonesSwept: 0,
      tenantsHeld,
      tenantsHitPassLimit: [],
      failedTenants: preview.failedTenants,
      aborted: preview.aborted
    };
  }

  const outcome = await iterateTenantsInBatches<PassResult>(
    sql,
    async (tenantId) => {
      if (await heldBeforePlanning(tenantId)) return { count: 0, held: true };

      const plan = await planFor(tenantId);

      if (plan.candidates === 0) return { count: 0 };

      return purgeMediaRegistryPass(
        sql,
        tenantId,
        legalHoldGuard,
        plan,
        options
      );
    },
    { maxPasses: options.maxPasses, signal, tenants }
  );

  // The tombstones whose 30 days have passed. After the rows, so a tombstone the
  // first half just wrote is never swept (it is a day old at most).
  const sweep = await iterateTenantsInBatches<PassResult>(
    sql,
    (tenantId) =>
      sweepMediaPurgeTombstonesPass(sql, tenantId, legalHoldGuard, options),
    { maxPasses: options.maxPasses, signal, tenants }
  );

  return {
    tenantsChecked: outcome.tenants.length,
    purged: outcome.totalCount,
    tombstonesSwept: sweep.totalCount,
    tenantsHeld,
    tenantsHitPassLimit: [...outcome.perTenant.entries()]
      .filter(([, tenant]) => tenant.hitPassLimit)
      .map(([tenantId]) => tenantId),
    // A tenant that failed in both halves is named once.
    failedTenants: [
      ...new Map(
        [...outcome.failedTenants, ...sweep.failedTenants].map((failure) => [
          failure.tenantId,
          failure
        ])
      ).values()
    ],
    aborted: outcome.aborted || sweep.aborted
  };
}
