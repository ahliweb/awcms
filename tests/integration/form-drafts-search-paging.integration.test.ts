/**
 * `/admin/form-drafts` search and keyset paging, against a real PostgreSQL
 * (Issue #1727, slice 3).
 *
 * The list is ordered by `updated_at`, not `created_at`, so the proof that
 * matters here is that the cursor carries the MICROSECONDS of THAT column: a
 * batch of drafts sharing one `updated_at` is walked exactly once across a page
 * boundary that falls inside it.
 *
 * Also pinned:
 *  - `_` in `q` is a literal underscore (module keys are full of them) and `%`
 *    is a literal percent, matched in `resource_id`.
 *  - search never reads the `payload` (it is whatever the owning wizard stored).
 *  - "more" is proven by `limit + 1`; both directions work; the limit is bounded
 *    and a page is one query; RLS hides other tenants' drafts; soft-deleted
 *    drafts stay hidden; the legacy `listFormDrafts` keeps returning an array.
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
  listFormDrafts,
  listFormDraftsPage,
  type ListFormDraftsPageOptions
} from "../../src/modules/form-drafts/application/form-draft-directory";

const TENANT = "f1727200-0000-4000-8000-000000000001";
const OTHER_TENANT = "f1727200-0000-4000-8000-000000000002";
const ACTOR = "f1727200-0000-4000-8000-0000000000a1";

const SHARED_AT = "2026-07-17 10:00:00.029058+00";

async function seedDraft(input: {
  tenantId?: string;
  moduleKey?: string;
  wizardKey?: string;
  resourceType?: string;
  resourceId?: string | null;
  status?: "draft" | "submitted" | "abandoned" | "expired";
  payload?: Record<string, unknown>;
  updatedAt: string;
  deleted?: boolean;
}): Promise<string> {
  const rows = (await getAdminSql()`
    INSERT INTO awcms_form_drafts
      (tenant_id, module_key, wizard_key, resource_type, resource_id,
       current_step, payload, status, created_by, updated_by,
       created_at, updated_at, deleted_at)
    VALUES (${input.tenantId ?? TENANT}, ${input.moduleKey ?? "blog_content"},
            ${input.wizardKey ?? "post_composer"}, ${input.resourceType ?? "post"},
            ${input.resourceId ?? null}, 'step_1',
            ${JSON.stringify(input.payload ?? {})}::jsonb, ${input.status ?? "draft"},
            ${ACTOR}, ${ACTOR}, ${input.updatedAt}::timestamptz,
            ${input.updatedAt}::timestamptz,
            ${input.deleted ? input.updatedAt : null}::timestamptz)
    RETURNING id
  `) as { id: string }[];
  return rows[0]!.id;
}

function page(options: ListFormDraftsPageOptions) {
  return withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
    listFormDraftsPage(tx, TENANT, options)
  );
}

function cursorOf(raw: string | null): DirectionalCursor {
  const decoded = raw === null ? null : decodeDirectionalCursor(raw);
  expect(decoded).not.toBeNull();
  return decoded!;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("form drafts search and keyset paging (Issue #1727)", () => {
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
      [TENANT, "fd-page"],
      [OTHER_TENANT, "fd-page-other"]
    ] as const) {
      await admin`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${id}, ${code}, ${code})
      `;
    }
    const profile = (await admin`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${TENANT}, 'person', 'Actor')
      RETURNING id
    `) as { id: string }[];
    const identity = (await admin`
      INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
      VALUES (${TENANT}, ${profile[0]!.id}, 'fd-actor@example.test', 'x')
      RETURNING id
    `) as { id: string }[];
    await admin`
      INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
      VALUES (${ACTOR}, ${TENANT}, ${identity[0]!.id})
    `;
  });

  test("search spans module, wizard, resource type and id, and never the payload", async () => {
    await seedDraft({
      moduleKey: "crm_leads",
      wizardKey: "lead_intake",
      resourceType: "lead",
      resourceId: "LEAD-42",
      updatedAt: "2026-07-01 00:00:00+00"
    });
    await seedDraft({
      payload: { note: "needle-in-payload" },
      updatedAt: "2026-07-02 00:00:00+00"
    });

    const count = async (q: string) =>
      (await page({ q, limit: 50 })).drafts.length;

    expect(await count("CRM_LEADS")).toBe(1);
    expect(await count("intake")).toBe(1);
    expect(await count("lead-42")).toBe(1);
    expect(await count("needle-in-payload")).toBe(0);
  });

  test("_ and % in q are literal characters", async () => {
    await seedDraft({
      moduleKey: "blog_content",
      resourceId: "100% done",
      updatedAt: "2026-07-01 00:00:00+00"
    });
    await seedDraft({
      moduleKey: "blogxcontent",
      updatedAt: "2026-07-02 00:00:00+00"
    });
    await seedDraft({
      moduleKey: "plain",
      updatedAt: "2026-07-03 00:00:00+00"
    });

    const modules = async (q: string) =>
      (await page({ q, limit: 50 })).drafts.map((d) => d.moduleKey);

    // `_` as a wildcard would also match `blogxcontent`.
    expect(await modules("blog_content")).toEqual(["blog_content"]);
    // `%` as a wildcard would match every row.
    expect(await modules("%")).toEqual(["blog_content"]);
  });

  test("updated_at keeps its microseconds across a page boundary inside a shared-instant batch, and Previous goes back", async () => {
    for (let i = 0; i < 7; i += 1) {
      await seedDraft({ resourceId: `shared-${i}`, updatedAt: SHARED_AT });
    }
    for (let i = 0; i < 5; i += 1) {
      await seedDraft({
        resourceId: `distinct-${i}`,
        updatedAt: `2026-07-${String(i + 1).padStart(2, "0")} 08:00:00.000001+00`
      });
    }

    const seen: string[] = [];
    const pages: string[][] = [];
    let cursor: DirectionalCursor | null = null;
    let lastPrev: string | null = null;
    let safety = 0;
    do {
      const result = await page({ limit: 4, cursor });
      pages.push(result.drafts.map((d) => d.id));
      seen.push(...result.drafts.map((d) => d.resourceId ?? ""));
      lastPrev = result.prevCursor;
      cursor = result.nextCursor === null ? null : cursorOf(result.nextCursor);
      safety += 1;
    } while (cursor !== null && safety < 10);

    expect(pages).toHaveLength(3);
    expect(seen).toHaveLength(12);
    expect(new Set(seen).size).toBe(12);

    const back = await page({ limit: 4, cursor: cursorOf(lastPrev) });
    expect(back.drafts.map((d) => d.id)).toEqual(pages[1]!);
  });

  test("a list that ends exactly on a page boundary offers no Next; the first page no Previous", async () => {
    for (let i = 0; i < 8; i += 1) {
      await seedDraft({
        resourceId: `row-${i}`,
        updatedAt: `2026-07-${String(i + 1).padStart(2, "0")} 08:00:00+00`
      });
    }

    const first = await page({ limit: 4 });
    expect(first.prevCursor).toBeNull();
    const second = await page({ limit: 4, cursor: cursorOf(first.nextCursor) });
    expect(second.drafts).toHaveLength(4);
    expect(second.nextCursor).toBeNull();
  });

  test("filters compose; other tenants and soft-deleted drafts never appear", async () => {
    await seedDraft({
      resourceId: "mine",
      status: "submitted",
      updatedAt: "2026-07-01 00:00:00+00"
    });
    await seedDraft({
      resourceId: "mine-draft",
      updatedAt: "2026-07-02 00:00:00+00"
    });
    await seedDraft({
      resourceId: "mine-deleted",
      status: "submitted",
      updatedAt: "2026-07-03 00:00:00+00",
      deleted: true
    });
    await seedDraft({
      tenantId: OTHER_TENANT,
      resourceId: "mine-theirs",
      status: "submitted",
      updatedAt: "2026-07-04 00:00:00+00"
    });

    const result = await page({ status: "submitted", q: "mine", limit: 50 });

    expect(result.drafts.map((d) => d.resourceId)).toEqual(["mine"]);
  });

  test("the limit is bounded, a page is one query, and the legacy list is still an array", async () => {
    for (let i = 0; i < 130; i += 1) {
      await seedDraft({
        resourceId: `row-${i}`,
        updatedAt: `2026-01-01 00:00:00.${String(i).padStart(6, "0")}+00`
      });
    }

    const { result, queries } = await withTenantOrThrow(
      getRuntimeSql(),
      TENANT,
      (tx) =>
        countQueries(tx, (counting) =>
          listFormDraftsPage(counting as unknown as Bun.SQL, TENANT, {
            limit: 5000,
            q: "row"
          })
        )
    );
    expect(result.drafts).toHaveLength(100);
    expect(result.nextCursor).not.toBeNull();
    expect(queries).toBe(1);

    const legacy = await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
      listFormDrafts(tx, TENANT, {})
    );
    expect(Array.isArray(legacy)).toBe(true);
    expect(legacy).toHaveLength(100);
  });
});
