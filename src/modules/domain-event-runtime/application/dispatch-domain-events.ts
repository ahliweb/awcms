import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import { readOutboundHold } from "../../../lib/database/outbound-hold";
import { sanitizeErrorForLog } from "../../../lib/logging/error-sanitizer";
import { toPersistableErrorMessage } from "../domain/persisted-error";
import { log } from "../../../lib/logging/logger";
import {
  recordCounter,
  recordGauge
} from "../../../lib/observability/metrics-port";
import { recordAuditEvent } from "../../logging/application/audit-log";
import type {
  DomainEventConsumerDefinition,
  DomainEventForHandler
} from "../domain/consumer-types";
import { evaluateDomainEventDeliveryRetry } from "../domain/delivery-retry";
import {
  consumerInPartition,
  type DomainEventConsumerPartition
} from "../domain/consumer-partition";
import {
  listDomainEventConsumers,
  listDomainEventConsumersForPartition
} from "../infrastructure/consumer-registry";

/**
 * The dispatcher ("claim/dispatch/finalize using the shared worker runner,
 * locks, batching, timeouts, cancellation, metrics, and safe logging"). The
 * shared-worker-runner wiring itself (advisory lock, timeout,
 * SIGTERM/SIGINT cancellation, JSON telemetry, `--dry-run`) lives in
 * `scripts/domain-events-dispatch.ts`, which calls
 * `dispatchDomainEventsForTenant` per active tenant via
 * `iterateTenantsInBatches` — this file is the pure claim/execute/finalize
 * logic, independently callable (and independently tested) without
 * `runJob`.
 *
 * Execution model — deliberately DIFFERENT from the lease-based 3-phase
 * CLAIM (short tx, flip to a transient status) / CALL (outside any
 * transaction) / FINALIZE (short tx) shape a provider-backed outbox uses:
 * those three exist BECAUSE their CALL phase makes a real external network
 * call, which ADR-0006 forbids running inside a DB transaction. This
 * module's reference consumers (`infrastructure/consumer-registry.ts`) are
 * same-process, DB-only handlers with NO external I/O — so the safer,
 * simpler, and MORE atomic design here runs claim-check + handler +
 * finalize-on-success in ONE transaction (`processOneDelivery` below): a
 * crash mid-handler rolls the WHOLE transaction back automatically
 * (Postgres tears down the connection's uncommitted work on disconnect),
 * which returns the delivery row to `pending` with NO explicit
 * lease/stale-claim state ever durably observed — this is what makes
 * crash/restart recovery correct-by-construction rather than
 * lease-timeout-based, and is exactly why
 * `awcms_domain_event_deliveries.status` (migration 009) has no transient
 * "claimed" value. A future out-of-transaction/broker-backed consumer
 * (`infrastructure/broker-adapter-port.ts`) would need the lease-based
 * shape back — not built speculatively here.
 *
 * Ordering ("ordering per declared aggregate/order key is tested; unrelated
 * keys can progress independently"): `selectHeadOfLineDeliveries` picks,
 * PER order_key, only the single oldest (`event_sequence` — the strictly
 * monotonic outbox insertion counter, migration 009) pending delivery for a
 * given consumer: a pending delivery with no earlier pending delivery of the
 * same order key (a NOT EXISTS, Issue #1971), BEFORE the `next_attempt_at`
 * (backoff) filter is applied to it. This ordering matters: if the
 * head-of-line row is still backing off, it is excluded from THIS pass's
 * results, and — because only the head of a key can qualify — no LATER event
 * for that SAME order_key can be selected either, correctly stalling that one
 * order_key without blocking any other (unrelated) order_key's progress.
 */

export type ProcessDeliveryOutcome =
  "delivered" | "retried" | "dead_letter" | "skipped" | "not_claimed";

type HeadOfLineCandidate = {
  id: string;
  attemptCount: number;
};

type ConsumerPassState = {
  isPaused: boolean;
  hasDue: boolean;
};

