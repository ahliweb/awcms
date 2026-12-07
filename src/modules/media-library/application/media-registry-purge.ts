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
 *   iterates the active tenants, and is the writer that removes the BYTES: the
 *   two halves of one lifecycle belong to one command.
 *
 * ## What it deletes, and what it never does
 *
 * A row is eligible when `deleted_at` is more than 180 days old on the DATABASE
 * clock, and no uuid column and no jsonb document points at it (the two
 * functions of `sql/870`). It deletes the registry row only. It never calls R2
 * (ADR-0006): the object becomes an orphan-in-R2, which the reconciliation that
 * runs after this step treats as one and deletes after its own grace period.
 *
 * ## Why it cannot starve
 *
 * The batch is selected in SQL from the rows that WILL be deleted: a row held
 * back by a reference never occupies a slot, so it cannot push a purgeable row
 * out of the `LIMIT`. Passes run until one deletes nothing (or the pass bound is
 * hit, which the job reports as `partial`), oldest `deleted_at` first.
 *
 * ## Racing a restore or a new reference
 *
 * The outer `DELETE` repeats the age predicate, so a row restored between
 * selection and delete (`deleted_at` back to NULL) is skipped: under READ
 * COMMITTED the predicate is re-evaluated against the committed row. Content can
 * no longer be pointed at a soft-deleted object (the reference gate refuses
 * anything that is not verified/attached and not deleted), so the set of
 * documents mentioning an eligible row only shrinks while the job runs.
 *
 * ## Legal hold, and one tenant failing
 *
 * An active hold on `media_library.news_media_objects` (or a tenant-wide one)
 * skips that tenant's purge entirely (`LegalHoldGuardPort`, ADR-0037). A tenant
 * whose pass throws is counted and named by `iterateTenantsInBatches`; the rest
 * are processed and the job ends `partial`.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import {
  iterateTenantsInBatches,
  type TenantBatchFailure
} from "../../../lib/jobs/batching";
import type { LegalHoldGuardPort } from "../../_shared/ports/legal-hold-guard-port";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  MEDIA_REGISTRY_PURGE_BATCH_LIMIT,
  MEDIA_REGISTRY_RETENTION_DAYS
} from "../domain/media-registry-retention";
import { MEDIA_LIBRARY_NEWS_MEDIA_OBJECTS_LIFECYCLE_KEY } from "../module";

export type MediaRegistryPurgeOptions = {
  dryRun?: boolean;
  signal?: AbortSignal;
  batchLimit?: number;
  maxPasses?: number;
  correlationId?: string;
};

export type MediaRegistryPurgeSummary = {
  tenantsChecked: number;
  /** Rows hard-deleted (`dryRun`: rows that would be). */
  purged: number;
  /** Tenants skipped because of an active legal hold. */
  tenantsHeld: number;
  /** Tenants whose backlog was NOT drained within the pass bound. */
  tenantsHitPassLimit: string[];
  failedTenants: TenantBatchFailure[];
  aborted: boolean;
};

type PassResult = { count: number; held?: boolean };

/**
 * One bounded pass for one tenant: at most `batchLimit` rows. `blocked` is the
 * set of eligible rows a jsonb document still mentions (computed once per tenant
 * per run by the caller, because it scans those documents).
 */
export async function purgeMediaRegistryPass(
  sql: Bun.SQL,
  tenantId: string,
  legalHoldGuard: LegalHoldGuardPort,
  blocked: readonly string[],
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

      const deleted = (await tx`
        DELETE FROM awcms_news_media_objects
        WHERE tenant_id = ${tenantId}
          AND deleted_at IS NOT NULL
          AND deleted_at < now() - make_interval(days => ${MEDIA_REGISTRY_RETENTION_DAYS})
          AND id IN (
            SELECT m.id
            FROM awcms_news_media_objects m
            WHERE m.tenant_id = ${tenantId}
              AND m.deleted_at IS NOT NULL
              AND m.deleted_at < now() - make_interval(days => ${MEDIA_REGISTRY_RETENTION_DAYS})
              AND NOT awcms_media_object_has_column_reference(m.tenant_id, m.id)
              AND NOT (m.id = ANY(${tx.array([...blocked], "uuid")}::uuid[]))
            ORDER BY m.deleted_at ASC, m.id ASC
            LIMIT ${batchLimit}
          )
        RETURNING id
      `) as { id: string }[];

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
            purgedCount: deleted.length
          },
          correlationId: options.correlationId
        });
      }

      return { count: deleted.length };
    },
    { workClass: "maintenance" }
  );
}

