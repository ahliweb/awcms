/**
 * Retention of the domain-event outbox (Issue #1694, epic #1397, owner decision
 * of 10 December 2026), against a real PostgreSQL and as the REAL
 * `awcms_worker` / `awcms_app` logins:
 *
 *   * `purgeSettledDomainEvents` deletes an event only when no delivery row
 *     names it and it was recorded more than 120 days ago; a `dead_letter`, a
 *     pending, a replayed-from and a still-young event all stay;
 *   * the real chain (`purgeSettledDeliveries`, then the event purge) deletes a
 *     settled event once its deliveries were purged;
 *   * the replication horizon (ADR-0077) keeps an event an active node has not
 *     pulled yet;
 *   * another tenant is untouched, a legal hold stops the tenant, a suspended or
 *     inactive tenant IS purged by the job, a failing tenant does not stop the
 *     others and turns the run red;
 *   * the database floor (sql/993) holds WITHOUT the application, as raw SQL:
 *     policy and trigger, each proven alone; `awcms_app` still cannot
 *     UPDATE, DELETE or TRUNCATE;
 *   * the set of tables with a foreign key into the outbox is exactly the one
 *     the purge knows (a new referencer turns this red).
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  appRoleActivated,
  assertRejected,
  getAdminSql,
  getAppRoleSql,
  getWorkerRoleSql,
  integrationEnabled,
  reassertRuntimeRoleLogins,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import type { LegalHoldGuardPort } from "../../src/modules/_shared/ports/legal-hold-guard-port";
import {
  DELIVERY_MIN_RETENTION_DAYS,
  purgeSettledDeliveries
} from "../../src/modules/domain-event-runtime/application/delivery-retention-purge";
import {
  EVENT_RETENTION_FLOOR_DAYS,
  previewSettledDomainEvents,
  purgeSettledDomainEvents
} from "../../src/modules/domain-event-runtime/application/event-retention-purge";
import { DOMAIN_EVENTS_LIFECYCLE_KEY } from "../../src/modules/domain-event-runtime/module";
import { purgeDeliveriesForAllTenants } from "../../scripts/domain-event-deliveries-purge";
import { purgeEventsForAllTenants } from "../../scripts/domain-event-events-purge";
import {
  DOMAIN_EVENTS_RETENTION_FLOOR_POLICY,
  DOMAIN_EVENTS_RETENTION_TRIGGERS,
  pinPolicyExpression,
  pinTriggerFunction
} from "../../scripts/security-readiness";

const TENANT_A = "a1694a00-0000-4000-8000-00000000000a";
const TENANT_B = "a1694a00-0000-4000-8000-00000000000b";
const TENANT_SUSPENDED = "a1694a00-0000-4000-8000-00000000000c";
const TENANT_INACTIVE = "a1694a00-0000-4000-8000-00000000000d";
const DAY = 24 * 60 * 60 * 1000;
const noHold: LegalHoldGuardPort = { isDescriptorHeld: async () => false };

/** The only table that may hold a foreign key into `awcms_domain_events`. */
const KNOWN_REFERENCING_TABLES = ["awcms_domain_event_deliveries"];

async function expectPermissionDenied(
  promise: Promise<unknown>,
  what: string
): Promise<void> {
  let error: Error & { errno?: unknown };

  try {
    error = (await assertRejected(promise, what)) as typeof error;
  } finally {
    resetDatabaseCircuitBreakerForTests();
  }

  expect(String(error.errno), `${what}: ${error.message}`).toBe("42501");
}

type DeliverySeed = {
  status: "pending" | "delivered" | "skipped" | "dead_letter";
  /** Days since the delivery last changed (`updated_at`). */
  settledDaysAgo?: number;
  replayOf?: string;
};

type SeededEvent = { eventId: string; deliveryIds: string[]; sequence: string };

/**
 * An outbox event recorded `ageDays` ago with the given deliveries. Written by
 * the superuser connection, so `recorded_at` and `updated_at` can be back-dated:
 * no runtime role can do that to an existing row.
 */