/**
 * ONE transaction per tenant per pass (Issue #1968) answers, for every consumer
 * of the partition, whether it is paused and whether it has a DUE pending
 * delivery. The probe reads the first pending delivery in
 * `(next_attempt_at NULLS FIRST)` order from the partial index
 * `awcms_domain_event_deliveries_pending_due_idx` (sql/983): that row is the
 * earliest due time of the consumer, so a due delivery exists exactly when it is
 * NULL (due now) or not after `now`. An idle tenant therefore costs one
 * transaction per pass instead of two per consumer; only a consumer that has a
 * due delivery goes on to `selectHeadOfLineDeliveries`.
 */
async function readConsumerPassStates(
  sql: Bun.SQL,
  tenantId: string,
  consumerNames: readonly string[],
  now: Date
): Promise<Map<string, ConsumerPassState>> {
  if (consumerNames.length === 0) {
    return new Map();
  }

  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      // Under the outbound hold of a restore (Issue #2437) every consumer
      // counts as paused: the restored deliveries stay pending.
      if ((await readOutboundHold(tx)).held) {
        return new Map(
          consumerNames.map((name) => [name, { isPaused: true, hasDue: false }])
        );
      }

      const rows = (await tx`
        SELECT c.name AS consumer_name,
               COALESCE(s.is_paused, false) AS is_paused,
               COALESCE(h.present AND (h.next_attempt_at IS NULL OR h.next_attempt_at <= ${now}), false) AS has_due
        FROM unnest(${tx.array([...consumerNames], "text")}::text[]) AS c(name)
        LEFT JOIN awcms_domain_event_consumer_state s
          ON s.tenant_id = ${tenantId} AND s.consumer_name = c.name
        LEFT JOIN LATERAL (
          SELECT true AS present, d.next_attempt_at
          FROM awcms_domain_event_deliveries d
          WHERE d.tenant_id = ${tenantId} AND d.consumer_name = c.name AND d.status = 'pending'
          ORDER BY d.next_attempt_at NULLS FIRST
          LIMIT 1
        ) h ON true
      `) as { consumer_name: string; is_paused: boolean; has_due: boolean }[];

      return new Map(
        rows.map((row) => [
          row.consumer_name,
          { isPaused: row.is_paused, hasDue: row.has_due }
        ])
      );
    },
    { workClass: "background_sync" }
  );
}

async function selectHeadOfLineDeliveries(
  sql: Bun.SQL,
  tenantId: string,
  consumerName: string,
  now: Date,
  limit: number
): Promise<HeadOfLineCandidate[]> {
  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      // Head of line = the pending delivery of an order key with no EARLIER
      // pending delivery for the same key (event_sequence, then id as the tie
      // break so exactly one row per key qualifies). Written as NOT EXISTS over
      // `awcms_domain_event_deliveries_dispatch_idx` and ordered by the due time
      // (`awcms_domain_event_deliveries_pending_due_idx`, sql/983), so the scan
      // stops after `limit` rows however large the backlog is (Issue #1971).
      const rows = (await tx`
        SELECT d.id, d.attempt_count
        FROM awcms_domain_event_deliveries d
        WHERE d.tenant_id = ${tenantId} AND d.consumer_name = ${consumerName} AND d.status = 'pending'
          AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= ${now})
          AND NOT EXISTS (
            SELECT 1
            FROM awcms_domain_event_deliveries p
            WHERE p.tenant_id = d.tenant_id AND p.consumer_name = d.consumer_name
              AND p.status = 'pending' AND p.order_key = d.order_key
              AND p.event_sequence <= d.event_sequence
              AND (p.event_sequence, p.id) < (d.event_sequence, d.id)
          )
        ORDER BY d.next_attempt_at NULLS FIRST, d.id
        LIMIT ${limit}
      `) as { id: string; attempt_count: string | number }[];

      return rows.map((row) => ({
        id: row.id,
        attemptCount: Number(row.attempt_count)
      }));
    },
    { workClass: "background_sync" }
  );
}

