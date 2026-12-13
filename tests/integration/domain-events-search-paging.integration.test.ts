/**
 * `/admin/domain-events` search and keyset paging, against a real PostgreSQL
 * (Issue #1727).
 *
 * What a source-text test cannot see, and this does:
 *
 *  - THE ORDER IS THE SEQUENCE, NOT THE CLOCK. Events are seeded with
 *    timestamps that run OPPOSITE to their `event_sequence`; walking the pages
 *    must still follow the sequence, visiting each row exactly once, and
 *    interleaved rows of another tenant must not create phantom gaps.
 *  - SEARCH IS METADATA ONLY. A needle that exists only in the payload is NOT
 *    found (owner decision, 9 December 2026), while the event type, aggregate
 *    type, aggregate id and producer module are.
 *  - SEARCH TEXT IS DATA. `%`, `_` and `\` in `q` match themselves.
 *  - BOTH DIRECTIONS, and "more" is proven: a list ending exactly on a page
 *    boundary offers no Next.
 *  - A CURSOR OF THE WRONG KIND DOES NOT DECODE: a `(created_at, id)` cursor is
 *    never misread as a sequence (and the reverse).
 *  - DELIVERIES page on `(created_at, id)` with microsecond-sharing rows.
 *  - RLS still decides what exists: another tenant's rows never appear.
 *
 * Gated on `DATABASE_URL` (harness §Gating).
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
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { countQueries } from "./query-budget";
import { SearchWindowRequiredError } from "../../src/modules/_shared/search-window";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { encodeKeysetCursor } from "../../src/modules/_shared/keyset-pagination";
import {
  decodeDirectionalCursor,
  decodeSequenceCursor,
  withDirection,
  type DirectionalCursor,
  type SequenceCursor
} from "../../src/modules/_shared/keyset-search";
import {
  listDomainEventDeliveriesPage,
  listDomainEventsPage,
  type ListDomainEventDeliveriesOptions,
  type ListDomainEventsOptions
} from "../../src/modules/domain-event-runtime/application/domain-event-directory";

const TENANT = "f1727d00-0000-4000-8000-000000000001";
const OTHER_TENANT = "f1727d00-0000-4000-8000-000000000002";
const SHARED_AT = "2026-07-17 10:00:00.029058+00";

let aggregateCounter = 0;

function aggregateId(): string {
  aggregateCounter += 1;
  return `a1727d00-0000-4000-8000-${String(aggregateCounter).padStart(12, "0")}`;
}

async function seedEvent(input: {
  tenantId?: string;
  eventType?: string;
  aggregateType?: string;
  aggregateId?: string;
  producerModule?: string;
  payload?: Record<string, unknown>;
  recordedAt?: string;
}): Promise<string> {
  const rows = (await getAdminSql()`
    INSERT INTO awcms_domain_events
      (tenant_id, event_type, event_version, aggregate_type, aggregate_id,
       order_key, producer_module, payload, recorded_at)
    VALUES (${input.tenantId ?? TENANT},
            ${input.eventType ?? "awcms.test.thing.happened"}, '1.0',
            ${input.aggregateType ?? "thing"},
            ${input.aggregateId ?? aggregateId()},
            'k', ${input.producerModule ?? "test_module"},
            ${JSON.stringify(input.payload ?? {})}::jsonb,
            ${input.recordedAt ?? "2026-07-01 00:00:00+00"}::timestamptz)
    RETURNING id
  `) as Array<{ id: string }>;
  return rows[0]!.id;
}

async function seedDelivery(input: {
  eventId: string;
  consumer?: string;
  status?: string;
  createdAt: string;
  lastErrorMessage?: string;
}): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_domain_event_deliveries
      (tenant_id, event_id, event_sequence, event_type, event_version, order_key,
       consumer_name, status, last_error_message, created_at)
    SELECT tenant_id, id, event_sequence, event_type, event_version, order_key,
           ${input.consumer ?? "consumer_a"}, ${input.status ?? "pending"},
           ${input.lastErrorMessage ?? null}, ${input.createdAt}::timestamptz
    FROM awcms_domain_events WHERE id = ${input.eventId}
  `;
}

/** Issue #1966: a search needs a lower time bound; the seeded rows are all later than this. */
const SEARCH_FROM = new Date("2000-01-01T00:00:00Z");

