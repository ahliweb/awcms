import {
  encodeKeysetCursor,
  keysetCursorCreatedAtSql
} from "../../_shared/keyset-pagination";
import {
  containsPattern,
  encodeSequenceCursor,
  withDirection,
  type DirectionalCursor,
  type PageDirection,
  type SequenceCursor
} from "../../_shared/keyset-search";
import {
  assertSearchWindow,
  withSearchStatementTimeout
} from "../../_shared/search-window";
import { redactEventPayloadForResponse } from "../domain/payload-redaction";

/**
 * Admin/API read surface for the outbox and delivery tables — every payload
 * leaving this file is redacted ("dead-letter inspection returns safe
 * metadata and redacted payload projections only", applied here to every
 * payload-carrying response, not only DLQ rows). Consumers' own `handler`s
 * never go through this file — they read the raw row directly in
 * `application/dispatch-domain-events.ts`, which is correct/necessary (a
 * handler needs real data to do its job).
 *
 * Optional filters below use the `(${value}::text IS NULL OR column =
 * ${value})` shape — a fully parameterized way to make a WHERE clause
 * conditional without building dynamic SQL text, so no query here needs
 * `sql.unsafe()`.
 */

export type DomainEventView = {
  id: string;
  eventSequence: number;
  eventType: string;
  eventVersion: string;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number | null;
  orderKey: string;
  correlationId: string | null;
  causationId: string | null;
  producerModule: string;
  schemaRef: string | null;
  payload: Record<string, unknown> | undefined;
  occurredAt: Date;
  recordedAt: Date;
};

type DomainEventRow = {
  id: string;
  event_sequence: string | number;
  event_type: string;
  event_version: string;
  aggregate_type: string;
  aggregate_id: string;
  aggregate_version: number | null;
  order_key: string;
  correlation_id: string | null;
  causation_id: string | null;
  producer_module: string;
  schema_ref: string | null;
  payload: Record<string, unknown>;
  occurred_at: Date;
  recorded_at: Date;
};

function toEventView(row: DomainEventRow): DomainEventView {
  return {
    id: row.id,
    eventSequence: Number(row.event_sequence),
    eventType: row.event_type,
    eventVersion: row.event_version,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    aggregateVersion: row.aggregate_version,
    orderKey: row.order_key,
    correlationId: row.correlation_id,
    causationId: row.causation_id,
    producerModule: row.producer_module,
    schemaRef: row.schema_ref,
    payload: redactEventPayloadForResponse(row.payload),
    occurredAt: row.occurred_at,
    recordedAt: row.recorded_at
  };
}

export type ListDomainEventsOptions = {
  eventType?: string;
  aggregateType?: string;
  aggregateId?: string;
  /**
   * Issue #1727 — search text, matched case-insensitively as a SUBSTRING of
   * the event type, aggregate type, aggregate id and producer module. NEVER the
   * payload: it is JSON (redacted only on the way out), and searching it would
   * turn a list filter into a scan of every payload and an oracle over values
   * the response itself masks (owner decision, 9 December 2026).
   */
  q?: string | null;
  /**
   * Issue #1966 — inclusive lower and upper bound on `recorded_at`. A search (`q`)
   * REQUIRES `recordedFrom` (`SearchWindowRequiredError` otherwise): the text match
   * cannot use an index, so it reads every row of the window and the window is the
   * only bound on that reading (`_shared/search-window.ts`). Without `q` both are
   * plain optional filters.
   */
  recordedFrom?: Date | null;
  recordedTo?: Date | null;
  limit?: number;
  /** Issue #1727 — position (an `event_sequence`) and direction of travel. */
  cursor?: SequenceCursor | null;
};

export type DomainEventsPage = {
  items: DomainEventView[];
  /** Opaque cursor for older events, or `null` when there are none. */
  nextCursor: string | null;
  /** Opaque cursor for newer events, or `null` on the first page. */
  prevCursor: string | null;
};