async function seedEvent(input: {
  tenantId?: string;
  ageDays: number;
  eventType?: string;
  deliveries?: DeliverySeed[];
}): Promise<SeededEvent> {
  const tenantId = input.tenantId ?? TENANT_A;
  const eventType =
    input.eventType ?? "awcms.domain-event-runtime.sample.recorded";
  const recorded = new Date(Date.now() - input.ageDays * DAY);
  const admin = getAdminSql();
  const aggregateId = crypto.randomUUID();
  const event = (await admin`
    INSERT INTO awcms_domain_events
      (tenant_id, event_type, event_version, aggregate_type, aggregate_id,
       order_key, producer_module, occurred_at, recorded_at)
    VALUES (${tenantId}, ${eventType}, '1.0', 'sample', ${aggregateId},
            ${"sample:" + aggregateId}, 'domain_event_runtime',
            ${recorded}, ${recorded})
    RETURNING id, event_sequence::text AS sequence
  `) as { id: string; sequence: string }[];
  const eventId = event[0]!.id;
  const deliveryIds: string[] = [];

  for (const [index, delivery] of (input.deliveries ?? []).entries()) {
    const at = new Date(
      Date.now() - (delivery.settledDaysAgo ?? input.ageDays) * DAY
    );
    const row = (await admin`
      INSERT INTO awcms_domain_event_deliveries
        (tenant_id, event_id, event_sequence, event_type, event_version,
         order_key, consumer_name, status, replay_of_delivery_id,
         created_at, updated_at)
      VALUES (${tenantId}, ${eventId}, ${event[0]!.sequence}::bigint,
              ${eventType}, '1.0', ${"sample:" + aggregateId},
              ${"consumer_" + index + (delivery.replayOf ? "_replay" : "")},
              ${delivery.status}, ${delivery.replayOf ?? null},
              ${recorded}, ${at})
      RETURNING id
    `) as { id: string }[];

    deliveryIds.push(row[0]!.id);
  }

  return { eventId, deliveryIds, sequence: event[0]!.sequence };
}

async function eventExists(eventId: string): Promise<boolean> {
  const rows = (await getAdminSql()`
    SELECT 1 FROM awcms_domain_events WHERE id = ${eventId}
  `) as unknown[];

  return rows.length > 0;
}

async function requireWorker(): Promise<Bun.SQL> {
  await reassertRuntimeRoleLogins();

  if (!workerRoleActivated) {
    throw new Error(
      "awcms_worker is not usable: the retention assertions cannot run, and a skipped assertion is not a pass."
    );
  }

  return getWorkerRoleSql();
}

/**
 * Runs `work` as `role` in `tenantId` inside a transaction the superuser opens
 * and ALWAYS rolls back (so a statement that deletes, or a policy dropped for
 * the proof, never leaves a trace).
 */
