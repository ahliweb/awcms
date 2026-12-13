/**
 * Retention of the two PII-bearing sync tables, `awcms_sync_inbox` and
 * `awcms_sync_conflicts` (Issue #1695, sub-issue of epic #1397; owner decisions
 * of 6 and 10 December 2026, class "Antrean/arsip"). This module's registered
 * "delegated" adopter for the `sync_storage.sync_inbox` and
 * `sync_storage.sync_conflicts` descriptors in `../module.ts`.
 *
 * ## The rules (and where each one is enforced twice)
 *
 *   - inbox: a row goes 90 days after `received_at`, WHATEVER its status. The
 *     owner chose the received time, not the outcome, so a row the derived
 *     application never processed is deleted with the rest.
 *   - conflicts: a row goes 90 days after `resolved_at`, and only a `resolved`
 *     one. An `open` conflict is never deleted, at any age.
 *
 * Each rule is written here (the DELETE's own predicate) and again in the
 * database as a RESTRICTIVE `FOR DELETE TO awcms_worker` policy (`sql/990`), so
 * a wrong predicate in this file removes less, never more. The floors rest on
 * columns `awcms_worker` cannot write: it holds no UPDATE or INSERT on either
 * table.
 *
 * ## Why delegated and not `generic`
 *
 * `HighVolumeTableDescriptor` carries a `cursorColumn` and NO status predicate,
 * so the generic executor deletes purely by age. Pointed at the conflicts table
 * it would delete OPEN conflicts older than the window. The `status = 'resolved'`
 * below is the whole point of a dedicated function.
 *
 * ## The held columns
 *
 * `payload_json` and `resolution_note` have an unknown PII status and are HELD:
 * the row policy applies to them like any other, but no claim is made that they
 * are free of personal data and nothing anonymises them column by column. The
 * rows are deleted whole.
 *
 * ## Clock
 *
 * Every age is measured against the DATABASE clock (`now()` in the statement),
 * the same clock the `sql/990` floors compare with. A cutoff computed from a JS
 * `Date` would test the skew between two clocks instead of the rule, and could
 * name a row the floor then refuses.
 *
 * ## Tenants
 *
 * The function purges the ONE tenant it is given. Which tenants to visit is the
 * job's business (`scripts/sync-retention-purge.ts`), and it visits every tenant
 * whatever its status: the owner's class policy has no tenant-status exception,
 * so an `inactive` or `suspended` tenant's expired rows are purged like any
 * other's. A legal hold on the tenant, or on the descriptor, skips the table.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { recordAuditEvent } from "../../logging/application/audit-log";
import type { LegalHoldGuardPort } from "../../_shared/ports/legal-hold-guard-port";
import {
  SYNC_CONFLICTS_LIFECYCLE_KEY,
  SYNC_INBOX_LIFECYCLE_KEY
} from "../module";

/**
 * The owner's window for both tables. NOT configurable: it is the value of the
 * database floors in `sql/990`, so a longer window is a code change and a
 * shorter one is refused by the database.
 */
export const SYNC_RETENTION_DAYS = 90;
export const SYNC_RETENTION_PURGE_BATCH_LIMIT = 5000;

const MODULE_KEY = "sync_storage";

export type PurgeSyncRetentionOptions = {
  batchLimit?: number;
  correlationId?: string;
};

export type PurgeSyncRetentionResult = {
  purgedRows: number;
  /** `true` when a legal hold stopped the table: nothing was read or deleted. */
  skippedForLegalHold: boolean;
};

type IdRow = { id: string };
type CountRow = { total: number };

/** Clamped to something a single transaction can hold; the default is 5000. */
function resolveBatchLimit(options: PurgeSyncRetentionOptions): number {
  const requested = options.batchLimit ?? SYNC_RETENTION_PURGE_BATCH_LIMIT;

  return Math.max(1, Math.min(requested, SYNC_RETENTION_PURGE_BATCH_LIMIT));
}

/**
 * One bounded batch of `awcms_sync_inbox`: rows received more than 90 days ago,
 * oldest first, whatever their status.
 */