type ClaimedDeliveryRow = {
  id: string;
  event_id: string;
  event_type: string;
  event_version: string;
  order_key: string;
  attempt_count: string | number;
  max_attempts: string | number;
  correlation_id: string | null;
  aggregate_type: string;
  aggregate_id: string;
  event_correlation_id: string | null;
  causation_id: string | null;
  producer_module: string;
  event_sequence: string | number;
  payload: Record<string, unknown>;
  occurred_at: Date;
  recorded_at: Date;
};

async function recordDeliveryFailure(
  sql: Bun.SQL,
  tenantId: string,
  consumerDef: DomainEventConsumerDefinition,
  candidate: HeadOfLineCandidate,
  error: unknown,
  now: Date,
  correlationId: string
): Promise<"retried" | "dead_letter" | "superseded"> {
  return withTenantOrThrow(
    sql,
    tenantId,
    async (tx) => {
      const rows = (await tx`
        SELECT id, attempt_count, max_attempts
        FROM awcms_domain_event_deliveries
        WHERE tenant_id = ${tenantId} AND id = ${candidate.id} AND status = 'pending'
        FOR UPDATE
      `) as {
        id: string;
        attempt_count: string | number;
        max_attempts: string | number;
      }[];

      const row = rows[0];

      if (!row) {
        // A concurrent dispatcher already resolved this delivery (claimed,
        // succeeded or failed differently) between our own transaction's
        // rollback and this call — nothing to record, not a bug.
        return "superseded" as const;
      }

      const newAttemptCount = Number(row.attempt_count) + 1;
      const maxAttempts = Number(row.max_attempts);
      const safeError = sanitizeErrorForLog(error);
      safeError.message = toPersistableErrorMessage(safeError.message);
      const evaluation = evaluateDomainEventDeliveryRetry(
        error,
        newAttemptCount,
        maxAttempts,
        now
      );

      if (evaluation.eligible) {
        await tx`
          UPDATE awcms_domain_event_deliveries
          SET attempt_count = ${newAttemptCount}, next_attempt_at = ${evaluation.nextAttemptAt},
              last_error_code = ${safeError.name}, last_error_message = ${safeError.message},
              last_retry_classification = ${evaluation.classification}, updated_at = now()
          WHERE tenant_id = ${tenantId} AND id = ${candidate.id}
        `;

        return "retried" as const;
      }

      await tx`
        UPDATE awcms_domain_event_deliveries
        SET status = 'dead_letter', attempt_count = ${newAttemptCount}, dead_letter_at = now(),
            dead_letter_reason = ${safeError.message}, last_error_code = ${safeError.name},
            last_error_message = ${safeError.message}, last_retry_classification = ${evaluation.classification},
            updated_at = now()
        WHERE tenant_id = ${tenantId} AND id = ${candidate.id}
      `;

      await recordAuditEvent(tx, {
        tenantId,
        moduleKey: "domain_event_runtime",
        action: "domain_event_runtime.delivery.dead_lettered",
        resourceType: "domain_event_delivery",
        resourceId: candidate.id,
        severity: "critical",
        message: `Domain event delivery dead-lettered for consumer "${consumerDef.name}" after ${newAttemptCount} attempt(s).`,
        attributes: {
          consumerName: consumerDef.name,
          errorCode: safeError.name,
          attemptCount: newAttemptCount
        },
        correlationId
      });

      return "dead_letter" as const;
    },
    { workClass: "background_sync" }
  );
}