async function asRoleRolledBack<T>(
  role: string,
  tenantId: string,
  work: (tx: Bun.TransactionSQL) => Promise<T>
): Promise<T> {
  class Rollback extends Error {}
  let result: T | undefined;

  await getAdminSql()
    .begin(async (tx) => {
      await tx`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
      await tx.unsafe(`SET LOCAL ROLE "${role}"`);
      result = await work(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });

  return result as T;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("domain-event outbox retention against PostgreSQL (sql/993)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();

    for (const [id, code, status] of [
      [TENANT_A, "ev1694-a", "active"],
      [TENANT_B, "ev1694-b", "active"],
      [TENANT_SUSPENDED, "ev1694-c", "suspended"],
      [TENANT_INACTIVE, "ev1694-d", "inactive"]
    ] as const) {
      await getAdminSql()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
        VALUES (${id}, ${code}, ${code}, ${status})
      `;
    }
  });

  test("each unsettled shape stays, whatever its age: pending, dead_letter, mixed", async () => {
    const worker = await requireWorker();
    const pending = await seedEvent({
      ageDays: 900,
      deliveries: [{ status: "pending" }]
    });
    const dead = await seedEvent({
      ageDays: 900,
      deliveries: [{ status: "dead_letter" }]
    });
    const mixed = await seedEvent({
      ageDays: 900,
      deliveries: [{ status: "delivered" }, { status: "dead_letter" }]
    });
    const allSettled = await seedEvent({
      ageDays: 900,
      deliveries: [{ status: "delivered" }, { status: "skipped" }]
    });

    // Even the settled one still has delivery rows: not eligible until the
    // delivery purge has run. The dry run agrees with the delete.
    expect(await previewSettledDomainEvents(worker, TENANT_A)).toBe(0);

    const result = await purgeSettledDomainEvents(worker, TENANT_A, noHold);

    expect(result).toEqual({ purgedRows: 0, held: false });

    for (const seeded of [pending, dead, mixed, allSettled]) {
      expect(await eventExists(seeded.eventId)).toBe(true);
    }
  });

  test("the real chain: settled deliveries are purged first, then the event goes; a dead-letter sibling keeps its event", async () => {
    const worker = await requireWorker();
    const settled = await seedEvent({
      ageDays: 300,
      deliveries: [
        { status: "delivered", settledDaysAgo: 290 },
        { status: "skipped", settledDaysAgo: 290 }
      ]
    });
    const withDeadLetter = await seedEvent({
      ageDays: 300,
      deliveries: [
        { status: "delivered", settledDaysAgo: 290 },
        { status: "dead_letter", settledDaysAgo: 290 }
      ]
    });

    const deliveries = await purgeSettledDeliveries(worker, TENANT_A, noHold);

    // The two settled deliveries of the first event, and the settled one of the
    // second; the dead-letter delivery is never purged.
    expect(deliveries.purgedRows).toBe(3);

    const result = await purgeSettledDomainEvents(worker, TENANT_A, noHold, {
      correlationId: "corr-1694"
    });

    expect(result).toEqual({ purgedRows: 1, held: false });
    expect(await eventExists(settled.eventId)).toBe(false);
    expect(await eventExists(withDeadLetter.eventId)).toBe(true);

    const audit = (await getAdminSql()`
      SELECT action, resource_type, attributes
      FROM awcms_audit_events
      WHERE tenant_id = ${TENANT_A} AND module_key = 'domain_event_runtime'
        AND resource_type = 'domain_event'
    `) as {
      action: string;
      resource_type: string;
      attributes: Record<string, unknown>;
    }[];

    expect(audit).toHaveLength(1);
    expect(audit[0]!.action).toBe("purge");
    expect(audit[0]!.attributes.purgedRows).toBe(1);
    expect(audit[0]!.attributes.correlationId).toBe("corr-1694");
  });

  test("an event whose delivery a replay names is never deleted, through the real chain", async () => {
    const worker = await requireWorker();
    const seeded = await seedEvent({
      ageDays: 400,
      deliveries: [{ status: "delivered", settledDaysAgo: 390 }]
    });
    const original = seeded.deliveryIds[0]!;
    // The replay attempt is a NEW delivery row pointing back at the original,
    // plus the operator's replay record.
    const replayDelivery = (await getAdminSql()`
      INSERT INTO awcms_domain_event_deliveries
        (tenant_id, event_id, event_sequence, event_type, event_version,
         order_key, consumer_name, status, replay_of_delivery_id,
         created_at, updated_at)
      VALUES (${TENANT_A}, ${seeded.eventId}, ${seeded.sequence}::bigint,
              'awcms.domain-event-runtime.sample.recorded', '1.0', 'k',
              'consumer_0', 'delivered', ${original},
              now() - interval '390 days', now() - interval '390 days')
      RETURNING id
    `) as { id: string }[];

    await getAdminSql()`
      INSERT INTO awcms_domain_event_replays
        (tenant_id, original_delivery_id, replay_delivery_id, requested_by,
         reason)
      VALUES (${TENANT_A}, ${original}, ${replayDelivery[0]!.id},
              ${crypto.randomUUID()}, 'operator replay')
    `;

    await purgeSettledDeliveries(worker, TENANT_A, noHold);
    const result = await purgeSettledDomainEvents(worker, TENANT_A, noHold);

    expect(result.purgedRows).toBe(0);
    expect(await eventExists(seeded.eventId)).toBe(true);
  });

  test("a settled delivery is never purged sooner than 90 days after it settled, whatever window the caller asks for (F1)", async () => {
    const worker = await requireWorker();
    const settledYoung = await seedEvent({
      ageDays: 200,
      deliveries: [{ status: "delivered", settledDaysAgo: 30 }]
    });
    const settledOld = await seedEvent({
      ageDays: 200,
      deliveries: [
        { status: "delivered", settledDaysAgo: DELIVERY_MIN_RETENTION_DAYS + 5 }
      ]
    });

    // A caller asking for 7 days (the descriptor's lower bound) must still
    // get the 90-day floor: the 30-day-old delivery stays, the 95-day-old one
    // goes.
    const result = await purgeSettledDeliveries(worker, TENANT_A, noHold, {
      retentionDays: 7
    });

    expect(result.purgedRows).toBe(1);

    const remaining = (await getAdminSql()`
      SELECT id FROM awcms_domain_event_deliveries
      WHERE id = ANY(${[
        settledYoung.deliveryIds[0]!,
        settledOld.deliveryIds[0]!
      ]}::uuid[])
    `) as { id: string }[];

    expect(remaining.map((row) => row.id)).toEqual([
      settledYoung.deliveryIds[0]!
    ]);
    // With its delivery still there, the event cannot go either.
    const events = await purgeSettledDomainEvents(worker, TENANT_A, noHold);

    expect(await eventExists(settledYoung.eventId)).toBe(true);
    expect(events.purgedRows).toBe(1);
    expect(await eventExists(settledOld.eventId)).toBe(false);
  });

  test("an event with no delivery row at all is deleted only past the floor", async () => {
    const worker = await requireWorker();
    const old = await seedEvent({ ageDays: EVENT_RETENTION_FLOOR_DAYS + 5 });
    const edge = await seedEvent({ ageDays: EVENT_RETENTION_FLOOR_DAYS - 5 });
    const young = await seedEvent({ ageDays: 2 });

    expect(await previewSettledDomainEvents(worker, TENANT_A)).toBe(1);

    const result = await purgeSettledDomainEvents(worker, TENANT_A, noHold);

    expect(result.purgedRows).toBe(1);
    expect(await eventExists(old.eventId)).toBe(false);
    expect(await eventExists(edge.eventId)).toBe(true);
    expect(await eventExists(young.eventId)).toBe(true);
  });

  test("a retention window below the floor is clamped to the floor", async () => {
    const worker = await requireWorker();
    const edge = await seedEvent({ ageDays: EVENT_RETENTION_FLOOR_DAYS - 5 });

    expect(
      await previewSettledDomainEvents(worker, TENANT_A, { retentionDays: 1 })
    ).toBe(0);

    const result = await purgeSettledDomainEvents(worker, TENANT_A, noHold, {
      retentionDays: 1
    });

    expect(result.purgedRows).toBe(0);
    expect(await eventExists(edge.eventId)).toBe(true);
  });

  test("events that cannot go do not starve the ones that can inside a bounded batch", async () => {
    const worker = await requireWorker();

    // Oldest first is the purge order. Three OLD events still named by a
    // delivery come before two eligible ones; a batch of three must still
    // reach the eligible two (the database would hide the others from the
    // DELETE, so a statement that SELECTed them would delete nothing, nightly).
    const blockers = [
      await seedEvent({ ageDays: 900, deliveries: [{ status: "pending" }] }),
      await seedEvent({
        ageDays: 900,
        deliveries: [{ status: "dead_letter" }]
      }),
      await seedEvent({
        ageDays: 900,
        deliveries: [{ status: "delivered", settledDaysAgo: 5 }]
      })
    ];
    const eligible = [
      await seedEvent({ ageDays: 200 }),
      await seedEvent({ ageDays: 200 })
    ];

    const result = await purgeSettledDomainEvents(worker, TENANT_A, noHold, {
      batchLimit: 3
    });

    expect(result.purgedRows).toBe(2);

    for (const seeded of eligible) {
      expect(await eventExists(seeded.eventId)).toBe(false);
    }
    for (const seeded of blockers) {
      expect(await eventExists(seeded.eventId)).toBe(true);
    }
  });

  test("batches are bounded and the dry run counts without deleting", async () => {
    const worker = await requireWorker();

    for (let i = 0; i < 5; i += 1) await seedEvent({ ageDays: 200 });

    expect(await previewSettledDomainEvents(worker, TENANT_A)).toBe(5);

    const first = await purgeSettledDomainEvents(worker, TENANT_A, noHold, {
      batchLimit: 2
    });

    expect(first.purgedRows).toBe(2);
    expect(await previewSettledDomainEvents(worker, TENANT_A)).toBe(3);
  });

  test("another tenant is untouched", async () => {
    const worker = await requireWorker();
    const mine = await seedEvent({ tenantId: TENANT_A, ageDays: 200 });
    const theirs = await seedEvent({ tenantId: TENANT_B, ageDays: 200 });

    await purgeSettledDomainEvents(worker, TENANT_A, noHold);

    expect(await eventExists(mine.eventId)).toBe(false);
    expect(await eventExists(theirs.eventId)).toBe(true);
  });

  test("a legal hold on the events descriptor stops the tenant, and names the registered key", async () => {
    const worker = await requireWorker();
    const seeded = await seedEvent({ ageDays: 200 });
    const asked: string[] = [];
    const held: LegalHoldGuardPort = {
      isDescriptorHeld: async (_tx, _tenant, key) => {
        asked.push(key);
        return true;
      }
    };

    const result = await purgeSettledDomainEvents(worker, TENANT_A, held);

    expect(result).toEqual({ purgedRows: 0, held: true });
    expect(asked).toEqual([DOMAIN_EVENTS_LIFECYCLE_KEY]);
    expect(DOMAIN_EVENTS_LIFECYCLE_KEY).toBe("domain_event_runtime.events");
    expect(await eventExists(seeded.eventId)).toBe(true);
  });

  describe("the replication horizon (ADR-0077)", () => {
    const REPLICABLE = "awcms.domain-event-runtime.sample.recorded";

    async function seedNode(
      status: "active" | "inactive",
      lastPullSequence: string
    ): Promise<void> {
      await getAdminSql()`
        INSERT INTO awcms_sync_nodes
          (tenant_id, node_code, node_name, status, last_pull_sequence)
        VALUES (${TENANT_A}, ${"node-" + crypto.randomUUID()}, 'n', ${status},
                ${lastPullSequence}::bigint)
      `;
    }

    test("an event of a replicable type stays until every active node has pulled it", async () => {
      const worker = await requireWorker();
      const replicable = await seedEvent({
        ageDays: 400,
        eventType: REPLICABLE
      });
      const other = await seedEvent({
        ageDays: 400,
        eventType: "awcms.domain-event-runtime.other.recorded"
      });

      await seedNode("active", "0");

      const held = await purgeSettledDomainEvents(worker, TENANT_A, noHold, {
        replicableEventTypes: [REPLICABLE]
      });

      // Only the replicable one is held back; a type nobody replicates is not.
      expect(held.purgedRows).toBe(1);
      expect(await eventExists(replicable.eventId)).toBe(true);
      expect(await eventExists(other.eventId)).toBe(false);

      // The node catches up past the event: nothing pins it any more.
      await getAdminSql()`
        UPDATE awcms_sync_nodes SET last_pull_sequence = ${replicable.sequence}::bigint
        WHERE tenant_id = ${TENANT_A}
      `;

      const released = await purgeSettledDomainEvents(
        worker,
        TENANT_A,
        noHold,
        {
          replicableEventTypes: [REPLICABLE]
        }
      );

      expect(released.purgedRows).toBe(1);
      expect(await eventExists(replicable.eventId)).toBe(false);
    });

    test("an inactive node pins nothing; an empty list pins nothing", async () => {
      const worker = await requireWorker();
      const replicable = await seedEvent({
        ageDays: 400,
        eventType: REPLICABLE
      });

      await seedNode("inactive", "0");
      expect(
        (
          await purgeSettledDomainEvents(worker, TENANT_A, noHold, {
            replicableEventTypes: [REPLICABLE]
          })
        ).purgedRows
      ).toBe(1);
      expect(await eventExists(replicable.eventId)).toBe(false);

      const second = await seedEvent({ ageDays: 400, eventType: REPLICABLE });

      await seedNode("active", "0");
      expect(
        (await purgeSettledDomainEvents(worker, TENANT_A, noHold)).purgedRows
      ).toBe(1);
      expect(await eventExists(second.eventId)).toBe(false);
    });
  });

  describe("the job covers every tenant", () => {
    test("a suspended and an inactive tenant's eligible events ARE purged; a held tenant is skipped", async () => {
      const worker = await requireWorker();
      const active = await seedEvent({ tenantId: TENANT_A, ageDays: 200 });
      const suspended = await seedEvent({
        tenantId: TENANT_SUSPENDED,
        ageDays: 200
      });
      const inactive = await seedEvent({
        tenantId: TENANT_INACTIVE,
        ageDays: 200
      });
      const heldEvent = await seedEvent({ tenantId: TENANT_B, ageDays: 200 });
      const guard: LegalHoldGuardPort = {
        isDescriptorHeld: async (_tx, tenantId) => tenantId === TENANT_B
      };

      const totals = await purgeEventsForAllTenants(worker, "corr", {
        purge: (client, tenantId) =>
          purgeSettledDomainEvents(client, tenantId, guard)
      });

      expect(totals.failedTenants).toBe(0);
      expect(totals.heldTenants).toBe(1);
      expect(totals.rows).toBe(3);
      expect(await eventExists(active.eventId)).toBe(false);
      expect(await eventExists(suspended.eventId)).toBe(false);
      expect(await eventExists(inactive.eventId)).toBe(false);
      expect(await eventExists(heldEvent.eventId)).toBe(true);
    });

    test("the delivery sweep: a failing tenant is counted, the others still run, in a fixed tenant order (F3)", async () => {
      const worker = await requireWorker();
      const ordered = (
        (await getAdminSql()`SELECT id FROM awcms_tenants ORDER BY id`) as {
          id: string;
        }[]
      ).map((row) => row.id);
      const first = ordered[0]!;
      const last = ordered[ordered.length - 1]!;

      expect(first).not.toBe(last);

      // The FIRST tenant fails and the delivery waits in the LAST one, so a
      // loop with no per-tenant catch would stop before it.
      const seeded = await seedEvent({
        tenantId: last,
        ageDays: 300,
        deliveries: [{ status: "delivered", settledDaysAgo: 290 }]
      });
      const visited: string[] = [];
      const errors: string[] = [];
      const original = console.error;

      console.error = (...args: unknown[]) => {
        errors.push(args.join(" "));
      };

      let totals: Awaited<ReturnType<typeof purgeDeliveriesForAllTenants>>;

      try {
        totals = await purgeDeliveriesForAllTenants(worker, "corr", {
          purge: (client, tenantId) => {
            visited.push(tenantId);

            if (tenantId === first) return Promise.reject(new Error("boom"));

            return purgeSettledDeliveries(client, tenantId, noHold);
          }
        });
      } finally {
        console.error = original;
        process.exitCode = 0;
      }

      expect(totals.failedTenants).toBe(1);
      expect(totals.tenants).toBe(ordered.length);
      expect(totals.rows).toBe(1);
      // Every tenant, in id order (the failing one is retried only by the
      // next run, so it appears once).
      expect([...new Set(visited)]).toEqual(ordered);
      expect(errors.some((line) => line.includes("tenant pass FAILED"))).toBe(
        true
      );

      const left = (await getAdminSql()`
        SELECT 1 FROM awcms_domain_event_deliveries
        WHERE id = ${seeded.deliveryIds[0]!}
      `) as unknown[];

      expect(left).toHaveLength(0);
    });

    test("one failing tenant is counted, the others still run", async () => {
      const worker = await requireWorker();
      const ok = await seedEvent({ tenantId: TENANT_A, ageDays: 200 });
      const errors: string[] = [];
      const original = console.error;

      console.error = (...args: unknown[]) => {
        errors.push(args.join(" "));
      };

      let totals: Awaited<ReturnType<typeof purgeEventsForAllTenants>>;

      try {
        totals = await purgeEventsForAllTenants(worker, "corr", {
          purge: (client, tenantId) => {
            if (tenantId === TENANT_B) {
              return Promise.reject(new Error("boom"));
            }

            return purgeSettledDomainEvents(client, tenantId, noHold);
          }
        });
      } finally {
        console.error = original;
        process.exitCode = 0;
      }

      expect(totals.failedTenants).toBe(1);
      expect(errors.some((line) => line.includes("tenant pass FAILED"))).toBe(
        true
      );
      expect(await eventExists(ok.eventId)).toBe(false);
    });
  });

  describe("the database floor holds without the application", () => {
    test("raw SQL as awcms_worker: a young event, and an old event with a delivery, are not deletable", async () => {
      const worker = await requireWorker();
      const young = await seedEvent({ ageDays: 3 });
      const named = await seedEvent({
        ageDays: 500,
        deliveries: [{ status: "pending" }]
      });
      const old = await seedEvent({ ageDays: 500 });

      const deleted = await withTenantOrThrow(worker, TENANT_A, async (tx) => {
        return (await tx.unsafe(
          "DELETE FROM awcms_domain_events RETURNING id"
        )) as { id: string }[];
      });

      // The policy hides the first two from the statement entirely.
      expect(deleted.map((row) => row.id)).toEqual([old.eventId]);
      expect(await eventExists(young.eventId)).toBe(true);
      expect(await eventExists(named.eventId)).toBe(true);
    });

    test("the trigger alone refuses the same rows (policy dropped inside a rolled-back transaction)", async () => {
      await requireWorker();
      const young = await seedEvent({ ageDays: 3 });
      const named = await seedEvent({
        ageDays: 500,
        deliveries: [{ status: "delivered", settledDaysAgo: 500 }]
      });
      // Boundary of the age floor (120 days), with NO delivery: 100 days is
      // under it and must be refused by the trigger alone; 121 is over it.
      const underFloor = await seedEvent({ ageDays: 100 });
      const overFloor = await seedEvent({ ageDays: 121 });

      await asRoleRolledBack("awcms_worker", TENANT_A, async (tx) => {
        // Only a superuser or the table owner can drop it; do that as the
        // admin before assuming the role, in this rolled-back transaction.
        await tx.unsafe("RESET ROLE");
        await tx.unsafe(
          "DROP POLICY awcms_domain_events_worker_retention_floor ON awcms_domain_events"
        );
        await tx.unsafe('SET LOCAL ROLE "awcms_worker"');

        for (const seeded of [young, named, underFloor]) {
          let code = "";

          await tx
            .savepoint(async (sp) => {
              await sp.unsafe(
                `DELETE FROM awcms_domain_events WHERE id = '${seeded.eventId}'`
              );
            })
            .catch((error: Error & { errno?: string }) => {
              code = String(error.errno);
            });

          expect(code, seeded.eventId).toBe("23514");
        }

        // Past the floor, with no delivery naming it, the trigger lets it go.
        const gone = (await tx.unsafe(
          `DELETE FROM awcms_domain_events WHERE id = '${overFloor.eventId}' RETURNING id`
        )) as { id: string }[];

        expect(gone.map((row) => row.id)).toEqual([overFloor.eventId]);
      });

      expect(await eventExists(young.eventId)).toBe(true);
      expect(await eventExists(named.eventId)).toBe(true);
      expect(await eventExists(underFloor.eventId)).toBe(true);
      // The transaction was rolled back: nothing was really deleted.
      expect(await eventExists(overFloor.eventId)).toBe(true);
    });

    test("the policy alone refuses them (trigger dropped inside a rolled-back transaction)", async () => {
      await requireWorker();
      const young = await seedEvent({ ageDays: 3 });
      const named = await seedEvent({
        ageDays: 500,
        deliveries: [{ status: "pending" }]
      });
      // Boundary of the age floor, no delivery: only the 121-day one is
      // visible to a DELETE once the trigger is out of the way.
      const underFloor = await seedEvent({ ageDays: 100 });
      const overFloor = await seedEvent({ ageDays: 121 });

      const deleted = await asRoleRolledBack(
        "awcms_worker",
        TENANT_A,
        async (tx) => {
          await tx.unsafe("RESET ROLE");
          await tx.unsafe(
            "DROP TRIGGER awcms_domain_events_delete_floor ON awcms_domain_events"
          );
          await tx.unsafe('SET LOCAL ROLE "awcms_worker"');

          return (await tx.unsafe(
            "DELETE FROM awcms_domain_events RETURNING id"
          )) as { id: string }[];
        }
      );

      expect(deleted.map((row) => row.id)).toEqual([overFloor.eventId]);
      expect(await eventExists(young.eventId)).toBe(true);
      expect(await eventExists(named.eventId)).toBe(true);
      expect(await eventExists(underFloor.eventId)).toBe(true);
    });

    test("awcms_worker cannot UPDATE or TRUNCATE the outbox", async () => {
      const worker = await requireWorker();

      await seedEvent({ ageDays: 500 });

      await expectPermissionDenied(
        withTenantOrThrow(
          worker,
          TENANT_A,
          (tx) =>
            tx.unsafe(
              "UPDATE awcms_domain_events SET recorded_at = recorded_at - interval '1 year'"
            ) as unknown as Promise<unknown>
        ),
        "UPDATE of awcms_domain_events by awcms_worker"
      );
      await expectPermissionDenied(
        withTenantOrThrow(
          worker,
          TENANT_A,
          (tx) =>
            tx.unsafe(
              "TRUNCATE awcms_domain_events"
            ) as unknown as Promise<unknown>
        ),
        "TRUNCATE of awcms_domain_events by awcms_worker"
      );
    });

    test("awcms_app still cannot DELETE, UPDATE or TRUNCATE", async () => {
      await reassertRuntimeRoleLogins();

      if (!appRoleActivated) {
        throw new Error("awcms_app is not usable: this proof cannot run.");
      }

      const app = getAppRoleSql();
      const seeded = await seedEvent({ ageDays: 500 });

      for (const [verb, statement] of [
        ["DELETE", "DELETE FROM awcms_domain_events"],
        ["UPDATE", "UPDATE awcms_domain_events SET producer_module = 'x'"],
        ["TRUNCATE", "TRUNCATE awcms_domain_events"]
      ] as const) {
        await expectPermissionDenied(
          withTenantOrThrow(
            app,
            TENANT_A,
            (tx) => tx.unsafe(statement) as unknown as Promise<unknown>
          ),
          `${verb} of awcms_domain_events by awcms_app`
        );
      }

      expect(await eventExists(seeded.eventId)).toBe(true);
    });

    test("security:readiness pins the policy and the trigger as migrated", async () => {
      const admin = getAdminSql();

      expect(
        await pinPolicyExpression(admin, DOMAIN_EVENTS_RETENTION_FLOOR_POLICY)
      ).toBeNull();

      for (const pin of DOMAIN_EVENTS_RETENTION_TRIGGERS) {
        expect(await pinTriggerFunction(admin, pin)).toBeNull();
      }
    });
  });

  test("tripwire: the tables with a foreign key into the outbox are exactly the ones the purge checks", async () => {
    const rows = (await getAdminSql()`
      SELECT DISTINCT c.conrelid::regclass::text AS referencing_table
      FROM pg_constraint c
      WHERE c.contype = 'f'
        AND c.confrelid = 'awcms_domain_events'::regclass
      ORDER BY 1
    `) as { referencing_table: string }[];

    // A table that gains a foreign key into `awcms_domain_events` must be added
    // to `purgeSettledDomainEvents`'s NOT EXISTS list (and to the sql/993
    // floor) in the same change; until then this is red, not a nightly FK error.
    expect(rows.map((row) => row.referencing_table)).toEqual(
      KNOWN_REFERENCING_TABLES
    );
  });
});