const DEFAULT_EVENTS_LIMIT = 100;
const MAX_EVENTS_LIMIT = 200;

/**
 * One keyset page of the outbox, newest `event_sequence` first.
 *
 * The position is the monotonic sequence, compared as a number — NOT
 * `recorded_at`/`occurred_at`: the sequence is the ordering the dispatcher
 * itself uses, and two events can share a timestamp. Fetches `limit + 1` so
 * "more" is proven rather than guessed (see `listAuditEventsPage`).
 */
export async function listDomainEventsPage(
  tx: Bun.SQL,
  tenantId: string,
  options: ListDomainEventsOptions = {}
): Promise<DomainEventsPage> {
  const limit = Math.min(
    Math.max(options.limit ?? DEFAULT_EVENTS_LIMIT, 1),
    MAX_EVENTS_LIMIT
  );
  const eventType = options.eventType ?? null;
  const aggregateType = options.aggregateType ?? null;
  const aggregateId = options.aggregateId ?? null;
  const pattern = containsPattern(options.q ?? null);
  const going = options.cursor?.direction === "before";
  const cursorSequence = options.cursor ? options.cursor.sequence : null;
  const recordedFrom = options.recordedFrom ?? null;
  const recordedTo = options.recordedTo ?? null;

  assertSearchWindow(pattern !== null, recordedFrom);

  const runPage = async () =>
    (await tx`
    SELECT id, event_sequence, event_type, event_version, aggregate_type, aggregate_id,
      aggregate_version, order_key, correlation_id, causation_id, producer_module, schema_ref,
      payload, occurred_at, recorded_at
    FROM awcms_domain_events
    WHERE tenant_id = ${tenantId}
      AND (${eventType}::text IS NULL OR event_type = ${eventType})
      AND (${aggregateType}::text IS NULL OR aggregate_type = ${aggregateType})
      AND (${aggregateId}::uuid IS NULL OR aggregate_id = ${aggregateId})
      AND (${recordedFrom}::timestamptz IS NULL OR recorded_at >= ${recordedFrom}::timestamptz)
      AND (${recordedTo}::timestamptz IS NULL OR recorded_at <= ${recordedTo}::timestamptz)
      AND (
        ${pattern}::text IS NULL
        OR event_type ILIKE ${pattern} ESCAPE '\\'
        OR aggregate_type ILIKE ${pattern} ESCAPE '\\'
        OR aggregate_id::text ILIKE ${pattern} ESCAPE '\\'
        OR producer_module ILIKE ${pattern} ESCAPE '\\'
      )
      AND (
        ${cursorSequence}::bigint IS NULL
        OR event_sequence ${tx.unsafe(going ? ">" : "<")} ${cursorSequence}::bigint
      )
    ORDER BY event_sequence ${tx.unsafe(going ? "ASC" : "DESC")}
    LIMIT ${limit + 1}
  `) as DomainEventRow[];

  // A search is bounded by its window AND by a short statement budget (Issue #1966).
  const fetched =
    pattern === null
      ? await runPage()
      : await withSearchStatementTimeout(tx, runPage);

  const hasMore = fetched.length > limit;
  const kept = hasMore ? fetched.slice(0, limit) : fetched;
  // Newest first, whichever way we travelled.
  const rows = going ? kept.reverse() : kept;
  const first = rows[0];
  const last = rows[rows.length - 1];
  const arrivedByCursor =
    options.cursor !== null && options.cursor !== undefined;
  const olderExists = going ? arrivedByCursor : hasMore;
  const newerExists = going ? hasMore : arrivedByCursor;

  return {
    items: rows.map(toEventView),
    nextCursor:
      olderExists && last ? encodeSequenceCursor(last.event_sequence) : null,
    prevCursor:
      newerExists && first
        ? withDirection("before", encodeSequenceCursor(first.event_sequence))
        : null
  };
}

export async function listDomainEvents(
  tx: Bun.SQL,
  tenantId: string,
  options: ListDomainEventsOptions = {}
): Promise<DomainEventView[]> {
  return (await listDomainEventsPage(tx, tenantId, options)).items;
}

