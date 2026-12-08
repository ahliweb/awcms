/**
 * `/admin/users` search and keyset paging, against a real PostgreSQL
 * (Issue #1727, ADR-0149).
 *
 * The decision under test (owner, 9 December 2026): the search matches the
 * profile DISPLAY NAME as a substring, and a login identifier ONLY when the
 * whole normalized identifier is typed. Never part of an identifier.
 *
 *  - A SUBSTRING OF AN EMAIL FINDS NOBODY (local part, domain, prefix). This is
 *    the enumeration oracle the decision exists to close.
 *  - THE FULL ADDRESS FINDS EXACTLY ITS USER, case- and space-insensitively.
 *  - THE ANSWER HAS THE SAME SHAPE whether the address exists or not, and
 *    never crosses a tenant: an address that exists only in another tenant
 *    returns exactly what an address that exists nowhere returns.
 *  - THE LOGIN IDENTIFIER IS STILL MASKED, and the cursor carries only an id
 *    (no name, no address).
 *  - KEYSET PAGING in all three sort keys and both directions visits every
 *    user once and Previous retraces it; the first page offers no Previous and
 *    a list ending on a boundary offers no Next.
 *  - FILTERS (status, role) compose with search and paging; a page is one
 *    query.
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
  decodeIdCursor,
  type IdCursor
} from "../../src/modules/_shared/keyset-search";
import {
  listTenantUsersPage,
  type ListTenantUsersPageOptions
} from "../../src/modules/identity-access/application/access-directory";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";

const TENANT = "f1727f00-0000-4000-8000-000000000001";
const OTHER_TENANT = "f1727f00-0000-4000-8000-000000000002";
const ROLE_ID = "f1727f00-0000-4000-8000-0000000000a1";

type Seeded = { id: string };

async function seedUser(input: {
  tenantId?: string;
  name: string;
  email: string;
  status?: "active" | "inactive";
}): Promise<Seeded> {
  const admin = getAdminSql();
  const tenantId = input.tenantId ?? TENANT;

  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${input.name})
    RETURNING id
  `) as { id: string }[];

  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${input.email}, 'x')
    RETURNING id
  `) as { id: string }[];

  const user = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id, status)
    VALUES (${tenantId}, ${identity[0]!.id}, ${input.status ?? "active"})
    RETURNING id
  `) as { id: string }[];

  return { id: user[0]!.id };
}

/** Names are included by default; the permission gate has its own tests below. */
function page(options: ListTenantUsersPageOptions) {
  return withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
    listTenantUsersPage(tx, TENANT, { includeNames: true, ...options })
  );
}