async function isTenantHeld(
  sql: Bun.SQL,
  tenantId: string,
  legalHoldGuard: LegalHoldGuardPort
): Promise<boolean> {
  return withTenantOrThrow(
    sql,
    tenantId,
    (tx) =>
      legalHoldGuard.isDescriptorHeld(
        tx,
        tenantId,
        MEDIA_LIBRARY_NEWS_MEDIA_OBJECTS_LIFECYCLE_KEY
      ),
    { workClass: "maintenance" }
  );
}

/** Eligible rows a jsonb document still mentions (one scan of the documents). */
async function documentReferencedIds(
  sql: Bun.SQL,
  tenantId: string
): Promise<string[]> {
  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const rows = (await tx`
        SELECT r AS id FROM awcms_media_registry_document_referenced_ids(${tenantId}) AS r
      `) as { id: string }[];

      return rows.map((row) => row.id);
    },
    { workClass: "maintenance" }
  );
}

/** Read-only preview: the rows a real run would purge for one tenant. */
async function countPurgeable(
  sql: Bun.SQL,
  tenantId: string,
  blocked: readonly string[]
): Promise<number> {
  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const rows = (await tx`
        SELECT count(*)::int AS count
        FROM awcms_news_media_objects m
        WHERE m.tenant_id = ${tenantId}
          AND m.deleted_at IS NOT NULL
          AND m.deleted_at < now() - make_interval(days => ${MEDIA_REGISTRY_RETENTION_DAYS})
          AND NOT awcms_media_object_has_column_reference(m.tenant_id, m.id)
          AND NOT (m.id = ANY(${tx.array([...blocked], "uuid")}::uuid[]))
      `) as { count: number }[];

      return rows[0]?.count ?? 0;
    },
    { workClass: "maintenance" }
  );
}

export async function purgeMediaRegistryForAllTenants(
  sql: Bun.SQL,
  legalHoldGuard: LegalHoldGuardPort,
  options: MediaRegistryPurgeOptions = {}
): Promise<MediaRegistryPurgeSummary> {
  const blockedByTenant = new Map<string, string[]>();
  let tenantsHeld = 0;

  const blockedFor = async (tenantId: string): Promise<string[]> => {
    let blocked = blockedByTenant.get(tenantId);

    if (!blocked) {
      blocked = await documentReferencedIds(sql, tenantId);
      blockedByTenant.set(tenantId, blocked);
    }

    return blocked;
  };

  if (options.dryRun) {
    // One read-only pass per tenant (`maxPasses: 1`): a count, never a delete, so
    // there is nothing to drain. A tenant whose count throws is named.
    const preview = await iterateTenantsInBatches<PassResult>(
      sql,
      async (tenantId) => ({
        count: await countPurgeable(sql, tenantId, await blockedFor(tenantId))
      }),
      { maxPasses: 1, signal: options.signal }
    );

    return {
      tenantsChecked: preview.tenants.length,
      purged: preview.totalCount,
      tenantsHeld: 0,
      tenantsHitPassLimit: [],
      failedTenants: preview.failedTenants,
      aborted: preview.aborted
    };
  }

  const outcome = await iterateTenantsInBatches<PassResult>(
    sql,
    async (tenantId) => {
      // A held tenant is skipped BEFORE the documents are scanned: the scan is
      // the expensive part and its answer would be thrown away.
      if (!blockedByTenant.has(tenantId)) {
        if (await isTenantHeld(sql, tenantId, legalHoldGuard)) {
          tenantsHeld += 1;

          return { count: 0, held: true };
        }
      }

      return purgeMediaRegistryPass(
        sql,
        tenantId,
        legalHoldGuard,
        await blockedFor(tenantId),
        options
      );
    },
    { maxPasses: options.maxPasses, signal: options.signal }
  );

  return {
    tenantsChecked: outcome.tenants.length,
    purged: outcome.totalCount,
    tenantsHeld,
    tenantsHitPassLimit: [...outcome.perTenant.entries()]
      .filter(([, tenant]) => tenant.hitPassLimit)
      .map(([tenantId]) => tenantId),
    failedTenants: outcome.failedTenants,
    aborted: outcome.aborted
  };
}