export async function fetchDomainEventById(
  tx: Bun.SQL,
  tenantId: string,
  id: string
): Promise<DomainEventView | null> {
  const rows = (await tx`
    SELECT id, event_sequence, event_type, event_version, aggregate_type, aggregate_id,
      aggregate_version, order_key, correlation_id, causation_id, producer_module, schema_ref,
      payload, occurred_at, recorded_at
    FROM awcms_domain_events
    WHERE tenant_id = ${tenantId} AND id = ${id}
  `) as DomainEventRow[];

  const row = rows[0];
  return row ? toEventView(row) : null;
}

export type DomainEventDeliveryView = {
  id: string;
  eventId: string;
  eventType: string;
  eventVersion: string;
  orderKey: string;
  consumerName: string;
  status: string;
  attemptCount: number;
  maxAttempts: number;
  nextAttemptAt: Date | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastRetryClassification: string | null;
  deliveredAt: Date | null;
  deadLetterAt: Date | null;
  deadLetterReason: string | null;
  replayOfDeliveryId: string | null;
  correlationId: string | null;
  createdAt: Date;
  updatedAt: Date;
  event?: DomainEventView;
};

type DomainEventDeliveryRow = {
  id: string;
  event_id: string;
  event_type: string;
  event_version: string;
  order_key: string;
  consumer_name: string;
  status: string;
  attempt_count: number;
  max_attempts: number;
  next_attempt_at: Date | null;
  last_error_code: string | null;
  last_error_message: string | null;
  last_retry_classification: string | null;
  delivered_at: Date | null;
  dead_letter_at: Date | null;
  dead_letter_reason: string | null;
  replay_of_delivery_id: string | null;
  correlation_id: string | null;
  created_at: Date;
  updated_at: Date;
};