async function processOneDelivery(
  sql: Bun.SQL,
  tenantId: string,
  consumerDef: DomainEventConsumerDefinition,
  candidate: HeadOfLineCandidate,
  now: Date,
  fallbackCorrelationId: string
): Promise<ProcessDeliveryOutcome> {
  try {
    const outcome = await withTenantOrThrow(
      sql,
      tenantId,
      async (tx) => {
        const rows = (await tx`
          SELECT d.id, d.event_id, d.event_type, d.event_version, d.order_key,
                 d.attempt_count, d.max_attempts, d.correlation_id,
                 e.aggregate_type, e.aggregate_id, e.correlation_id AS event_correlation_id,
                 e.causation_id, e.producer_module, e.event_sequence::text AS event_sequence,
                 e.payload, e.occurred_at, e.recorded_at
          FROM awcms_domain_event_deliveries d
          JOIN awcms_domain_events e ON e.id = d.event_id
          WHERE d.tenant_id = ${tenantId} AND d.id = ${candidate.id}
            AND d.status = 'pending' AND d.attempt_count = ${candidate.attemptCount}
          FOR UPDATE OF d
        `) as ClaimedDeliveryRow[];

        const row = rows[0];

        if (!row) {
          return "not_claimed" as const;
        }

        if (!consumerDef.eventVersions.includes(row.event_version)) {
          await tx`
            UPDATE awcms_domain_event_deliveries
            SET status = 'skipped', updated_at = now(),
                last_error_code = 'unsupported_event_version',
                last_error_message = ${`Consumer "${consumerDef.name}" does not support event version "${row.event_version}".`}
            WHERE tenant_id = ${tenantId} AND id = ${candidate.id}
          `;

          return "skipped" as const;
        }

        const event: DomainEventForHandler = {
          id: row.event_id,
          eventType: row.event_type,
          eventVersion: row.event_version,
          aggregateType: row.aggregate_type,
          aggregateId: row.aggregate_id,
          orderKey: row.order_key,
          correlationId: row.event_correlation_id,
          causationId: row.causation_id,
          producerModule: row.producer_module,
          eventSequence: String(row.event_sequence),
          payload: row.payload,
          occurredAt: row.occurred_at,
          recordedAt: row.recorded_at
        };

        await consumerDef.handler(tx, event, {
          tenantId,
          correlationId: row.correlation_id ?? fallbackCorrelationId
        });

        await tx`
          UPDATE awcms_domain_event_deliveries
          SET status = 'delivered', delivered_at = now(), updated_at = now(),
              last_error_code = NULL, last_error_message = NULL, last_retry_classification = NULL
          WHERE tenant_id = ${tenantId} AND id = ${candidate.id}
        `;

        return "delivered" as const;
      },
      { workClass: "background_sync" }
    );

    return outcome;
  } catch (error) {
    const failureOutcome = await recordDeliveryFailure(
      sql,
      tenantId,
      consumerDef,
      candidate,
      error,
      now,
      fallbackCorrelationId
    );

    return failureOutcome === "superseded" ? "not_claimed" : failureOutcome;
  }
}

export type DispatchDomainEventsOptions = {
  limit?: number;
  now?: Date;
  correlationId?: string;
  /**
   * Which consumers this pass drains (Issue #1869). Defaults to `"ring_free"`,
   * the consumers that need no e-mail recipient-hash ring: a caller that forgets
   * the option skips the e-mail-enqueuing consumers, it does not run them in a
   * process that may hold no ring (an enqueue without a ring queues nothing and
   * its caller reads that as "handled"). `"email_ring"` is for the one job whose
   * environment holds the ring; `"all"` is for a test or tool that holds it too.
   * Every state is per (tenant, consumer name), so the two job partitions never
   * share a row, a pause flag or an ordering key.
   */
  partition?: DomainEventConsumerPartition;
};

export type DispatchDomainEventsResult = {
  consumersProcessed: number;
  claimed: number;
  delivered: number;
  retried: number;
  deadLettered: number;
  skipped: number;
};

/** `runPassForTenant`-compatible: returns `{ count }` for `iterateTenantsInBatches` (`src/lib/jobs/batching.ts`) — `count` is the total number of deliveries this pass claimed, i.e. "did work happen" for the bounded-pass-loop's stopping condition. */
export type DispatchDomainEventsPassResult = DispatchDomainEventsResult & {
  count: number;
};

/**
 * Dispatches at most `limit` (default 25) DUE deliveries PER registered
 * consumer for one tenant. Safe to call repeatedly/concurrently — every
 * claim is an atomic, optimistically-guarded transaction (see this file's
 * doc comment). Call in a loop (the CLI script does, via
 * `runBoundedBatches`) to drain a larger backlog.
 */
