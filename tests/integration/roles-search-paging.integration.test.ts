/**
 * `/admin/roles` search and keyset paging, against a real PostgreSQL
 * (Issue #1727).
 *
 *  - THE ORDER IS THE DATABASE'S, THE CURSOR AGREES WITH IT. Role codes mixing
 *    case, digits, `_` and `-` sort under the column's collation; walking the
 *    pages forward must visit every role exactly once in that order, and
 *    walking back must retrace it. A cursor compared under a different
 *    collation than the ORDER BY would skip or repeat rows.
 *  - SEARCH TEXT IS DATA: `%`, `_` and `\` match themselves.
 *  - SOFT-DELETED ROLES NEVER APPEAR, and the permission count is the page's
 *    own aggregate (one query).
 *  - "MORE" IS PROVEN: a list ending exactly on a page boundary offers no Next.
 *  - RLS decides what exists: another tenant's roles never appear.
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
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  decodeNameCursor,
  type NameCursor
} from "../../src/modules/_shared/keyset-search";
import {
  listRolesPage,
  type ListRolesPageOptions
} from "../../src/modules/identity-access/application/access-directory";

const TENANT = "f1727e00-0000-4000-8000-000000000001";
const OTHER_TENANT = "f1727e00-0000-4000-8000-000000000002";

async function seedRole(input: {
  tenantId?: string;
  code: string;
  name?: string;
  deleted?: boolean;
}): Promise<string> {
  const rows = (await getAdminSql()`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name, deleted_at)
    VALUES (${input.tenantId ?? TENANT}, ${input.code}, ${input.name ?? input.code},
            ${input.deleted ? new Date() : null})
    RETURNING id
  `) as Array<{ id: string }>;
  return rows[0]!.id;
}

function page(options: ListRolesPageOptions) {
  return withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
    listRolesPage(tx, TENANT, options)
  );
}

function cursorOf(raw: string | null): NameCursor {
  const decoded = raw === null ? null : decodeNameCursor(raw);
  expect(decoded).not.toBeNull();
  return decoded!;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("roles search and keyset paging (Issue #1727)", () => {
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
      [TENANT, "roles-page"],
      [OTHER_TENANT, "roles-page-other"]
    ] as const) {
      await admin`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${id}, ${code}, ${code})
      `;
    }
  });

  const AWKWARD_CODES = [
    "a_b",
    "a-b",
    "a.b",
    "A1",
    "a1",
    "a10",
    "a2",
    "B",
    "b",
    "role|pipe",
    "role.dot",
    "z",
    "Z",
    "é",
    "e",
    "f"
  ];

  test("walking forward visits every role once in the database's order, and Previous retraces it", async () => {
    for (const code of AWKWARD_CODES) await seedRole({ code });

    const everything = (await page({ limit: 100 })).items.map(
      (r) => r.roleCode
    );
    expect(everything).toHaveLength(AWKWARD_CODES.length);

    const seen: string[] = [];
    let cursor: NameCursor | null = null;
    let pages = 0;
    do {
      const result = await page({ limit: 3, cursor });
      seen.push(...result.items.map((r) => r.roleCode));
      cursor = result.nextCursor === null ? null : cursorOf(result.nextCursor);
      pages += 1;
    } while (cursor !== null && pages < 20);

    expect(pages).toBe(6);
    expect(seen).toEqual(everything);

    // Back from the last page to the first.
    let back: string[][] = [];
    let current = await page({ limit: 3, cursor: null });
    while (current.nextCursor !== null) {
      current = await page({ limit: 3, cursor: cursorOf(current.nextCursor) });
    }
    while (current.prevCursor !== null) {
      back.unshift(current.items.map((r) => r.roleCode));
      current = await page({ limit: 3, cursor: cursorOf(current.prevCursor) });
    }
    back.unshift(current.items.map((r) => r.roleCode));
    expect(back.flat()).toEqual(everything);
    expect(current.prevCursor).toBeNull();
  });

  test("the first page offers no Previous, and a list ending on a page boundary offers no Next", async () => {
    for (let i = 0; i < 20; i += 1) {
      await seedRole({ code: `role-${String(i).padStart(2, "0")}` });
    }

    const first = await page({ limit: 10 });
    expect(first.prevCursor).toBeNull();
    expect(first.nextCursor).not.toBeNull();

    const second = await page({
      limit: 10,
      cursor: cursorOf(first.nextCursor)
    });
    expect(second.items).toHaveLength(10);
    expect(second.nextCursor).toBeNull();
    expect(second.prevCursor).not.toBeNull();
  });

  test("search treats %, _ and backslash as ordinary characters, over code and name", async () => {
    await seedRole({ code: "pct", name: "100% sure" });
    await seedRole({ code: "und", name: "a_b" });
    await seedRole({ code: "axb", name: "axb" });
    await seedRole({ code: "bsl", name: "C:\\temp" });
    await seedRole({ code: "plain", name: "plain" });
    await seedRole({ code: "Finance-Lead", name: "Lead" });

    const codes = async (q: string) =>
      (await page({ q, limit: 50 })).items.map((r) => r.roleCode);

    expect(await codes("%")).toEqual(["pct"]);
    expect(await codes("a_b")).toEqual(["und"]);
    expect(await codes("\\")).toEqual(["bsl"]);
    expect(await codes("FINANCE")).toEqual(["Finance-Lead"]);
    expect(await codes("lead")).toEqual(["Finance-Lead"]);
  });

  test("search composes with paging", async () => {
    for (let i = 0; i < 13; i += 1) {
      await seedRole({ code: `ops-${String(i).padStart(2, "0")}` });
    }
    for (let i = 0; i < 4; i += 1) {
      await seedRole({ code: `hr-${i}` });
    }

    const first = await page({ q: "ops", limit: 5 });
    expect(first.items).toHaveLength(5);
    const second = await page({
      q: "ops",
      limit: 5,
      cursor: cursorOf(first.nextCursor)
    });
    const third = await page({
      q: "ops",
      limit: 5,
      cursor: cursorOf(second.nextCursor)
    });
    expect(third.items).toHaveLength(3);
    expect(third.nextCursor).toBeNull();
  });

  test("soft-deleted roles and another tenant's roles never appear", async () => {
    await seedRole({ code: "live-needle" });
    await seedRole({ code: "gone-needle", deleted: true });
    await seedRole({ tenantId: OTHER_TENANT, code: "theirs-needle" });

    expect((await page({ limit: 50 })).items.map((r) => r.roleCode)).toEqual([
      "live-needle"
    ]);
    expect(
      (await page({ q: "needle", limit: 50 })).items.map((r) => r.roleCode)
    ).toEqual(["live-needle"]);
  });

  test("the permission count is the page's own aggregate, and a page is one query within a bounded limit", async () => {
    for (let i = 0; i < 130; i += 1) {
      await seedRole({ code: `r-${String(i).padStart(3, "0")}` });
    }

    const { result, queries } = await withTenantOrThrow(
      getRuntimeSql(),
      TENANT,
      (tx) =>
        countQueries(tx, (counting) =>
          listRolesPage(counting as unknown as Bun.SQL, TENANT, {
            limit: 5000
          })
        )
    );

    expect(result.items).toHaveLength(100);
    expect(result.nextCursor).not.toBeNull();
    expect(result.items.every((r) => r.permissionCount === 0)).toBe(true);
    expect(queries).toBe(1);
  });
});