function toDeliveryView(row: DomainEventDeliveryRow): DomainEventDeliveryView {
  return {
    id: row.id,
    eventId: row.event_id,
    eventType: row.event_type,
    eventVersion: row.event_version,
    orderKey: row.order_key,
    consumerName: row.consumer_name,
    status: row.status,
    attemptCount: Number(row.attempt_count),
    maxAttempts: Number(row.max_attempts),
    nextAttemptAt: row.next_attempt_at,
    lastErrorCode: row.last_error_code,
    // Already redacted by `sanitizeErrorForLog`/`redactSecretsInText` at
    // write time (`application/dispatch-domain-events.ts`) — no further
    // masking needed here.
    lastErrorMessage: row.last_error_message,
    lastRetryClassification: row.last_retry_classification,
    deliveredAt: row.delivered_at,
    deadLetterAt: row.dead_letter_at,
    deadLetterReason: row.dead_letter_reason,
    replayOfDeliveryId: row.replay_of_delivery_id,
    correlationId: row.correlation_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export type ListDomainEventDeliveriesOptions = {
  status?: string;
  consumerName?: string;
  eventType?: string;
  /**
   * Issue #1727 — search text, matched case-insensitively as a SUBSTRING of
   * the consumer name, event type and status. Never the error text or the event
   * payload.
   */
  q?: string | null;
  limit?: number;
  /** Issue #1727 — `(created_at, id)` position and direction of travel. */
  cursor?: DirectionalCursor | null;
};

export type DomainEventDeliveriesPage = {
  items: DomainEventDeliveryView[];
  nextCursor: string | null;
  prevCursor: string | null;
};

/**
 * One keyset page of deliveries, newest first. Ordered `(created_at, id)` — the
 * previous `ORDER BY created_at` alone had no tiebreaker, so rows sharing an
 * instant could swap places between two reads and a cursor over it would skip.
 */
export async function listDomainEventDeliveriesPage(
  tx: Bun.SQL,
  tenantId: string,
  options: ListDomainEventDeliveriesOptions = {}
): Promise<DomainEventDeliveriesPage> {
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 200);
  const status = options.status ?? null;
  const consumerName = options.consumerName ?? null;
  const eventType = options.eventType ?? null;
  const pattern = containsPattern(options.q ?? null);
  const direction: PageDirection = options.cursor?.direction ?? "after";
  const going = direction === "before";
  const cursorCreatedAt = options.cursor
    ? options.cursor.cursor.createdAt
    : null;
  const cursorId = options.cursor ? options.cursor.cursor.id : null;

  const fetched = (await tx`
    SELECT id, event_id, event_type, event_version, order_key, consumer_name, status,
      attempt_count, max_attempts, next_attempt_at, last_error_code, last_error_message,
      last_retry_classification, delivered_at, dead_letter_at, dead_letter_reason,
      replay_of_delivery_id, correlation_id, created_at, updated_at,
      ${tx.unsafe(keysetCursorCreatedAtSql())} AS created_at_cursor
    FROM awcms_domain_event_deliveries
    WHERE tenant_id = ${tenantId}
      AND (${status}::text IS NULL OR status = ${status})
      AND (${consumerName}::text IS NULL OR consumer_name = ${consumerName})
      AND (${eventType}::text IS NULL OR event_type = ${eventType})
      AND (
        ${pattern}::text IS NULL
        OR consumer_name ILIKE ${pattern} ESCAPE '\\'
        OR event_type ILIKE ${pattern} ESCAPE '\\'
        OR status ILIKE ${pattern} ESCAPE '\\'
      )
      AND (
        ${cursorCreatedAt}::timestamptz IS NULL
        OR (created_at, id) ${tx.unsafe(going ? ">" : "<")} (${cursorCreatedAt}::timestamptz, ${cursorId}::uuid)
      )
    ORDER BY created_at ${tx.unsafe(going ? "ASC" : "DESC")}, id ${tx.unsafe(going ? "ASC" : "DESC")}
    LIMIT ${limit + 1}
  `) as Array<DomainEventDeliveryRow & { created_at_cursor: string }>;

  const hasMore = fetched.length > limit;
  const kept = hasMore ? fetched.slice(0, limit) : fetched;
  const rows = going ? kept.reverse() : kept;
  const first = rows[0];
  const last = rows[rows.length - 1];
  const arrivedByCursor =
    options.cursor !== null && options.cursor !== undefined;
  const olderExists = going ? arrivedByCursor : hasMore;
  const newerExists = going ? hasMore : arrivedByCursor;

  return {
    items: rows.map(toDeliveryView),
    nextCursor:
      olderExists && last
        ? encodeKeysetCursor(last.created_at_cursor, last.id)
        : null,
    prevCursor:
      newerExists && first
        ? withDirection(
            "before",
            encodeKeysetCursor(first.created_at_cursor, first.id)
          )
        : null
  };
}

export async function listDomainEventDeliveries(
  tx: Bun.SQL,
  tenantId: string,
  options: ListDomainEventDeliveriesOptions = {}
): Promise<DomainEventDeliveryView[]> {
  return (await listDomainEventDeliveriesPage(tx, tenantId, options)).items;
}

export async function fetchDomainEventDeliveryById(
  tx: Bun.SQL,
  tenantId: string,
  id: string
): Promise<DomainEventDeliveryView | null> {
  const rows = (await tx`
    SELECT id, event_id, event_type, event_version, order_key, consumer_name, status,
      attempt_count, max_attempts, next_attempt_at, last_error_code, last_error_message,
      last_retry_classification, delivered_at, dead_letter_at, dead_letter_reason,
      replay_of_delivery_id, correlation_id, created_at, updated_at
    FROM awcms_domain_event_deliveries
    WHERE tenant_id = ${tenantId} AND id = ${id}
  `) as DomainEventDeliveryRow[];

  const row = rows[0];
  if (!row) return null;

  const view = toDeliveryView(row);
  const event = await fetchDomainEventById(tx, tenantId, row.event_id);

  return { ...view, event: event ?? undefined };
}