export async function dispatchDomainEventsForTenant(
  sql: Bun.SQL,
  tenantId: string,
  options: DispatchDomainEventsOptions = {}
): Promise<DispatchDomainEventsPassResult> {
  const now = options.now ?? new Date();
  const limit = options.limit ?? 25;
  const correlationId = options.correlationId ?? crypto.randomUUID();

  const result: DispatchDomainEventsResult = {
    consumersProcessed: 0,
    claimed: 0,
    delivered: 0,
    retried: 0,
    deadLettered: 0,
    skipped: 0
  };

  const consumers = listDomainEventConsumersForPartition(
    options.partition ?? "ring_free"
  );
  const passStates = await readConsumerPassStates(
    sql,
    tenantId,
    consumers.map((consumer) => consumer.name),
    now
  );

  for (const consumer of consumers) {
    if (passStates.get(consumer.name)?.isPaused ?? false) {
      continue;
    }

    result.consumersProcessed += 1;

    // The probe ran before any handler of this pass. Once a handler has run
    // (`claimed > 0`) it may have appended events with deliveries for a LATER
    // consumer, which the pre-pass probe cannot know about, so such a consumer
    // is always selected (the pre-#1968 behaviour).
    if (
      result.claimed === 0 &&
      !(passStates.get(consumer.name)?.hasDue ?? false)
    ) {
      continue;
    }

    const candidates = await selectHeadOfLineDeliveries(
      sql,
      tenantId,
      consumer.name,
      now,
      limit
    );

    for (const candidate of candidates) {
      const outcome = await processOneDelivery(
        sql,
        tenantId,
        consumer,
        candidate,
        now,
        correlationId
      );

      if (outcome === "not_claimed") {
        continue;
      }

      result.claimed += 1;

      if (outcome === "delivered") result.delivered += 1;
      else if (outcome === "retried") result.retried += 1;
      else if (outcome === "dead_letter") result.deadLettered += 1;
      else if (outcome === "skipped") result.skipped += 1;

      recordCounter("domain_event_dispatch_total", {
        consumerName: consumer.name,
        outcome
      });
    }
  }

  log("info", "domain_event_runtime.dispatch.pass_completed", {
    correlationId,
    tenantId,
    moduleKey: "domain_event_runtime",
    ...result
  });

  return { ...result, count: result.claimed };
}

/**
 * Backlog/lag gauges ("observability for outbox lag, oldest pending age,
 * dispatch outcome, retry rate, consumer lag/checkpoint, and DLQ count with
 * low-cardinality labels"). `consumerName` is safe as a label — it is
 * always one of the small, fixed, code-declared descriptor `domainEventConsumers`
 * entries, never tenant/request input. Called by
 * `scripts/domain-events-dispatch.ts` once per tenant per run, independent
 * of whether any deliveries were claimed THIS pass, so the gauge reflects
 * current STATE (lag), not just this run's activity — "dispatch
 * outcome"/"retry rate" are covered separately by the
 * `domain_event_dispatch_total` counter recorded in
 * `dispatchDomainEventsForTenant` above.
 */
export type DomainEventBacklogRow = {
  consumer_name: string;
  status: string;
  row_count: number;
  oldest_age_seconds: number;
};

/**
 * Issue #1412: the gauges are set from a cross-tenant AGGREGATE. Recording per
 * tenant (the original shape) let whichever tenant ran last overwrite every
 * other tenant's lag, so a stuck tenant in the middle of the loop was invisible.
 * Counts add up and the oldest age is the maximum, per (consumer, status).
 */
export type DomainEventBacklogAggregate = Map<
  string,
  { consumerName: string; status: string; count: number; oldestAge: number }
>;

export function foldDomainEventBacklogRows(
  aggregate: DomainEventBacklogAggregate,
  rows: readonly DomainEventBacklogRow[]
): void {
  for (const row of rows) {
    const key = `${row.consumer_name}\u0000${row.status}`;
    const existing = aggregate.get(key);

    aggregate.set(key, {
      consumerName: row.consumer_name,
      status: row.status,
      count: (existing?.count ?? 0) + row.row_count,
      oldestAge: Math.max(existing?.oldestAge ?? 0, row.oldest_age_seconds)
    });
  }
}

