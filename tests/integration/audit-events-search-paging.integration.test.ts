/**
 * `/admin/audit-trail` search and keyset paging, against a real PostgreSQL
 * (Issue #1727).
 *
 * What a source-text test cannot see, and this does:
 *
 *  - SEARCH TEXT IS DATA. `%`, `_` and `\` in `q` match themselves. A `q` of
 *    `%` must not match every row; `_` must not match any one character.
 *  - THE CURSOR KEEPS MICROSECONDS. Seven rows share ONE `created_at` down to
 *    the microsecond (the batch-insert shape that broke every list endpoint in
 *    Issue #158); walking the pages must still visit each row exactly once.
 *  - BOTH DIRECTIONS. Next then Previous lands on the page we left.
 *  - "MORE" IS PROVEN, NOT GUESSED. A list that ends exactly on a page boundary
 *    offers no Next (a `rows.length === limit` test would offer one that leads
 *    to an empty page).
 *  - THE LIMIT IS BOUNDED, and a page is ONE query however many rows it holds.
 *  - RLS still decides what exists: another tenant's rows never appear, with or
 *    without a search.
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
import {
  SearchWindowRequiredError,
  withSearchStatementTimeout
} from "../../src/modules/_shared/search-window";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  decodeDirectionalCursor,
  type DirectionalCursor
} from "../../src/modules/_shared/keyset-search";
import {
  listAuditEventsPage,
  type ListAuditEventsOptions
} from "../../src/modules/logging/application/audit-log";

const TENANT = "f1727000-0000-4000-8000-000000000001";
const OTHER_TENANT = "f1727000-0000-4000-8000-000000000002";

/** Shared by the batch below, microsecond tail included (the #158 shape). */
const SHARED_AT = "2026-07-17 10:00:00.029058+00";