export async function purgeSyncInbox(
  sql: Bun.SQL,
  tenantId: string,
  legalHoldGuard: LegalHoldGuardPort,
  options: PurgeSyncRetentionOptions = {}
): Promise<PurgeSyncRetentionResult> {
  const batchLimit = resolveBatchLimit(options);

  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      if (
        await legalHoldGuard.isDescriptorHeld(
          tx,
          tenantId,
          SYNC_INBOX_LIFECYCLE_KEY
        )
      ) {
        return { purgedRows: 0, skippedForLegalHold: true };
      }

      const deleted = (await tx`
        DELETE FROM awcms_sync_inbox
        WHERE id IN (
          SELECT id FROM awcms_sync_inbox
          WHERE tenant_id = ${tenantId}
            AND received_at < now() - make_interval(days => ${SYNC_RETENTION_DAYS})
          ORDER BY received_at ASC
          LIMIT ${batchLimit}
        )
        RETURNING id
      `) as IdRow[];

      if (deleted.length > 0) {
        await recordAuditEvent(tx, {
          tenantId,
          moduleKey: MODULE_KEY,
          action: "purge",
          resourceType: "sync_inbox",
          severity: "info",
          message: `Sync inbox retention purge removed ${deleted.length} row(s).`,
          attributes: {
            purgedRows: deleted.length,
            retentionDays: SYNC_RETENTION_DAYS,
            ...(options.correlationId
              ? { correlationId: options.correlationId }
              : {})
          }
        });
      }

      return { purgedRows: deleted.length, skippedForLegalHold: false };
    },
    { workClass: "maintenance" }
  );
}

/**
 * One bounded batch of `awcms_sync_conflicts`: RESOLVED conflicts whose
 * `resolved_at` is more than 90 days ago, oldest first. An `open` conflict is
 * never selected, whatever its age.
 */
export async function purgeSyncConflicts(
  sql: Bun.SQL,
  tenantId: string,
  legalHoldGuard: LegalHoldGuardPort,
  options: PurgeSyncRetentionOptions = {}
): Promise<PurgeSyncRetentionResult> {
  const batchLimit = resolveBatchLimit(options);

  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      if (
        await legalHoldGuard.isDescriptorHeld(
          tx,
          tenantId,
          SYNC_CONFLICTS_LIFECYCLE_KEY
        )
      ) {
        return { purgedRows: 0, skippedForLegalHold: true };
      }

      const deleted = (await tx`
        DELETE FROM awcms_sync_conflicts
        WHERE id IN (
          SELECT id FROM awcms_sync_conflicts
          WHERE tenant_id = ${tenantId}
            AND status = 'resolved'
            AND resolved_at < now() - make_interval(days => ${SYNC_RETENTION_DAYS})
          ORDER BY resolved_at ASC
          LIMIT ${batchLimit}
        )
        RETURNING id
      `) as IdRow[];

      if (deleted.length > 0) {
        await recordAuditEvent(tx, {
          tenantId,
          moduleKey: MODULE_KEY,
          action: "purge",
          resourceType: "sync_conflict",
          severity: "info",
          message: `Sync conflict retention purge removed ${deleted.length} row(s).`,
          attributes: {
            purgedRows: deleted.length,
            retentionDays: SYNC_RETENTION_DAYS,
            ...(options.correlationId
              ? { correlationId: options.correlationId }
              : {})
          }
        });
      }

      return { purgedRows: deleted.length, skippedForLegalHold: false };
    },
    { workClass: "maintenance" }
  );
}

export type SyncRetentionPreview = {
  inboxRows: number;
  conflictRows: number;
  inboxSkippedForLegalHold: boolean;
  conflictsSkippedForLegalHold: boolean;
};

/**
 * What a real run would delete from one tenant right now, with the same
 * predicates and the same legal-hold question, changing nothing (`--dry-run`).
 *
 * The predicates are restated rather than shared with the DELETEs above:
 * `tests/sync-retention.test.ts` pins each pair against the other, because a
 * preview that can disagree with the delete is worse than no preview.
 */
export async function previewSyncRetention(
  sql: Bun.SQL,
  tenantId: string,
  legalHoldGuard: LegalHoldGuardPort
): Promise<SyncRetentionPreview> {
  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const inboxHeld = await legalHoldGuard.isDescriptorHeld(
        tx,
        tenantId,
        SYNC_INBOX_LIFECYCLE_KEY
      );
      const conflictsHeld = await legalHoldGuard.isDescriptorHeld(
        tx,
        tenantId,
        SYNC_CONFLICTS_LIFECYCLE_KEY
      );

      const inbox = inboxHeld
        ? 0
        : ((
            (await tx`
              SELECT count(*)::int AS total
              FROM awcms_sync_inbox
              WHERE tenant_id = ${tenantId}
                AND received_at < now() - make_interval(days => ${SYNC_RETENTION_DAYS})
            `) as CountRow[]
          )[0]?.total ?? 0);

      const conflicts = conflictsHeld
        ? 0
        : ((
            (await tx`
              SELECT count(*)::int AS total
              FROM awcms_sync_conflicts
              WHERE tenant_id = ${tenantId}
                AND status = 'resolved'
                AND resolved_at < now() - make_interval(days => ${SYNC_RETENTION_DAYS})
            `) as CountRow[]
          )[0]?.total ?? 0);

      return {
        inboxRows: inbox,
        conflictRows: conflicts,
        inboxSkippedForLegalHold: inboxHeld,
        conflictsSkippedForLegalHold: conflictsHeld
      };
    },
    { workClass: "maintenance" }
  );
}
