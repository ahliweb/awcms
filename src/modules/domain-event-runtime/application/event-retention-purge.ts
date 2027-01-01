/**
 * Retention for the domain-event outbox itself (Issue #1694, epic #1397, owner
 * decision of 10 December 2026). The module's second registered "delegated"
 * adopter for the `dataLifecycle` descriptor in `../module.ts`, run AFTER
 * `purgeSettledDeliveries` (`delivery-retention-purge.ts`).
 *
 * ## The rule, and why this is the whole of it
 *
 * An event is deleted when BOTH hold:
 *
 *   1. no `awcms_domain_event_deliveries` row names it, and
 *   2. it was recorded more than `EVENT_RETENTION_FLOOR_DAYS` (120) days ago.
 *
 * The owner's wording is: an event is SETTLED when every delivery is
 * `delivered`/`skipped`, none is `dead_letter`, no replay names one; it is
 * deleted 90 days after its last delivery settled, and only after its own
 * deliveries were deleted. Each clause maps to one predicate or to a guarantee
 * of another job:
 *
 *   * pending / dead_letter: those deliveries are never purged by
 *     `purgeSettledDeliveries`, so the delivery row exists and predicate 1 keeps
 *     the event. Nothing here inspects a status, deliberately: a status list is
 *     a second copy of a rule that already lives in the delivery purge.
 *   * a replay naming a delivery: `purgeSettledDeliveries` skips such a
 *     delivery (and the one it replays) while the replay record exists, so the
 *     delivery row exists and predicate 1 keeps the event. That record is
 *     archived and deleted after 180 days (Issue #1397); the dead-lettered
 *     original is never purged, so its event stays.
 *   * "only after its deliveries were deleted": predicate 1 literally.
 *   * "90 days after the last delivery settled": once a delivery is gone its
 *     settle time is gone, so this cannot be read back from the event. It is
 *     guaranteed instead by the delivery purge, which never deletes a delivery
 *     sooner than `DELIVERY_MIN_RETENTION_DAYS` (90) after it settled (the job
 *     runs it at 120). An event whose deliveries have vanished was therefore
 *     settled at least 90 days ago, and in practice about 120. This ordering
 *     dependency is real: a delivery purge that ran with a shorter window would
 *     shorten the life of the events behind it. It is clamped in one place, and
 *     `tests/domain-event-events-purge.test.ts` pins the clamp.
 *   * the floor on `recorded_at` covers the case the delivery argument does not:
 *     an event that never had a delivery row (no consumer registered at append
 *     time, or written by a dispatch role whose delivery INSERT `sql/374`
 *     revoked). `appendDomainEvent` writes the event and its deliveries in ONE
 *     transaction, so "no delivery row" is final, never "not fanned out yet": no
 *     cursor or watermark exists, and none is needed.
 *
 * The same two invariants are enforced by the database for `awcms_worker`
 * (`sql/993`: RESTRICTIVE DELETE policy plus a BEFORE DELETE trigger), so the
 * statement below can be wrong and still never delete an event the owner kept.
 * The predicates here are the first layer, not the only one.
 *
 * ## Referencers, and why NOT EXISTS rather than catching an FK error
 *
 * Exactly one foreign key points at `awcms_domain_events(id)`: the delivery's
 * `event_id` (and, once the composite-key hardening lands, its
 * `(tenant_id, event_id)` twin, on the same table). The check is a `NOT EXISTS`
 * inside the DELETE, so an event that becomes referenced between planning and
 * deletion is simply not deleted. The deletion NEVER cascades and never relies
 * on a constraint violation to say no. A table that gains a foreign key into
 * the outbox must be added here; `tests/domain-event-events-purge.test.ts`
 * (integration) reads the catalog and fails the build when the set changes.
 *
 * ## Consumers that read the outbox
 *
 * Some modules read this table directly instead of through a delivery
 * (reporting's event-activity rebuild, the omnichannel conversation projection
 * and customer-state sweep, the CRM follow-up stop sweep, `/sync/pull`). None
 * holds a persisted cursor into it that a deletion could strand; each tolerates a
 * missing event (a rebuild simply sees fewer). Two are bounded by the owner's
 * window and are documented in the module README: a projection REBUILD reaches
 * back only as far as events still exist (the omnichannel rebuild window is 365
 * days, the events live about 120), and the sync horizon below.
 *
 * ## The replication horizon (ADR-0077)
 *
 * `/sync/pull` reads this table by `event_sequence` against each node's
 * `last_pull_sequence`, for the event types in `SYNC_REPLICABLE_EVENT_TYPES`
 * (EMPTY today, so the route runs no query). When that list is non-empty an
 * event of a listed type is kept while ANY active sync node of the tenant has
 * not yet pulled it (`last_pull_sequence < event_sequence`). The horizon is the
 * slowest active node's cursor; a node that stops pulling pins those events
 * until an operator marks it `inactive`. The list is a parameter, injected by
 * the composition root, because a module does not import another module's
 * domain code; the database floor does not know it (it is application policy).
 *
 * ## Tenants and legal holds
 *
 * Takes ONE tenant; the job iterates EVERY tenant, suspended or not. The legal
 * hold is read through the shared guard port, exactly as the other sweeps do,
 * before anything is deleted.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { recordAuditEvent } from "../../logging/application/audit-log";
import type { LegalHoldGuardPort } from "../../_shared/ports/legal-hold-guard-port";
import { DOMAIN_EVENTS_LIFECYCLE_KEY } from "../module";

/**
 * The age floor, in days. Identical to the `interval '120 days'` in `sql/993`
 * (both the policy and the trigger); `tests/domain-event-events-purge.test.ts`
 * pins the two together. It equals one delivery-retention window.
 */