function cursorOf(raw: string | null): IdCursor {
  const decoded = raw === null ? null : decodeIdCursor(raw);
  expect(decoded).not.toBeNull();
  return decoded!;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("users search and keyset paging (Issue #1727)", () => {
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
      [TENANT, "users-page"],
      [OTHER_TENANT, "users-page-other"]
    ] as const) {
      await admin`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${id}, ${code}, ${code})
      `;
    }
    await admin`
      INSERT INTO awcms_roles (id, tenant_id, role_code, role_name)
      VALUES (${ROLE_ID}, ${TENANT}, 'editor', 'Editor')
    `;
  });

  test("a SUBSTRING or prefix of an identifier finds nobody; a display-name substring does", async () => {
    await seedUser({ name: "Rina Wijaya", email: "rina.wijaya@corp.example" });
    await seedUser({
      name: "Budi Santoso",
      email: "budi@secret-domain.example"
    });

    const names = async (q: string) =>
      (await page({ q, limit: 50 })).items.map((u) => u.displayName);

    // Local part, prefix, domain, TLD fragment, and a fragment that is ALSO in
    // the display name's neighbourhood: none may match through the address.
    expect(await names("wijaya@corp")).toEqual([]);
    expect(await names("rina.wij")).toEqual([]);
    expect(await names("secret-domain")).toEqual([]);
    expect(await names("corp.example")).toEqual([]);
    expect(await names("@")).toEqual([]);
    expect(await names("budi@")).toEqual([]);
    // The display name is searchable as a case-insensitive substring.
    expect(await names("RINA")).toEqual(["Rina Wijaya"]);
    expect(await names("santo")).toEqual(["Budi Santoso"]);
  });

  test("the FULL address finds exactly its user, case- and space-insensitively", async () => {
    await seedUser({ name: "Rina Wijaya", email: "rina.wijaya@corp.example" });
    await seedUser({ name: "Budi Santoso", email: "budi@corp.example" });

    const names = async (q: string) =>
      (await page({ q, limit: 50 })).items.map((u) => u.displayName);

    expect(await names("rina.wijaya@corp.example")).toEqual(["Rina Wijaya"]);
    expect(await names("  Rina.Wijaya@CORP.example  ")).toEqual([
      "Rina Wijaya"
    ]);
    // Off by one character on either end: not the full address.
    expect(await names("ina.wijaya@corp.example")).toEqual([]);
    expect(await names("rina.wijaya@corp.exampl")).toEqual([]);
  });

  test("an address that exists only in another tenant answers exactly like one that exists nowhere", async () => {
    await seedUser({ name: "Mine", email: "mine@corp.example" });
    await seedUser({
      tenantId: OTHER_TENANT,
      name: "Theirs",
      email: "theirs@corp.example"
    });

    const elsewhere = await page({ q: "theirs@corp.example", limit: 50 });
    const nowhere = await page({ q: "nobody@nowhere.example", limit: 50 });

    expect(elsewhere).toEqual(nowhere);
    expect(elsewhere).toEqual({
      items: [],
      nextCursor: null,
      prevCursor: null
    });
    // And the other tenant's display name never matches either.
    expect((await page({ q: "Theirs", limit: 50 })).items).toEqual([]);
  });

  test("the identifier stays masked and the cursor carries only an id", async () => {
    for (let i = 0; i < 4; i += 1) {
      await seedUser({
        name: `Person ${i}`,
        email: `person.number${i}@corp.example`
      });
    }

    const first = await page({ limit: 2 });
    for (const item of first.items) {
      expect(item.loginIdentifierMasked).not.toContain("person.number");
      expect(item.loginIdentifierMasked).toContain("@corp.example");
    }

    const decoded = Buffer.from(
      (first.nextCursor ?? "").replace(/^b\./, ""),
      "base64url"
    ).toString("utf8");
    expect(decoded).toMatch(/^i:[0-9a-f-]{36}$/);
    expect(decoded).not.toContain("corp.example");
    expect(decoded).not.toContain("Person");
  });

  test("every sort key and direction walks every user once, and Previous retraces it", async () => {
    const people = [
      ["Ayu", "ayu@x.example", "active"],
      ["ayu", "AYU2@x.example", "inactive"],
      ["Bima", "bima@x.example", "active"],
      ["Citra", "citra@x.example", "inactive"],
      ["Dewi", "dewi@x.example", "active"],
      ["Eko", "eko@x.example", "active"],
      ["Fajar", "fajar@x.example", "inactive"],
      ["Gita", "gita@x.example", "active"],
      ["Hana", "hana@x.example", "active"],
      ["Indra", "indra@x.example", "inactive"],
      ["Joko", "joko@x.example", "active"]
    ] as const;
    for (const [name, email, status] of people) {
      await seedUser({ name, email, status });
    }

    for (const sort of ["identifier", "name", "status"] as const) {
      for (const dir of ["asc", "desc"] as const) {
        const everything = (await page({ sort, dir, limit: 100 })).items.map(
          (u) => u.id
        );
        expect(everything).toHaveLength(people.length);

        const seen: string[] = [];
        let cursor: IdCursor | null = null;
        let pages = 0;
        do {
          const result = await page({ sort, dir, limit: 3, cursor });
          seen.push(...result.items.map((u) => u.id));
          cursor =
            result.nextCursor === null ? null : cursorOf(result.nextCursor);
          pages += 1;
        } while (cursor !== null && pages < 20);

        expect({ sort, dir, pages }).toEqual({ sort, dir, pages: 4 });
        expect({ sort, dir, seen }).toEqual({ sort, dir, seen: everything });

        // Back from the last page.
        let current = await page({ sort, dir, limit: 3 });
        while (current.nextCursor !== null) {
          current = await page({
            sort,
            dir,
            limit: 3,
            cursor: cursorOf(current.nextCursor)
          });
        }
        const back: string[][] = [];
        while (current.prevCursor !== null) {
          back.unshift(current.items.map((u) => u.id));
          current = await page({
            sort,
            dir,
            limit: 3,
            cursor: cursorOf(current.prevCursor)
          });
        }
        back.unshift(current.items.map((u) => u.id));
        expect({ sort, dir, back: back.flat() }).toEqual({
          sort,
          dir,
          back: everything
        });
      }
    }
  });

  test("the first page offers no Previous, and a list ending on a page boundary offers no Next", async () => {
    for (let i = 0; i < 20; i += 1) {
      await seedUser({
        name: `User ${String(i).padStart(2, "0")}`,
        email: `u${i}@x.example`
      });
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

  test("status and role filters compose with search and paging", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 9; i += 1) {
      const user = await seedUser({
        name: `Staff ${i}`,
        email: `s${i}@x.example`,
        status: i % 3 === 0 ? "inactive" : "active"
      });
      ids.push(user.id);
    }
    // Staff 0..4 hold the editor role.
    for (const id of ids.slice(0, 5)) {
      await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
        grantRolePolicy(tx, TENANT, {
          tenantUserId: id,
          roleId: ROLE_ID,
          grantedByTenantUserId: null,
          reason: "users search fixture"
        })
      );
    }

    expect((await page({ status: "inactive", limit: 50 })).items).toHaveLength(
      3
    );
    const editors = await page({ role: "editor", limit: 50 });
    expect(editors.items).toHaveLength(5);
    expect(editors.items.every((u) => u.roles.includes("editor"))).toBe(true);
    // Roles are still reported for every user, filtered or not.
    expect(
      (await page({ role: "editor", status: "active", limit: 50 })).items.map(
        (u) => u.displayName
      )
    ).toEqual(["Staff 1", "Staff 2", "Staff 4"]);
    expect((await page({ role: "no-such-role", limit: 50 })).items).toEqual([]);

    const first = await page({ role: "editor", q: "Staff", limit: 2 });
    expect(first.items).toHaveLength(2);
    const second = await page({
      role: "editor",
      q: "Staff",
      limit: 2,
      cursor: cursorOf(first.nextCursor)
    });
    const third = await page({
      role: "editor",
      q: "Staff",
      limit: 2,
      cursor: cursorOf(second.nextCursor)
    });
    expect(third.items).toHaveLength(1);
    expect(third.nextCursor).toBeNull();
  });

  test("search treats %, _ and backslash as ordinary characters", async () => {
    await seedUser({ name: "100% Sure", email: "a@x.example" });
    await seedUser({ name: "a_b", email: "b@x.example" });
    await seedUser({ name: "axb", email: "c@x.example" });
    await seedUser({ name: "C:\\temp", email: "d@x.example" });
    await seedUser({ name: "Plain", email: "e@x.example" });

    const names = async (q: string) =>
      (await page({ q, limit: 50 })).items.map((u) => u.displayName);

    expect(await names("%")).toEqual(["100% Sure"]);
    expect(await names("a_b")).toEqual(["a_b"]);
    expect(await names("\\")).toEqual(["C:\\temp"]);
  });

  test("an anchor from another tenant yields an empty page, not a leak or the first page", async () => {
    await seedUser({ name: "Mine", email: "mine@x.example" });
    const theirs = await seedUser({
      tenantId: OTHER_TENANT,
      name: "Theirs",
      email: "theirs@x.example"
    });

    const result = await page({
      cursor: { direction: "after", id: theirs.id },
      limit: 50
    });

    expect(result.items).toEqual([]);
  });

  test("the limit is bounded and a page is one query however many rows it holds", async () => {
    const admin = getAdminSql();
    await admin`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      SELECT ${TENANT}, 'person', 'Bulk ' || g FROM generate_series(1, 130) g
    `;
    await admin`
      INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
      SELECT ${TENANT}, id, 'bulk' || substr(display_name, 6) || '@x.example', 'x'
      FROM awcms_profiles WHERE tenant_id = ${TENANT}
    `;
    await admin`
      INSERT INTO awcms_tenant_users (tenant_id, identity_id)
      SELECT ${TENANT}, id FROM awcms_identities WHERE tenant_id = ${TENANT}
    `;

    const { result, queries } = await withTenantOrThrow(
      getRuntimeSql(),
      TENANT,
      (tx) =>
        countQueries(tx, (counting) =>
          listTenantUsersPage(counting as unknown as Bun.SQL, TENANT, {
            includeNames: true,
            limit: 5000,
            q: "Bulk"
          })
        )
    );

    expect(result.items).toHaveLength(100);
    expect(result.nextCursor).not.toBeNull();
    // `activeRoleGrants(tx, …)` is a nested fragment: the counting proxy sees
    // its tagged-template call, but Bun.SQL splices it into the ONE statement
    // (see grant-source.ts). 130 users make a per-row query blow past 2.
    expect(queries).toBeLessThanOrEqual(2);
  });

  test("an SSO just-in-time profile (display_name = the address) is NOT a name: no substring oracle, and the Name is masked", async () => {
    // `tenant-sso.ts` creates a JIT profile with `display_name = email`.
    await seedUser({
      name: "rina.wijaya@corp.example",
      email: "rina.wijaya@corp.example"
    });
    // A JIT profile whose address was later re-cased/spaced still equals it.
    await seedUser({
      name: " Budi.Santoso@CORP.example ",
      email: "budi.santoso@corp.example"
    });
    await seedUser({ name: "Rina Real Name", email: "other@corp.example" });

    const found = async (q: string) =>
      (await page({ q, limit: 50 })).items.map((u) => u.displayName);

    // Substrings of the address, through the NAME branch, find nobody.
    expect(await found("wijaya@co")).toEqual([]);
    expect(await found("rina.wijaya")).toEqual([]);
    expect(await found("santoso")).toEqual([]);
    expect(await found("corp.example")).toEqual([]);
    // A genuine name containing the same letters still matches.
    expect(await found("Real Name")).toEqual(["Rina Real Name"]);
    // The full address still finds its user, and the Name shown is masked.
    const exact = (await page({ q: "rina.wijaya@corp.example", limit: 50 }))
      .items;
    expect(exact).toHaveLength(1);
    expect(exact[0]!.displayName).not.toContain("rina.wijaya");
    expect(exact[0]!.displayName).toContain("@corp.example");
    const all = (await page({ limit: 50 })).items;
    for (const item of all) {
      expect(item.displayName).not.toMatch(/wijaya|santoso/i);
    }
  });

  test("each guard stands alone: an ALIAS address as the name, a non-email name equal to the identifier, a full-width at-sign", async () => {
    // (a) the name is an address that is NOT the login: only the `@` guard applies.
    await seedUser({
      name: "dodo.alias@other.example",
      email: "dodo@corp.example"
    });
    // (b) a non-email identifier used as the name: only the equality guard applies.
    await seedUser({ name: "ekauser123", email: "ekauser123" });
    // (c) U+FF20 full-width at-sign, login differs: only NFKC makes `@` visible.
    await seedUser({
      name: "fifi\uFF20corp.example",
      email: "fifi.login@corp.example"
    });

    const names = async (q: string) =>
      (await page({ q, limit: 50 })).items.map((u) => u.displayName);

    expect(await names("alias@oth")).toEqual([]);
    expect(await names("kauser1")).toEqual([]);
    expect(await names("ifi\uFF20cor")).toEqual([]);
    expect(await names("ifi@cor")).toEqual([]);

    const shown = (await page({ limit: 50 })).items.map((u) => u.displayName);
    expect(shown).toHaveLength(3);
    for (const name of shown) {
      expect(name).not.toMatch(/alias|kauser1|fifi/);
    }
  });

  test("without the profile read permission the name is neither shown, searched nor sorted", async () => {
    // The name order (Amy, Zed) is the REVERSE of the identifier order (aa, zz),
    // so a `sort=name` that is honoured without permission is visible.
    await seedUser({ name: "Zed Zebra", email: "aa@x.example" });
    await seedUser({ name: "Amy Ant", email: "zz@x.example" });

    const closed = (opts: ListTenantUsersPageOptions) =>
      withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
        listTenantUsersPage(tx, TENANT, opts)
      );

    const byName = await closed({ q: "Zebra", limit: 50 });
    expect(byName.items).toEqual([]);
    const all = await closed({ limit: 50 });
    expect(all.items.map((u) => u.displayName)).toEqual([null, null]);
    // `sort=name` would leak the order of names: it falls back to the identifier.
    const sortedByName = await closed({ sort: "name", dir: "asc", limit: 50 });
    const sortedById = await closed({
      sort: "identifier",
      dir: "asc",
      limit: 50
    });
    expect(sortedByName.items.map((u) => u.id)).toEqual(
      sortedById.items.map((u) => u.id)
    );
    // The exact identifier still works.
    expect((await closed({ q: "zz@x.example", limit: 50 })).items).toHaveLength(
      1
    );
    // And with the permission the name is found.
    expect((await page({ q: "Zebra", limit: 50 })).items).toHaveLength(1);
  });
});