export function flushDomainEventBacklogGauges(
  aggregate: DomainEventBacklogAggregate
): void {
  for (const entry of aggregate.values()) {
    recordGauge("domain_event_delivery_backlog", entry.count, {
      consumerName: entry.consumerName,
      status: entry.status
    });

    if (entry.status === "pending") {
      recordGauge(
        "domain_event_delivery_oldest_pending_seconds",
        entry.oldestAge,
        { consumerName: entry.consumerName }
      );
    }
  }
}

/** Single-tenant convenience: collect and record in one call (kept for callers that visit one tenant). */
export async function recordDomainEventBacklogGauges(
  sql: Bun.SQL,
  tenantId: string,
  aggregate?: DomainEventBacklogAggregate
): Promise<void> {
  const target: DomainEventBacklogAggregate = aggregate ?? new Map();

  foldDomainEventBacklogRows(
    target,
    await collectDomainEventBacklogRows(sql, tenantId)
  );

  if (aggregate === undefined) {
    flushDomainEventBacklogGauges(target);
  }
}

/**
 * The backlog rows a dispatcher job REPORTS (Issue #1869, audit M-3 of #1897).
 * The ring-free job reports EVERY consumer's backlog and oldest-pending age: the
 * gauges are read from the database, idempotent, and the ring-free job is the one
 * that is always scheduled, so a deployment that never scheduled
 * `domain-events:dispatch-email` still sees the marked consumer's deliveries
 * piling up (`domain_event_delivery_oldest_pending_seconds`) instead of a stall
 * with no signal. The e-mail job reports its own consumers only; the two write the
 * same values for those, so the order they run in does not matter.
 */
export function filterBacklogRowsByPartition(
  rows: readonly DomainEventBacklogRow[],
  partition: DomainEventConsumerPartition
): DomainEventBacklogRow[] {
  if (partition === "all" || partition === "ring_free") return [...rows];

  const declared = new Map(
    listDomainEventConsumers().map((consumer) => [consumer.name, consumer])
  );

  return rows.filter((row) => {
    const consumer = declared.get(row.consumer_name);

    return (
      consumer !== undefined && consumerInPartition(consumer, "email_ring")
    );
  });
}

export async function collectDomainEventBacklogRows(
  sql: Bun.SQL,
  tenantId: string
): Promise<DomainEventBacklogRow[]> {
  const rows = await withTenantOrThrow(
    sql,
    tenantId,
    (tx) => tx`
      SELECT consumer_name, status, count(*)::int AS row_count,
        COALESCE(EXTRACT(EPOCH FROM (now() - min(created_at))), 0)::int AS oldest_age_seconds
      FROM awcms_domain_event_deliveries
      WHERE tenant_id = ${tenantId} AND status IN ('pending', 'dead_letter')
      GROUP BY consumer_name, status
    `,
    { workClass: "background_sync" }
  );

  return rows as DomainEventBacklogRow[];
}

/**
 * For `outbound:release` after a restore (Issue #2437): the restored deliveries
 * of the consumers that queue mail are skipped, so that an old event does not
 * queue a new message. Other consumers keep their deliveries.
 */
export async function skipMailDeliveriesRecordedBefore(
  tx: Bun.SQL,
  tenantId: string,
  before: Date
): Promise<number> {
  const names = listDomainEventConsumersForPartition("email_ring").map(
    (consumer) => consumer.name
  );

  if (names.length === 0) return 0;

  const rows = (await tx`
    UPDATE awcms_domain_event_deliveries
    SET status = 'skipped', updated_at = now(),
        last_error_code = 'restore_hold',
        last_error_message = 'Cancelled at the release of the outbound hold of a restore.'
    WHERE tenant_id = ${tenantId}
      AND status = 'pending'
      AND consumer_name = ANY (${tx.array(names, "text")}::text[])
      AND created_at < ${before}
    RETURNING id
  `) as { id: string }[];

  return rows.length;
}