export const EVENT_RETENTION_FLOOR_DAYS = 120;
export const EVENT_DEFAULT_RETENTION_DAYS = 120;
export const EVENT_PURGE_BATCH_LIMIT = 5000;

const MODULE_KEY = "domain_event_runtime";

export function resolveEventRetentionCutoff(
  now: Date,
  retentionDays: number
): Date {
  return new Date(
    now.getTime() -
      Math.max(retentionDays, EVENT_RETENTION_FLOOR_DAYS) * 24 * 60 * 60 * 1000
  );
}

export type PurgeSettledDomainEventsOptions = {
  /** Raised above the floor, never below it: a lower value is clamped. */
  retentionDays?: number;
  batchLimit?: number;
  now?: Date;
  correlationId?: string;
  /**
   * Event types a sync node may still pull (`SYNC_REPLICABLE_EVENT_TYPES`),
   * supplied by the composition root. Empty (the default) means no event is
   * held back for replication.
   */
  replicableEventTypes?: readonly string[];
};

export type PurgeSettledDomainEventsResult = {
  purgedRows: number;
  /** True when a legal hold stopped the tenant (nothing was deleted). */
  held: boolean;
};

type IdRow = { id: string };
type CountRow = { total: number };

export async function purgeSettledDomainEvents(
  sql: Bun.SQL,
  tenantId: string,
  legalHoldGuard: LegalHoldGuardPort,
  options: PurgeSettledDomainEventsOptions = {}
): Promise<PurgeSettledDomainEventsResult> {
  const now = options.now ?? new Date();
  const batchLimit = options.batchLimit ?? EVENT_PURGE_BATCH_LIMIT;
  const cutoff = resolveEventRetentionCutoff(
    now,
    options.retentionDays ?? EVENT_DEFAULT_RETENTION_DAYS
  );
  const replicable = [...(options.replicableEventTypes ?? [])];

  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      if (
        await legalHoldGuard.isDescriptorHeld(
          tx,
          tenantId,
          DOMAIN_EVENTS_LIFECYCLE_KEY
        )
      ) {
        return { purgedRows: 0, held: true };
      }

      const deleted = (await tx`
        DELETE FROM awcms_domain_events
        WHERE tenant_id = ${tenantId}
          AND id IN (
          SELECT e.id FROM awcms_domain_events e
          WHERE e.tenant_id = ${tenantId}
            AND e.recorded_at < ${cutoff}
            AND NOT EXISTS (
              SELECT 1 FROM awcms_domain_event_deliveries d
              WHERE d.tenant_id = e.tenant_id
                AND d.event_id = e.id
            )
            AND NOT (
              e.event_type = ANY(${tx.array(replicable, "text")})
              AND EXISTS (
                SELECT 1 FROM awcms_sync_nodes n
                WHERE n.tenant_id = e.tenant_id
                  AND n.status = 'active'
                  AND n.last_pull_sequence < e.event_sequence
              )
            )
          ORDER BY e.recorded_at ASC
          LIMIT ${batchLimit}
        )
        RETURNING id
      `) as IdRow[];

      if (deleted.length > 0) {
        await recordAuditEvent(tx, {
          tenantId,
          moduleKey: MODULE_KEY,
          action: "purge",
          resourceType: "domain_event",
          severity: "info",
          message: `Domain-event retention purge removed ${deleted.length} event(s).`,
          attributes: {
            purgedRows: deleted.length,
            cutoff: cutoff.toISOString(),
            ...(options.correlationId
              ? { correlationId: options.correlationId }
              : {})
          }
        });
      }

      return { purgedRows: deleted.length, held: false };
    },
    { workClass: "maintenance" }
  );
}

/**
 * What `purgeSettledDomainEvents` WOULD delete for one tenant, for `--dry-run`.
 * Same three predicates, restated rather than shared (this repo has no shared
 * SQL builder); `tests/domain-event-events-purge.test.ts` pins the two texts
 * against each other so a preview cannot drift from the delete. Counts
 * everything eligible, not one batch.
 */
export async function previewSettledDomainEvents(
  sql: Bun.SQL,
  tenantId: string,
  options: Pick<
    PurgeSettledDomainEventsOptions,
    "retentionDays" | "now" | "replicableEventTypes"
  > = {}
): Promise<number> {
  const cutoff = resolveEventRetentionCutoff(
    options.now ?? new Date(),
    options.retentionDays ?? EVENT_DEFAULT_RETENTION_DAYS
  );
  const replicable = [...(options.replicableEventTypes ?? [])];

  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const rows = (await tx`
        SELECT count(*)::int AS total
        FROM awcms_domain_events e
        WHERE e.tenant_id = ${tenantId}
          AND e.recorded_at < ${cutoff}
          AND NOT EXISTS (
            SELECT 1 FROM awcms_domain_event_deliveries d
            WHERE d.tenant_id = e.tenant_id
              AND d.event_id = e.id
          )
          AND NOT (
            e.event_type = ANY(${tx.array(replicable, "text")})
            AND EXISTS (
              SELECT 1 FROM awcms_sync_nodes n
              WHERE n.tenant_id = e.tenant_id
                AND n.status = 'active'
                AND n.last_pull_sequence < e.event_sequence
            )
          )
      `) as CountRow[];

      return rows[0]?.total ?? 0;
    },
    { workClass: "maintenance" }
  );
}