async function seedEvent(input: {
  tenantId?: string;
  message: string;
  action?: string;
  resourceType?: string;
  resourceId?: string | null;
  severity?: "info" | "warning" | "critical";
  attributes?: Record<string, unknown> | null;
  createdAt: string;
}): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_audit_events
      (tenant_id, module_key, action, resource_type, resource_id, severity,
       message, attributes, created_at)
    VALUES (${input.tenantId ?? TENANT}, 'logging', ${input.action ?? "test.event"},
            ${input.resourceType ?? "thing"}, ${input.resourceId ?? null},
            ${input.severity ?? "info"}, ${input.message},
            ${input.attributes === undefined || input.attributes === null ? null : JSON.stringify(input.attributes)}::jsonb,
            ${input.createdAt}::timestamptz)
  `;
}

/** Issue #1966: a search needs a lower time bound; the seeded rows are all later than this. */
const SEARCH_FROM = new Date("2000-01-01T00:00:00Z");

function page(options: ListAuditEventsOptions) {
  return withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
    listAuditEventsPage(tx, TENANT, {
      ...(options.q ? { createdFrom: SEARCH_FROM } : {}),
      ...options
    })
  );
}

function cursorOf(raw: string | null): DirectionalCursor {
  const decoded = raw === null ? null : decodeDirectionalCursor(raw);
  expect(decoded).not.toBeNull();
  return decoded!;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("audit trail search and keyset paging (Issue #1727)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    const admin = getAdminSql();
    for (const [id, code] of [
      [TENANT, "audit-page"],
      [OTHER_TENANT, "audit-page-other"]
    ] as const) {
      await admin`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${id}, ${code}, ${code})
      `;
    }
  });

  async function seedTwentyFive(): Promise<void> {
    // 7 rows share one instant to the microsecond; 18 are distinct.
    for (let i = 0; i < 7; i += 1) {
      await seedEvent({ message: `shared-${i}`, createdAt: SHARED_AT });
    }
    for (let i = 0; i < 18; i += 1) {
      await seedEvent({
        message: `distinct-${String(i).padStart(2, "0")}`,
        createdAt: `2026-07-${String(i + 1).padStart(2, "0")} 08:00:00.000001+00`
      });
    }
  }

  test("walking forward visits every row exactly once, including rows that share a microsecond", async () => {
    await seedTwentyFive();

    const seen: string[] = [];
    let cursor: DirectionalCursor | null = null;
    let pages = 0;

    do {
      const result = await page({ limit: 4, cursor });
      seen.push(...result.items.map((item) => item.message));
      cursor = result.nextCursor === null ? null : cursorOf(result.nextCursor);
      pages += 1;
    } while (cursor !== null && pages < 20);

    // Limit 4 puts the page boundary INSIDE the 7-row shared-instant batch
    // (1 newer row + 3 of the batch, then the other 4): the case a
    // millisecond-floored cursor loses.
    expect(pages).toBe(7);
    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
  });

  test("Previous returns the page we left, and the first page offers no Previous", async () => {
    await seedTwentyFive();

    const first = await page({ limit: 10 });
    expect(first.prevCursor).toBeNull();
    expect(first.nextCursor).not.toBeNull();

    const second = await page({
      limit: 10,
      cursor: cursorOf(first.nextCursor)
    });
    expect(second.prevCursor).not.toBeNull();

    const back = await page({ limit: 10, cursor: cursorOf(second.prevCursor) });
    expect(back.items.map((i) => i.id)).toEqual(first.items.map((i) => i.id));
    expect(back.prevCursor).toBeNull();
    expect(back.nextCursor).not.toBeNull();
  });

  test("a list that ends exactly on a page boundary offers no Next", async () => {
    for (let i = 0; i < 20; i += 1) {
      await seedEvent({
        message: `row-${i}`,
        createdAt: `2026-07-${String(i + 1).padStart(2, "0")} 08:00:00+00`
      });
    }

    const first = await page({ limit: 10 });
    const second = await page({
      limit: 10,
      cursor: cursorOf(first.nextCursor)
    });

    expect(second.items).toHaveLength(10);
    expect(second.nextCursor).toBeNull();
  });

  test("search treats %, _ and backslash as ordinary characters", async () => {
    await seedEvent({
      message: "100% done",
      createdAt: "2026-07-01 00:00:00+00"
    });
    await seedEvent({ message: "a_b", createdAt: "2026-07-02 00:00:00+00" });
    await seedEvent({ message: "axb", createdAt: "2026-07-03 00:00:00+00" });
    await seedEvent({
      message: "path C:\\temp",
      createdAt: "2026-07-04 00:00:00+00"
    });
    await seedEvent({ message: "plain", createdAt: "2026-07-05 00:00:00+00" });

    const messages = async (q: string) =>
      (await page({ q, limit: 50 })).items.map((item) => item.message);

    // `%` alone would match all five rows if it were a wildcard.
    expect(await messages("%")).toEqual(["100% done"]);
    // `a_b` as a pattern would also match `axb`.
    expect(await messages("a_b")).toEqual(["a_b"]);
    // A lone backslash would be an unterminated escape.
    expect(await messages("\\")).toEqual(["path C:\\temp"]);
    expect(await messages("\\temp")).toEqual(["path C:\\temp"]);
  });

  test("search is case-insensitive, spans the documented columns, and never reads attributes", async () => {
    await seedEvent({
      message: "by message",
      action: "alpha.created",
      resourceType: "gadget",
      resourceId: "RES-42",
      createdAt: "2026-07-01 00:00:00+00"
    });
    await seedEvent({
      message: "secret lives only in attributes",
      attributes: { note: "needle-in-attributes" },
      createdAt: "2026-07-02 00:00:00+00"
    });

    const count = async (q: string) =>
      (await page({ q, limit: 50 })).items.length;

    expect(await count("ALPHA")).toBe(1);
    expect(await count("gadget")).toBe(1);
    expect(await count("res-42")).toBe(1);
    expect(await count("BY MESSAGE")).toBe(1);
    expect(await count("needle-in-attributes")).toBe(0);
  });

  test("search and the severity filter compose with paging", async () => {
    for (let i = 0; i < 15; i += 1) {
      await seedEvent({
        message: `login failed ${i}`,
        severity: i % 3 === 0 ? "critical" : "warning",
        createdAt: `2026-07-${String(i + 1).padStart(2, "0")} 08:00:00+00`
      });
    }
    await seedEvent({
      message: "unrelated",
      createdAt: "2026-07-20 00:00:00+00"
    });

    const first = await page({ q: "login", severity: "critical", limit: 3 });
    expect(first.items).toHaveLength(3);
    expect(first.items.every((item) => item.severity === "critical")).toBe(
      true
    );
    expect(first.nextCursor).not.toBeNull();

    const second = await page({
      q: "login",
      severity: "critical",
      limit: 3,
      cursor: cursorOf(first.nextCursor)
    });
    // 5 critical rows in total (i = 0, 3, 6, 9, 12): 3 then 2, nothing more.
    expect(second.items).toHaveLength(2);
    expect(second.nextCursor).toBeNull();
  });

  test("another tenant's rows never appear, with or without a search", async () => {
    await seedEvent({
      message: "mine needle",
      createdAt: "2026-07-01 00:00:00+00"
    });
    await seedEvent({
      tenantId: OTHER_TENANT,
      message: "theirs needle",
      createdAt: "2026-07-02 00:00:00+00"
    });

    expect((await page({ limit: 50 })).items.map((i) => i.message)).toEqual([
      "mine needle"
    ]);
    expect(
      (await page({ q: "needle", limit: 50 })).items.map((i) => i.message)
    ).toEqual(["mine needle"]);
  });

  test("the limit is bounded and a page is one query however many rows it holds", async () => {
    for (let i = 0; i < 130; i += 1) {
      await seedEvent({
        message: `row-${i}`,
        createdAt: `2026-01-01 00:00:00.${String(i).padStart(6, "0")}+00`
      });
    }

    const { result, queries } = await withTenantOrThrow(
      getRuntimeSql(),
      TENANT,
      (tx) =>
        countQueries(tx, (counting) =>
          listAuditEventsPage(counting as unknown as Bun.SQL, TENANT, {
            limit: 5000,
            q: "row",
            createdFrom: SEARCH_FROM
          })
        )
    );

    expect(result.items).toHaveLength(100);
    expect(result.nextCursor).not.toBeNull();
    // The page itself is one statement; a SEARCH adds two around it that bound its
    // statement time and put the previous value back (Issue #1966). Neither grows
    // with the rows, which is what this budget guards.
    expect(queries).toBe(3);
  });

  test("a list without a search is one statement and leaves statement_timeout alone", async () => {
    for (let i = 0; i < 10; i += 1) {
      await seedEvent({
        message: `row-${i}`,
        createdAt: `2026-01-01 00:00:00.${String(i).padStart(6, "0")}+00`
      });
    }

    const { queries } = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      countQueries(tx, (counting) =>
        listAuditEventsPage(counting as unknown as Bun.SQL, TENANT, {
          limit: 5
        })
      )
    );

    expect(queries).toBe(1);
  });

  describe("the time window of a search (Issue #1966)", () => {
    test("a search without a lower time bound is refused before any query", async () => {
      await seedEvent({
        message: "needle",
        createdAt: "2026-07-01 00:00:00+00"
      });

      await expect(
        withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
          listAuditEventsPage(tx, TENANT, { q: "needle" })
        )
      ).rejects.toBeInstanceOf(SearchWindowRequiredError);
    });

    test("only rows inside [createdFrom, createdTo] are searched, and the window also filters a list without q", async () => {
      await seedEvent({
        message: "needle old",
        createdAt: "2026-06-01 00:00:00+00"
      });
      await seedEvent({
        message: "needle middle",
        createdAt: "2026-07-01 00:00:00+00"
      });
      await seedEvent({
        message: "needle new",
        createdAt: "2026-08-01 00:00:00+00"
      });

      const messages = async (options: ListAuditEventsOptions) =>
        (await page({ limit: 50, ...options })).items.map(
          (item) => item.message
        );

      expect(
        await messages({
          q: "needle",
          createdFrom: new Date("2026-06-15T00:00:00Z")
        })
      ).toEqual(["needle new", "needle middle"]);
      expect(
        await messages({
          q: "needle",
          createdFrom: new Date("2026-06-15T00:00:00Z"),
          createdTo: new Date("2026-07-15T00:00:00Z")
        })
      ).toEqual(["needle middle"]);
      // The bounds are inclusive.
      expect(
        await messages({
          q: "needle",
          createdFrom: new Date("2026-07-01T00:00:00Z"),
          createdTo: new Date("2026-07-01T00:00:00Z")
        })
      ).toEqual(["needle middle"]);
      expect(
        await messages({ createdTo: new Date("2026-06-15T00:00:00Z") })
      ).toEqual(["needle old"]);
    });

    test("a search runs under the short statement budget and the previous value is put back", async () => {
      const seen = await withTenantOrThrow(
        getRuntimeSql(),
        TENANT,
        async (tx) => {
          const read = async () =>
            (
              (await tx`SELECT current_setting('statement_timeout') AS value`) as {
                value: string;
              }[]
            )[0]!.value;
          const before = await read();
          const inside = await withSearchStatementTimeout(tx, read);

          return { before, inside, after: await read() };
        }
      );

      expect(seen.inside).toBe("3s");
      expect(seen.after).toBe(seen.before);
    });
  });
});
