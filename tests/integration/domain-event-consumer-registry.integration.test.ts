/**
 * Descriptor-declared consumers end to end against a real PostgreSQL
 * (ADR-0134, Issue #918): publish -> fan-out -> dispatch -> effect ledger, and
 * the redelivery case the registry's wrapper exists for.
 *
 * Proves what a unit test cannot: that moving the three consumers into their
 * modules' descriptors changed neither their names (the effect ledger and the
 * delivery rows are keyed by them) nor their at-most-once effect under a
 * redelivered event.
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
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { runDomainEventsDispatch } from "../../scripts/domain-events-dispatch";
import {
  resetMetricsPortForTests,
  setMetricsPort
} from "../../src/lib/observability/metrics-port";
import { isEmailRecipientRingAvailable } from "../../src/modules/email/domain/email-recipient-hash";
import { installEmailRecipientRingFromEnv } from "../../src/modules/email/domain/email-recipient-ring-env";
import {
  forbiddenEmailRecipientRingSource,
  installEmailRecipientRingSource
} from "../../src/modules/email/domain/email-recipient-ring-source";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { appendDomainEvent } from "../../src/modules/domain-event-runtime/application/append-domain-event";
import { dispatchDomainEventsForTenant } from "../../src/modules/domain-event-runtime/application/dispatch-domain-events";
import {
  registerDomainEventConsumerForTests,
  resetDomainEventConsumersForTests
} from "../../src/modules/domain-event-runtime/infrastructure/consumer-registry";
import {
  SAMPLE_RECORDED_EVENT_TYPE,
  SAMPLE_RECORDED_EVENT_VERSION
} from "../../src/modules/domain-event-runtime/domain/event-type-registry";
import { getProjectionMetrics } from "../../src/modules/reporting/application/projection-metric-store";
import {
  EVENT_ACTIVITY_METRIC_KEYS,
  EVENT_ACTIVITY_SUMMARY_PROJECTION_KEY
} from "../../src/modules/reporting/domain/projection-keys";

const TENANT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const NAMES = [
  "domain_event_runtime.activity_rollup_projector",
  "logging.sample_event_audit_projector",
  "reporting.event_activity_projector"
];

const suite = integrationEnabled ? describe : describe.skip;

async function effectNames(): Promise<string[]> {
  const rows = (await getAdminSql()`
    SELECT consumer_name FROM awcms_domain_event_consumer_effects
    WHERE tenant_id = ${TENANT} ORDER BY consumer_name
  `) as { consumer_name: string }[];

  return rows.map((row) => row.consumer_name);
}

async function sampleMetric(): Promise<number> {
  const metrics = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
    getProjectionMetrics(tx, TENANT, EVENT_ACTIVITY_SUMMARY_PROJECTION_KEY)
  );

  return metrics[EVENT_ACTIVITY_METRIC_KEYS.sampleRecordedCount] ?? 0;
}

suite("descriptor-declared domain-event consumers (ADR-0134)", () => {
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
      VALUES (${TENANT}, 'consumer-reg', 'Consumer Registry')
    `;
  });

  test("a published event fans out to all three declared consumers under their unchanged names, and each runs once", async () => {
    const appended = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      appendDomainEvent(tx, TENANT, {
        eventType: SAMPLE_RECORDED_EVENT_TYPE,
        eventVersion: SAMPLE_RECORDED_EVENT_VERSION,
        aggregateType: "sample",
        aggregateId: crypto.randomUUID(),
        producerModule: "domain_event_runtime",
        payload: { note: "registry" }
      })
    );
    expect(appended.deliveriesCreated).toBe(3);

    const pass = await dispatchDomainEventsForTenant(getRuntimeSql(), TENANT);
    expect(pass.delivered).toBe(3);
    expect(pass.deadLettered).toBe(0);
    expect(await effectNames()).toEqual(NAMES);
    expect(await sampleMetric()).toBe(1);

    const [rollup] = (await getAdminSql()`
      SELECT event_count FROM awcms_domain_event_activity_daily
      WHERE tenant_id = ${TENANT}
    `) as { event_count: number }[];
    expect(Number(rollup!.event_count)).toBe(1);
  });

  test("a redelivered event does not run any effect twice", async () => {
    await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      appendDomainEvent(tx, TENANT, {
        eventType: SAMPLE_RECORDED_EVENT_TYPE,
        eventVersion: SAMPLE_RECORDED_EVENT_VERSION,
        aggregateType: "sample",
        aggregateId: crypto.randomUUID(),
        producerModule: "domain_event_runtime",
        payload: { note: "redelivery" }
      })
    );
    await dispatchDomainEventsForTenant(getRuntimeSql(), TENANT);

    // The crash-after-handler-before-finalize case: delivery back to pending,
    // effect markers still committed.
    await getAdminSql()`
      UPDATE awcms_domain_event_deliveries
      SET status = 'pending', next_attempt_at = now() - interval '1 second'
      WHERE tenant_id = ${TENANT}
    `;
    const second = await dispatchDomainEventsForTenant(getRuntimeSql(), TENANT);

    expect(second.delivered).toBe(3);
    expect(await effectNames()).toEqual(NAMES);
    expect(await sampleMetric()).toBe(1);

    const [rollup] = (await getAdminSql()`
      SELECT event_count FROM awcms_domain_event_activity_daily
      WHERE tenant_id = ${TENANT}
    `) as { event_count: number }[];
    expect(Number(rollup!.event_count)).toBe(1);
  });

  // Issue #1869: the dispatcher is two jobs over two disjoint consumer sets, split
  // by the descriptor marker `requiresEmailRing`. A marked test consumer stands in
  // for hr_workforce's settler; its handler counts invocations per event.
  describe("the partitioned dispatcher (Issue #1869)", () => {
    const MARKED = "test.requires_email_ring_consumer";
    const seen = new Map<string, number>();

    beforeEach(() => {
      seen.clear();
      resetDomainEventConsumersForTests();
      registerDomainEventConsumerForTests({
        ownerModuleKey: "domain_event_runtime",
        name: MARKED,
        description: "marked test consumer",
        eventTypes: [SAMPLE_RECORDED_EVENT_TYPE],
        eventVersions: [SAMPLE_RECORDED_EVENT_VERSION],
        maxAttempts: 3,
        requiresEmailRing: true,
        handler: async (_tx, event) => {
          seen.set(event.id, (seen.get(event.id) ?? 0) + 1);
        }
      });
    });

    afterEach(() => {
      resetDomainEventConsumersForTests();
    });

    async function publish(count: number): Promise<void> {
      for (let index = 0; index < count; index += 1) {
        const appended = await withTenantOrThrow(
          getRuntimeSql(),
          TENANT,
          (tx) =>
            appendDomainEvent(tx, TENANT, {
              eventType: SAMPLE_RECORDED_EVENT_TYPE,
              eventVersion: SAMPLE_RECORDED_EVENT_VERSION,
              aggregateType: "sample",
              aggregateId: crypto.randomUUID(),
              producerModule: "domain_event_runtime",
              payload: { note: `partition-${index}` }
            })
        );

        expect(appended.deliveriesCreated).toBe(4);
      }
    }

    async function statusOf(consumer: string): Promise<Record<string, number>> {
      const rows = (await getAdminSql()`
        SELECT status, count(*)::int AS n FROM awcms_domain_event_deliveries
        WHERE tenant_id = ${TENANT} AND consumer_name = ${consumer}
        GROUP BY status
      `) as { status: string; n: number }[];

      return Object.fromEntries(rows.map((row) => [row.status, row.n]));
    }

    test("the default pass and the ring_free pass never run a marked consumer; the email_ring pass runs only it", async () => {
      await publish(1);

      const first = await dispatchDomainEventsForTenant(
        getRuntimeSql(),
        TENANT
      );
      expect(first.delivered).toBe(3);
      expect(await statusOf(MARKED)).toEqual({ pending: 1 });
      expect(seen.size).toBe(0);

      const ringFree = await dispatchDomainEventsForTenant(
        getRuntimeSql(),
        TENANT,
        { partition: "ring_free" }
      );
      expect(ringFree.claimed).toBe(0);
      expect(await statusOf(MARKED)).toEqual({ pending: 1 });

      const email = await dispatchDomainEventsForTenant(
        getRuntimeSql(),
        TENANT,
        { partition: "email_ring" }
      );
      // Two marked consumers exist: the real hr_workforce settler (no delivery
      // here: it subscribes to workflow events only) and the test one.
      expect(email.consumersProcessed).toBe(2);
      expect(email.delivered).toBe(1);
      expect(await statusOf(MARKED)).toEqual({ delivered: 1 });
      expect([...seen.values()]).toEqual([1]);

      const again = await dispatchDomainEventsForTenant(
        getRuntimeSql(),
        TENANT,
        { partition: "all" }
      );
      expect(again.claimed).toBe(0);
      expect([...seen.values()]).toEqual([1]);
    });

    test("both jobs running at once drain every delivery exactly once, with no consumer lost and none run twice", async () => {
      const events = 12;

      await publish(events);

      const [ringFree, email] = await Promise.all([
        dispatchDomainEventsForTenant(getRuntimeSql(), TENANT, {
          partition: "ring_free",
          limit: 50
        }),
        dispatchDomainEventsForTenant(getRuntimeSql(), TENANT, {
          partition: "email_ring",
          limit: 50
        })
      ]);

      expect(ringFree.delivered).toBe(events * 3);
      expect(email.delivered).toBe(events);
      expect(ringFree.deadLettered + email.deadLettered).toBe(0);
      expect(seen.size).toBe(events);
      expect([...seen.values()].every((count) => count === 1)).toBe(true);

      const [left] = (await getAdminSql()`
        SELECT count(*)::int AS pending FROM awcms_domain_event_deliveries
        WHERE tenant_id = ${TENANT} AND status <> 'delivered'
      `) as { pending: number }[];
      expect(left?.pending).toBe(0);
    });

    test("the job body forwards the partition: the e-mail run claims only the marked delivery, the default run only the other three", async () => {
      await publish(1);

      const email = await runDomainEventsDispatch(
        getRuntimeSql(),
        { dryRun: false, correlationId: crypto.randomUUID() },
        { partition: "email_ring" }
      );
      expect(email.claimed).toBe(1);
      expect(await statusOf(MARKED)).toEqual({ delivered: 1 });

      const plain = await runDomainEventsDispatch(getRuntimeSql(), {
        dryRun: false,
        correlationId: crypto.randomUUID()
      });
      expect(plain.claimed).toBe(3);
      expect(plain.failedTenants).toEqual([]);
      expect([...seen.values()]).toEqual([1]);
    });

    test("audit M-3: the ring-free job reports the marked consumer's backlog and oldest-pending gauges although it never runs it", async () => {
      await publish(1);

      const gauges: { name: string; value: number; consumer?: string }[] = [];

      setMetricsPort({
        incrementCounter: () => {},
        observeHistogram: () => {},
        setGauge: (name, value, labels) =>
          gauges.push({ name, value, consumer: labels.consumerName })
      });

      try {
        await runDomainEventsDispatch(getRuntimeSql(), {
          dryRun: false,
          correlationId: crypto.randomUUID()
        });
      } finally {
        resetMetricsPortForTests();
      }

      expect(await statusOf(MARKED)).toEqual({ pending: 1 });
      expect(
        gauges.find(
          (g) =>
            g.name === "domain_event_delivery_backlog" && g.consumer === MARKED
        )?.value
      ).toBe(1);
      expect(
        gauges.some(
          (g) =>
            g.name === "domain_event_delivery_oldest_pending_seconds" &&
            g.consumer === MARKED
        )
      ).toBe(true);
    });

    test("audit M-2: a consumer that reaches the ring in the ring-free job fails and dead-letters visibly, it is never consumed as handled", async () => {
      resetDomainEventConsumersForTests();
      registerDomainEventConsumerForTests({
        ownerModuleKey: "domain_event_runtime",
        name: "test.misclassified_mail_consumer",
        description: "reaches the ring without being marked",
        eventTypes: [SAMPLE_RECORDED_EVENT_TYPE],
        eventVersions: [SAMPLE_RECORDED_EVENT_VERSION],
        maxAttempts: 1,
        handler: async () => {
          // What the workflow adapter does first: ask whether a ring exists.
          isEmailRecipientRingAvailable();
        }
      });

      await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
        appendDomainEvent(tx, TENANT, {
          eventType: SAMPLE_RECORDED_EVENT_TYPE,
          eventVersion: SAMPLE_RECORDED_EVENT_VERSION,
          aggregateType: "sample",
          aggregateId: crypto.randomUUID(),
          producerModule: "domain_event_runtime",
          payload: { note: "misclassified" }
        })
      );

      installEmailRecipientRingSource(
        forbiddenEmailRecipientRingSource("domain-events:dispatch")
      );

      try {
        const pass = await dispatchDomainEventsForTenant(
          getRuntimeSql(),
          TENANT,
          { partition: "ring_free" }
        );

        expect(pass.deadLettered).toBe(1);
        expect(pass.delivered).toBe(3);
      } finally {
        installEmailRecipientRingFromEnv();
      }

      expect(await statusOf("test.misclassified_mail_consumer")).toEqual({
        dead_letter: 1
      });
    });

    test("a paused marked consumer stays paused for the e-mail job and the other partition is unaffected", async () => {
      await publish(1);
      await getAdminSql()`
        INSERT INTO awcms_domain_event_consumer_state (tenant_id, consumer_name, is_paused)
        VALUES (${TENANT}, ${MARKED}, true)
      `;

      const email = await dispatchDomainEventsForTenant(
        getRuntimeSql(),
        TENANT,
        { partition: "email_ring" }
      );
      // Only the real hr_workforce settler is left unpaused in this partition.
      expect(email.consumersProcessed).toBe(1);
      expect(email.claimed).toBe(0);
      expect(await statusOf(MARKED)).toEqual({ pending: 1 });

      const ringFree = await dispatchDomainEventsForTenant(
        getRuntimeSql(),
        TENANT,
        { partition: "ring_free" }
      );
      expect(ringFree.delivered).toBe(3);
    });
  });
});
