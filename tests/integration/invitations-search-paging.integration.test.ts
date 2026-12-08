/**
 * `/admin/invitations` search and keyset paging, against a real PostgreSQL
 * (Issue #1727, slice 2).
 *
 * The guarantees that matter and that only a database can show:
 *
 *  - SEARCH MATCHES WHAT THE PAGE SHOWS, AND NOT THE ADDRESS. The list masks
 *    the invitee's address; a search that matched the raw value would undo the
 *    masking one character at a time. Searching a distinctive fragment of an
 *    address must find nothing.
 *  - `%`, `_` and `\` are ordinary characters in `q`.
 *  - A role-code match works through the policy join and does not multiply rows
 *    (an invitation carrying two matching roles is listed once).
 *  - The cursor keeps microseconds: a batch sharing one `created_at` is walked
 *    exactly once across a page boundary that falls inside it.
 *  - Both directions work, "more" is proven by `limit + 1`, and the legacy
 *    forward-only `listInvitations` keeps its shape.
 *  - RLS decides what exists: another tenant's invitations never appear.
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
  decodeDirectionalCursor,
  type DirectionalCursor
} from "../../src/modules/_shared/keyset-search";
import {
  listInvitations,
  listInvitationsPage,
  type ListInvitationsPageOptions
} from "../../src/modules/identity-access/application/invitation-admin";

const TENANT = "f1727100-0000-4000-8000-000000000001";
const OTHER_TENANT = "f1727100-0000-4000-8000-000000000002";
const INVITER = "f1727100-0000-4000-8000-0000000000a1";
const OTHER_INVITER = "f1727100-0000-4000-8000-0000000000a2";
const EDITOR_ROLE = "f1727100-0000-4000-8000-0000000000b1";
const AUTHOR_ROLE = "f1727100-0000-4000-8000-0000000000b2";

const SHARED_AT = "2026-07-17 10:00:00.029058+00";

async function seedTenantUser(
  tenantId: string,
  id: string,
  label: string
): Promise<void> {
  const admin = getAdminSql();
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${label})
    RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`${label}@example.test`}, 'x')
    RETURNING id
  `) as { id: string }[];
  await admin`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
    VALUES (${id}, ${tenantId}, ${identity[0]!.id})
  `;
}

let sequence = 0;

async function seedInvitation(input: {
  tenantId?: string;
  displayName: string;
  address?: string;
  status?: "pending" | "accepted" | "revoked" | "expired";
  createdAt: string;
  roleIds?: string[];
}): Promise<string> {
  sequence += 1;
  const tenantId = input.tenantId ?? TENANT;
  const status = input.status ?? "pending";
  const inviter = tenantId === TENANT ? INVITER : OTHER_INVITER;
  const rows = (await getAdminSql()`
    INSERT INTO awcms_invitations
      (tenant_id, login_identifier, display_name, token_hash, status,
       invited_by_tenant_user_id, issued_at, expires_at, created_at, updated_at,
       accepted_at, accepted_tenant_user_id, revoked_at, revoked_by_tenant_user_id)
    VALUES (${tenantId}, ${input.address ?? `invitee${sequence}@example.test`},
            ${input.displayName}, ${`hash-${sequence}`}, ${status},
            ${inviter},
            ${input.createdAt}::timestamptz,
            ${input.createdAt}::timestamptz + interval '7 days',
            ${input.createdAt}::timestamptz, ${input.createdAt}::timestamptz,
            ${status === "accepted" ? input.createdAt : null}::timestamptz,
            ${status === "accepted" ? inviter : null}::uuid,
            ${status === "revoked" ? input.createdAt : null}::timestamptz,
            ${status === "revoked" ? inviter : null}::uuid)
    RETURNING id
  `) as { id: string }[];
  const id = rows[0]!.id;

  for (const roleId of input.roleIds ?? []) {
    await getAdminSql()`
      INSERT INTO awcms_invitation_policies
        (tenant_id, invitation_id, role_id, scope_type, scope_id)
      VALUES (${tenantId}, ${id}, ${roleId}, 'tenant', ${tenantId})
    `;
  }

  return id;
}

function page(options: ListInvitationsPageOptions) {
  return withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
    listInvitationsPage(tx, TENANT, options)
  );
}

function cursorOf(raw: string | null): DirectionalCursor {
  const decoded = raw === null ? null : decodeDirectionalCursor(raw);
  expect(decoded).not.toBeNull();
  return decoded!;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("invitations search and keyset paging (Issue #1727)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    sequence = 0;
    const admin = getAdminSql();
    for (const [id, code] of [
      [TENANT, "inv-page"],
      [OTHER_TENANT, "inv-page-other"]
    ] as const) {
      await admin`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${id}, ${code}, ${code})
      `;
    }
    await seedTenantUser(TENANT, INVITER, "inviter");
    await seedTenantUser(OTHER_TENANT, OTHER_INVITER, "other-inviter");
    await admin`
      INSERT INTO awcms_roles (id, tenant_id, role_code, role_name)
      VALUES (${EDITOR_ROLE}, ${TENANT}, 'editor', 'Editor'),
             (${AUTHOR_ROLE}, ${TENANT}, 'editor-author', 'Author')
    `;
  });

  test("search matches display name and role codes, and never the address", async () => {
    await seedInvitation({
      displayName: "Rina Wulandari",
      address: "zzdistinctive@example.test",
      createdAt: "2026-07-01 00:00:00+00"
    });
    await seedInvitation({
      displayName: "Budi",
      roleIds: [EDITOR_ROLE],
      createdAt: "2026-07-02 00:00:00+00"
    });

    const names = async (q: string) =>
      (await page({ q, limit: 50 })).invitations.map((i) => i.displayName);

    expect(await names("RINA")).toEqual(["Rina Wulandari"]);
    expect(await names("editor")).toEqual(["Budi"]);
    // The address is masked in the list, so it must not be searchable: this is
    // what keeps the masking from being undone one character at a time.
    expect(await names("zzdistinctive")).toEqual([]);
    expect(await names("example.test")).toEqual([]);
  });

  test("an invitation carrying two matching roles is listed once", async () => {
    await seedInvitation({
      displayName: "Two roles",
      roleIds: [EDITOR_ROLE, AUTHOR_ROLE],
      createdAt: "2026-07-01 00:00:00+00"
    });

    const result = await page({ q: "editor", limit: 50 });

    expect(result.invitations).toHaveLength(1);
    expect(result.invitations[0]!.roleCodes).toEqual([
      "editor",
      "editor-author"
    ]);
  });

  test("%, _ and backslash in q are ordinary characters", async () => {
    await seedInvitation({
      displayName: "100% sure",
      createdAt: "2026-07-01 00:00:00+00"
    });
    await seedInvitation({
      displayName: "a_b",
      createdAt: "2026-07-02 00:00:00+00"
    });
    await seedInvitation({
      displayName: "axb",
      createdAt: "2026-07-03 00:00:00+00"
    });
    await seedInvitation({
      displayName: "plain",
      createdAt: "2026-07-04 00:00:00+00"
    });

    const names = async (q: string) =>
      (await page({ q, limit: 50 })).invitations.map((i) => i.displayName);

    expect(await names("%")).toEqual(["100% sure"]);
    expect(await names("a_b")).toEqual(["a_b"]);
    expect(await names("\\")).toEqual([]);
  });

  test("walking forward visits every invitation once across a shared-microsecond batch, and Previous goes back", async () => {
    for (let i = 0; i < 7; i += 1) {
      await seedInvitation({
        displayName: `shared-${i}`,
        createdAt: SHARED_AT
      });
    }
    for (let i = 0; i < 5; i += 1) {
      await seedInvitation({
        displayName: `distinct-${i}`,
        createdAt: `2026-07-${String(i + 1).padStart(2, "0")} 08:00:00.000001+00`
      });
    }

    const seen: string[] = [];
    const pages: string[][] = [];
    let cursor: DirectionalCursor | null = null;
    let safety = 0;
    let lastPrev: string | null = null;
    do {
      const result = await page({ limit: 4, cursor });
      pages.push(result.invitations.map((i) => i.id));
      seen.push(...result.invitations.map((i) => i.displayName));
      lastPrev = result.prevCursor;
      cursor = result.nextCursor === null ? null : cursorOf(result.nextCursor);
      safety += 1;
    } while (cursor !== null && safety < 10);

    // 12 rows, limit 4: the boundary of page 1 falls INSIDE the shared batch.
    expect(pages).toHaveLength(3);
    expect(seen).toHaveLength(12);
    expect(new Set(seen).size).toBe(12);

    // Previous from the last page returns page 2, exactly.
    const back = await page({ limit: 4, cursor: cursorOf(lastPrev) });
    expect(back.invitations.map((i) => i.id)).toEqual(pages[1]!);
  });

  test("a list that ends exactly on a page boundary offers no Next; the first page no Previous", async () => {
    for (let i = 0; i < 8; i += 1) {
      await seedInvitation({
        displayName: `row-${i}`,
        createdAt: `2026-07-${String(i + 1).padStart(2, "0")} 08:00:00+00`
      });
    }

    const first = await page({ limit: 4 });
    expect(first.prevCursor).toBeNull();
    const second = await page({ limit: 4, cursor: cursorOf(first.nextCursor) });
    expect(second.invitations).toHaveLength(4);
    expect(second.nextCursor).toBeNull();
  });

  test("status composes with search, and another tenant's rows never appear", async () => {
    await seedInvitation({
      displayName: "mine pending",
      createdAt: "2026-07-01 00:00:00+00"
    });
    await seedInvitation({
      displayName: "mine revoked",
      status: "revoked",
      createdAt: "2026-07-02 00:00:00+00"
    });
    await seedInvitation({
      tenantId: OTHER_TENANT,
      displayName: "theirs revoked",
      status: "revoked",
      createdAt: "2026-07-03 00:00:00+00"
    });

    expect(
      (
        await page({ status: "revoked", q: "revoked", limit: 50 })
      ).invitations.map((i) => i.displayName)
    ).toEqual(["mine revoked"]);
  });

  test("the limit is bounded, a page is one query, and the legacy forward shape is intact", async () => {
    for (let i = 0; i < 130; i += 1) {
      await seedInvitation({
        displayName: `row-${i}`,
        createdAt: `2026-01-01 00:00:00.${String(i).padStart(6, "0")}+00`
      });
    }

    const { result, queries } = await withTenantOrThrow(
      getRuntimeSql(),
      TENANT,
      (tx) =>
        countQueries(tx, (counting) =>
          listInvitationsPage(counting as unknown as Bun.SQL, TENANT, {
            limit: 5000,
            q: "row"
          })
        )
    );
    expect(result.invitations).toHaveLength(100);
    expect(result.nextCursor).not.toBeNull();
    expect(queries).toBe(1);

    const legacy = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      listInvitations(tx, TENANT)
    );
    expect(Object.keys(legacy).sort()).toEqual(["invitations", "nextCursor"]);
    expect(legacy.invitations).toHaveLength(100);
  });
});