function eventsPage(options: ListDomainEventsOptions) {
  return withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
    listDomainEventsPage(tx, TENANT, {
      ...(options.q ? { recordedFrom: SEARCH_FROM } : {}),
      ...options
    })
  );
}

function deliveriesPage(options: ListDomainEventDeliveriesOptions) {
  return withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
    listDomainEventDeliveriesPage(tx, TENANT, options)
  );
}

function seqCursor(raw: string | null): SequenceCursor {
  const decoded = raw === null ? null : decodeSequenceCursor(raw);
  expect(decoded).not.toBeNull();
  return decoded!;
}

function dirCursor(raw: string | null): DirectionalCursor {
  const decoded = raw === null ? null : decodeDirectionalCursor(raw);
  expect(decoded).not.toBeNull();
  return decoded!;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("domain events search and keyset paging (Issue #1727)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    aggregateCounter = 0;
    const admin = getAdminSql();
    for (const [id, code] of [
      [TENANT, "events-page"],
      [OTHER_TENANT, "events-page-other"]
    ] as const) {
      await admin`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${id}, ${code}, ${code})
      `;
    }
  });

  test("pages follow event_sequence, not the clock, and another tenant's rows leave no gaps", async () => {
    const seqs: number[] = [];
    for (let i = 0; i < 23; i += 1) {
      // The clock runs BACKWARDS against the sequence: a later sequence gets an
      // earlier recorded_at. A timestamp-ordered cursor would scramble this.
      await seedEvent({
        eventType: `awcms.test.seq${i}.happened`,
        recordedAt: `2026-07-${String(28 - i).padStart(2, "0")} 00:00:00+00`
      });
      // Interleave a foreign tenant's event so this tenant's sequences are
      // non-contiguous.
      await seedEvent({ tenantId: OTHER_TENANT });
    }
    const all = await eventsPage({ limit: 200 });
    for (const item of all.items) seqs.push(item.eventSequence);
    expect(seqs).toHaveLength(23);
    expect([...seqs].sort((a, b) => b - a)).toEqual(seqs);

    const seen: number[] = [];
    let cursor: SequenceCursor | null = null;
    let pages = 0;
    do {
      const result = await eventsPage({ limit: 5, cursor });
      seen.push(...result.items.map((item) => item.eventSequence));
      cursor = result.nextCursor === null ? null : seqCursor(result.nextCursor);
      pages += 1;
    } while (cursor !== null && pages < 20);

    expect(pages).toBe(5);
    expect(seen).toEqual(seqs);
  });

  test("Previous returns the page we left; the first page offers none; a boundary-ending list offers no Next", async () => {
    for (let i = 0; i < 20; i += 1) await seedEvent({});

    const first = await eventsPage({ limit: 10 });
    expect(first.prevCursor).toBeNull();
    expect(first.nextCursor).not.toBeNull();

    const second = await eventsPage({
      limit: 10,
      cursor: seqCursor(first.nextCursor)
    });
    expect(second.items).toHaveLength(10);
    expect(second.nextCursor).toBeNull();
    expect(second.prevCursor).not.toBeNull();

    const back = await eventsPage({
      limit: 10,
      cursor: seqCursor(second.prevCursor)
    });
    expect(back.items.map((i) => i.id)).toEqual(first.items.map((i) => i.id));
    expect(back.prevCursor).toBeNull();
    expect(back.nextCursor).not.toBeNull();
  });

  test("search matches metadata and NEVER the payload", async () => {
    await seedEvent({
      eventType: "awcms.billing.invoice.issued",
      aggregateType: "invoice",
      producerModule: "billing_module"
    });
    const knownAggregate = "b1727d00-0000-4000-8000-00000000abcd";
    await seedEvent({ aggregateType: "gadget", aggregateId: knownAggregate });
    await seedEvent({
      eventType: "awcms.other.thing.happened",
      payload: { note: "needle-in-payload" }
    });

    const count = async (q: string) =>
      (await eventsPage({ q, limit: 50 })).items.length;

    expect(await count("INVOICE")).toBe(1);
    expect(await count("billing_module")).toBe(1);
    expect(await count("gadget")).toBe(1);
    expect(await count("00000000abcd")).toBe(1);
    expect(await count("needle-in-payload")).toBe(0);
  });

  test("search treats %, _ and backslash as ordinary characters", async () => {
    await seedEvent({ aggregateType: "100%" });
    await seedEvent({ aggregateType: "a_b" });
    await seedEvent({ aggregateType: "axb" });
    await seedEvent({ aggregateType: "C:\\temp" });
    await seedEvent({ aggregateType: "plain" });

    const types = async (q: string) =>
      (await eventsPage({ q, limit: 50 })).items.map((i) => i.aggregateType);

    expect(await types("%")).toEqual(["100%"]);
    expect(await types("a_b")).toEqual(["a_b"]);
    expect(await types("\\")).toEqual(["C:\\temp"]);
  });

  test("search composes with paging and with the exact filters", async () => {
    for (let i = 0; i < 15; i += 1) {
      await seedEvent({
        eventType: "awcms.orders.order.placed",
        aggregateType: i % 3 === 0 ? "vip" : "order"
      });
    }
    await seedEvent({ eventType: "awcms.other.thing.happened" });

    const first = await eventsPage({
      q: "orders",
      aggregateType: "vip",
      limit: 3
    });
    expect(first.items).toHaveLength(3);
    const second = await eventsPage({
      q: "orders",
      aggregateType: "vip",
      limit: 3,
      cursor: seqCursor(first.nextCursor)
    });
    // 5 vip rows (i = 0, 3, 6, 9, 12): 3 then 2.
    expect(second.items).toHaveLength(2);
    expect(second.nextCursor).toBeNull();
  });

  test("a cursor of the other kind does not decode, and junk is rejected", () => {
    const timeCursor = encodeKeysetCursor(
      "2026-07-17T10:00:00.029058+00:00",
      "11111111-1111-4111-8111-111111111111"
    );
    expect(decodeSequenceCursor(timeCursor)).toBeNull();
    expect(
      decodeSequenceCursor(withDirection("before", timeCursor))
    ).toBeNull();
    expect(
      decodeDirectionalCursor(Buffer.from("s:42").toString("base64url"))
    ).toBeNull();
    expect(decodeSequenceCursor("")).toBeNull();
    expect(decodeSequenceCursor("!!!")).toBeNull();
    // Not a positive integer inside bigint range.
    for (const bad of [
      "s:0",
      "s:-5",
      "s:1.5",
      "s:abc",
      "s:99999999999999999999",
      "s:007"
    ]) {
      expect(
        decodeSequenceCursor(Buffer.from(bad).toString("base64url"))
      ).toBeNull();
    }
    expect(
      decodeSequenceCursor(Buffer.from("s:42").toString("base64url"))
    ).toEqual({ direction: "after", sequence: "42" });
  });

  test("another tenant's events never appear, with or without a search", async () => {
    await seedEvent({ aggregateType: "mine-needle" });
    await seedEvent({ tenantId: OTHER_TENANT, aggregateType: "theirs-needle" });

    expect(
      (await eventsPage({ limit: 50 })).items.map((i) => i.aggregateType)
    ).toEqual(["mine-needle"]);
    expect(
      (await eventsPage({ q: "needle", limit: 50 })).items.map(
        (i) => i.aggregateType
      )
    ).toEqual(["mine-needle"]);
  });

  test("the limit is bounded and a page is one query however many rows it holds", async () => {
    for (let i = 0; i < 230; i += 1) await seedEvent({});

    const { result, queries } = await withTenantOrThrow(
      getRuntimeSql(),
      TENANT,
      (tx) =>
        countQueries(tx, (counting) =>
          listDomainEventsPage(counting as unknown as Bun.SQL, TENANT, {
            limit: 5000,
            q: "thing",
            recordedFrom: SEARCH_FROM
          })
        )
    );

    expect(result.items).toHaveLength(200);
    expect(result.nextCursor).not.toBeNull();
    // The page itself is one statement; a SEARCH adds two around it that bound its
    // statement time and put the previous value back (Issue #1966). Neither grows
    // with the rows, which is what this budget guards.
    expect(queries).toBe(3);
  });

  describe("the time window of a search (Issue #1966)", () => {
    test("a search without a lower time bound is refused before any query", async () => {
      await seedEvent({});

      await expect(
        withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
          listDomainEventsPage(tx, TENANT, { q: "thing" })
        )
      ).rejects.toBeInstanceOf(SearchWindowRequiredError);
    });

    test("only events recorded inside [recordedFrom, recordedTo] are searched, and the window also filters a list without q", async () => {
      await seedEvent({
        aggregateType: "needle-old",
        recordedAt: "2026-06-01 00:00:00+00"
      });
      await seedEvent({
        aggregateType: "needle-middle",
        recordedAt: "2026-07-01 00:00:00+00"
      });
      await seedEvent({
        aggregateType: "needle-new",
        recordedAt: "2026-08-01 00:00:00+00"
      });

      const types = async (options: ListDomainEventsOptions) =>
        (await eventsPage({ limit: 50, ...options })).items
          .map((item) => item.aggregateType)
          .sort();

      expect(
        await types({
          q: "needle",
          recordedFrom: new Date("2026-06-15T00:00:00Z")
        })
      ).toEqual(["needle-middle", "needle-new"]);
      expect(
        await types({
          q: "needle",
          recordedFrom: new Date("2026-06-15T00:00:00Z"),
          recordedTo: new Date("2026-07-15T00:00:00Z")
        })
      ).toEqual(["needle-middle"]);
      expect(
        await types({ recordedTo: new Date("2026-06-15T00:00:00Z") })
      ).toEqual(["needle-old"]);
    });
  });

  test("a list without a search is one statement", async () => {
    for (let i = 0; i < 10; i += 1) await seedEvent({});

    const { queries } = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      countQueries(tx, (counting) =>
        listDomainEventsPage(counting as unknown as Bun.SQL, TENANT, {
          limit: 5
        })
      )
    );

    expect(queries).toBe(1);
  });

  test("deliveries page on (created_at, id) across rows sharing a microsecond, and search ignores error text", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 9; i += 1) ids.push(await seedEvent({}));
    for (let i = 0; i < 7; i += 1) {
      await seedDelivery({
        eventId: ids[i]!,
        consumer: `consumer_${i}`,
        createdAt: SHARED_AT
      });
    }
    await seedDelivery({
      eventId: ids[7]!,
      consumer: "special_consumer",
      status: "dead_letter",
      createdAt: "2026-07-18 00:00:00+00",
      lastErrorMessage: "needle-in-error"
    });
    await seedDelivery({
      eventId: ids[8]!,
      consumer: "consumer_z",
      createdAt: "2026-07-16 00:00:00+00"
    });

    const seen: string[] = [];
    let cursor: DirectionalCursor | null = null;
    let pages = 0;
    do {
      const result = await deliveriesPage({ limit: 3, cursor });
      seen.push(...result.items.map((d) => d.id));
      cursor = result.nextCursor === null ? null : dirCursor(result.nextCursor);
      pages += 1;
    } while (cursor !== null && pages < 20);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(9);

    const first = await deliveriesPage({ limit: 3 });
    const second = await deliveriesPage({
      limit: 3,
      cursor: dirCursor(first.nextCursor)
    });
    const back = await deliveriesPage({
      limit: 3,
      cursor: dirCursor(second.prevCursor)
    });
    expect(back.items.map((d) => d.id)).toEqual(first.items.map((d) => d.id));

    expect(
      (await deliveriesPage({ q: "special", limit: 50 })).items
    ).toHaveLength(1);
    expect(
      (await deliveriesPage({ q: "dead_letter", limit: 50 })).items
    ).toHaveLength(1);
    expect(
      (await deliveriesPage({ q: "needle-in-error", limit: 50 })).items
    ).toHaveLength(0);
    expect((await deliveriesPage({ q: "%", limit: 50 })).items).toHaveLength(0);
  });
});
