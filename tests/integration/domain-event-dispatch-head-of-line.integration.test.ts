/**
 * The dispatcher's head-of-line selection and its per-pass probe against a real
 * PostgreSQL (Issues #1971 and #1968).
 *
 * `selectHeadOfLineDeliveries` was rewritten from `DISTINCT ON (order_key)` over
 * every pending row to a NOT EXISTS that stops after `limit` rows. What must not
 * change is WHICH deliveries it returns: per order key only the oldest pending
 * delivery, held back while it backs off, and never a later event of the same key.
 * The per-pass probe must not change which consumers run either: a paused consumer
 * is skipped, a consumer with a due delivery is drained, and a consumer that gains
 * work from an earlier handler of the same pass is still served.
 *
 * Skipped entirely unless `DATABASE_URL` is set (see harness.ts §Gating).
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setOutboundHold,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { appendDomainEvent } from "../../src/modules/domain-event-runtime/application/append-domain-event";
import {
  skipDeliveriesRecordedBefore,
  dispatchDomainEventsForTenant
} from "../../src/modules/domain-event-runtime/application/dispatch-domain-events";
import {
  registerDomainEventConsumerForTests,
  resetDomainEventConsumersForTests
} from "../../src/modules/domain-event-runtime/infrastructure/consumer-registry";
import {
  COMMENT_SUBMITTED_EVENT_TYPE,
  COMMENTS_EVENT_VERSION,
  SAMPLE_RECORDED_EVENT_TYPE,
  SAMPLE_RECORDED_EVENT_VERSION
} from "../../src/modules/domain-event-runtime/domain/event-type-registry";

const TENANT = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const CONSUMER = "test.head_of_line_consumer";

const suite = integrationEnabled ? describe : describe.skip;

suite("dispatcher head-of-line selection (Issues #1971, #1968)", () => {
  // order key -> the sequence numbers the handler saw, in call order.
  const seen = new Map<string, number[]>();
  const seenEventIds: string[] = [];

  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT}, 'head-of-line', 'Head Of Line')
    `;
    seen.clear();
    seenEventIds.length = 0;
    resetDomainEventConsumersForTests();
    registerDomainEventConsumerForTests({
      ownerModuleKey: "domain_event_runtime",
      name: CONSUMER,
      description: "head-of-line test consumer",
      eventTypes: [SAMPLE_RECORDED_EVENT_TYPE],
      eventVersions: [SAMPLE_RECORDED_EVENT_VERSION],
      maxAttempts: 3,
      handler: async (_tx, event) => {
        const payload = event.payload as { n: number };
        const list = seen.get(event.orderKey) ?? [];

        list.push(payload.n);
        seen.set(event.orderKey, list);
        seenEventIds.push(event.id);
      }
    });
  });

  afterEach(() => {
    resetDomainEventConsumersForTests();
  });

  async function publish(orderKey: string, n: number): Promise<void> {
    await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      appendDomainEvent(tx, TENANT, {
        eventType: SAMPLE_RECORDED_EVENT_TYPE,
        eventVersion: SAMPLE_RECORDED_EVENT_VERSION,
        aggregateType: "sample",
        aggregateId: crypto.randomUUID(),
        orderKey,
        producerModule: "domain_event_runtime",
        payload: { n }
      })
    );
  }

  /** The real consumers also receive a sample event; settle them so only the test consumers have work. */
  async function settleOtherConsumers(): Promise<void> {
    await getAdminSql()`
      UPDATE awcms_domain_event_deliveries
      SET status = 'delivered', delivered_at = now()
      WHERE tenant_id = ${TENANT} AND consumer_name NOT LIKE 'test.%'
    `;
  }

  async function passes(count: number): Promise<number> {
    let claimed = 0;

    for (let index = 0; index < count; index += 1) {
      claimed += (await dispatchDomainEventsForTenant(getRuntimeSql(), TENANT))
        .claimed;
    }

    return claimed;
  }

  test("each order key is delivered strictly in publication order, one head per key per pass", async () => {
    for (const [key, n] of [
      ["key:a", 1],
      ["key:b", 1],
      ["key:a", 2],
      ["key:b", 2],
      ["key:a", 3],
      ["key:b", 3]
    ] as const) {
      await publish(key, n);
    }
    await settleOtherConsumers();

    // A pass takes only the head of each key, so three passes drain three events per key.
    const first = await dispatchDomainEventsForTenant(getRuntimeSql(), TENANT);
    expect(first.claimed).toBe(2);
    expect(seen.get("key:a")).toEqual([1]);
    expect(seen.get("key:b")).toEqual([1]);

    expect(await passes(2)).toBe(4);
    expect(seen.get("key:a")).toEqual([1, 2, 3]);
    expect(seen.get("key:b")).toEqual([1, 2, 3]);
    expect(await passes(1)).toBe(0);
  });

  test("the release skips old deliveries of the named consumers only (Issue #2437)", async () => {
    await publish("key:a", 1);
    await settleOtherConsumers();
    const skip = (names: string[], before: Date) =>
      withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
        skipDeliveriesRecordedBefore(tx, TENANT, names, before)
      );
    const soon = new Date(Date.now() + 60_000);

    expect(await skip([CONSUMER], new Date(Date.now() - 60_000))).toBe(0);
    expect(await skip(["test.another_consumer"], soon)).toBe(0);
    expect(await skip([CONSUMER], soon)).toBe(1);
    expect(await passes(1)).toBe(0);
    expect(seen.size).toBe(0);

    // The statement of the restore drill runbook, section 8.
    await getAdminSql()`
      UPDATE awcms_domain_event_deliveries
      SET status = 'pending', next_attempt_at = now(), last_error_code = NULL,
          last_error_message = NULL, updated_at = now()
      WHERE tenant_id = ${TENANT} AND status = 'skipped'
        AND last_error_code = 'restore_hold'
    `;

    // The dispatcher compares the server's microsecond `now()` with a client
    // time cut to the millisecond: without a pause, a pass in the same
    // millisecond does not see the delivery as due yet.
    await Bun.sleep(5);
    expect(await passes(1)).toBe(1);
    expect(seen.get("key:a")).toEqual([1]);
  });

  test("an outbound hold leaves every delivery pending (Issue #2437)", async () => {
    await publish("key:a", 1);
    await settleOtherConsumers();
    await setOutboundHold(new Date().toISOString());

    try {
      expect(await passes(2)).toBe(0);
      expect(seen.size).toBe(0);
    } finally {
      await setOutboundHold(null);
    }

    expect(await passes(1)).toBe(1);
  });

  test("a head that is backing off stalls its own key and no other", async () => {
    await publish("key:a", 1);
    await publish("key:a", 2);
    await publish("key:b", 1);
    await settleOtherConsumers();

    await getAdminSql()`
      UPDATE awcms_domain_event_deliveries
      SET next_attempt_at = now() + interval '1 hour'
      WHERE tenant_id = ${TENANT} AND consumer_name = ${CONSUMER}
        AND order_key = 'key:a'
        AND event_sequence = (
          SELECT min(event_sequence) FROM awcms_domain_event_deliveries
          WHERE tenant_id = ${TENANT} AND consumer_name = ${CONSUMER} AND order_key = 'key:a'
        )
    `;

    expect(await passes(3)).toBe(1);
    expect(seen.get("key:a")).toBeUndefined();
    expect(seen.get("key:b")).toEqual([1]);

    await getAdminSql()`
      UPDATE awcms_domain_event_deliveries
      SET next_attempt_at = now() - interval '1 second'
      WHERE tenant_id = ${TENANT} AND consumer_name = ${CONSUMER}
        AND order_key = 'key:a' AND next_attempt_at IS NOT NULL
    `;

    expect(await passes(3)).toBe(2);
    expect(seen.get("key:a")).toEqual([1, 2]);
  });

  test("a first pass claims exactly the deliveries the DISTINCT ON head-of-line query selected, with random backoff and settled rows", async () => {
    for (let n = 0; n < 80; n += 1) {
      await publish(`key:${n % 9}`, n);
    }
    await settleOtherConsumers();

    // Deterministic noise: some deliveries are already settled, some back off
    // into the future, some are due in the past, the rest are due now (NULL).
    await getAdminSql().begin(async (tx) => {
      await tx`SELECT setseed(0.42)`;
      await tx`
        UPDATE awcms_domain_event_deliveries
        SET status = CASE WHEN random() < 0.15 THEN 'delivered' ELSE status END,
            next_attempt_at = CASE
              WHEN random() < 0.3 THEN now() + interval '1 hour'
              WHEN random() < 0.4 THEN now() - interval '1 hour'
              ELSE NULL
            END
        WHERE tenant_id = ${TENANT} AND consumer_name = ${CONSUMER}
      `;
    });

    const expected = (
      (await getAdminSql()`
        WITH head AS (
          SELECT DISTINCT ON (order_key) event_id, next_attempt_at
          FROM awcms_domain_event_deliveries
          WHERE tenant_id = ${TENANT} AND consumer_name = ${CONSUMER} AND status = 'pending'
          ORDER BY order_key, event_sequence ASC
        )
        SELECT event_id FROM head
        WHERE next_attempt_at IS NULL OR next_attempt_at <= now()
      `) as { event_id: string }[]
    )
      .map((row) => row.event_id)
      .sort();

    expect(expected.length).toBeGreaterThan(0);

    const pass = await dispatchDomainEventsForTenant(getRuntimeSql(), TENANT, {
      limit: 1000
    });

    expect(pass.claimed).toBe(expected.length);
    expect([...seenEventIds].sort()).toEqual(expected);
  });

  test("the pass claims at most the limit of due heads", async () => {
    for (let n = 0; n < 6; n += 1) {
      await publish(`key:${n}`, n);
    }
    await settleOtherConsumers();

    const pass = await dispatchDomainEventsForTenant(getRuntimeSql(), TENANT, {
      limit: 4
    });

    expect(pass.claimed).toBe(4);
    expect(seenEventIds).toHaveLength(4);
  });

  test("a paused consumer is skipped and not counted; an idle tenant claims nothing", async () => {
    const idle = await dispatchDomainEventsForTenant(getRuntimeSql(), TENANT);
    expect(idle.claimed).toBe(0);
    expect(idle.consumersProcessed).toBeGreaterThan(0);

    await publish("key:a", 1);
    await settleOtherConsumers();
    await getAdminSql()`
      INSERT INTO awcms_domain_event_consumer_state (tenant_id, consumer_name, is_paused)
      VALUES (${TENANT}, ${CONSUMER}, true)
    `;

    const paused = await dispatchDomainEventsForTenant(getRuntimeSql(), TENANT);
    expect(paused.claimed).toBe(0);
    expect(paused.consumersProcessed).toBe(idle.consumersProcessed - 1);
    expect(seen.size).toBe(0);

    await getAdminSql()`
      UPDATE awcms_domain_event_consumer_state SET is_paused = false
      WHERE tenant_id = ${TENANT} AND consumer_name = ${CONSUMER}
    `;

    const resumed = await dispatchDomainEventsForTenant(
      getRuntimeSql(),
      TENANT
    );
    expect(resumed.claimed).toBe(1);
    expect(resumed.consumersProcessed).toBe(idle.consumersProcessed);
  });

  test("a consumer that gains a delivery from an earlier handler of the same pass is still served in that pass", async () => {
    resetDomainEventConsumersForTests();

    const FIRST = "test.a_first_appender";
    const SECOND = "test.b_second_receiver";
    const received: string[] = [];

    registerDomainEventConsumerForTests({
      ownerModuleKey: "domain_event_runtime",
      name: FIRST,
      description: "appends a chained event",
      eventTypes: [SAMPLE_RECORDED_EVENT_TYPE],
      eventVersions: [SAMPLE_RECORDED_EVENT_VERSION],
      handler: async (tx, event, ctx) => {
        void event;

        await appendDomainEvent(tx, ctx.tenantId, {
          eventType: COMMENT_SUBMITTED_EVENT_TYPE,
          eventVersion: COMMENTS_EVENT_VERSION,
          aggregateType: "sample",
          aggregateId: crypto.randomUUID(),
          producerModule: "domain_event_runtime",
          payload: { chain: true }
        });
      }
    });
    registerDomainEventConsumerForTests({
      ownerModuleKey: "domain_event_runtime",
      name: SECOND,
      description: "receives the chained event",
      eventTypes: [COMMENT_SUBMITTED_EVENT_TYPE],
      eventVersions: [COMMENTS_EVENT_VERSION],
      handler: async (_tx, event) => {
        received.push(event.id);
      }
    });

    await publish("key:chain", 1);
    await settleOtherConsumers();

    const pass = await dispatchDomainEventsForTenant(getRuntimeSql(), TENANT);

    expect(pass.deadLettered).toBe(0);
    expect(received).toHaveLength(1);
  });
});
