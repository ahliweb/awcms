/**
 * Phase 2 of the composite `(tenant_id, id)` foreign keys (Issue #1640,
 * migrations sql/780-782): the comments and blog_content modules.
 *
 * The single-column keys (`child.col -> parent(id)`) prove a parent EXISTS, not
 * that it belongs to the child's tenant. Fifteen of them, every one inside the
 * two modules, gained a composite twin. This file proves, per key, that:
 *
 * - the catalog holds the composite key, VALIDATED (sql/782 ran), with the old
 *   key's ON DELETE action (NO ACTION; none of the fifteen cascades or nulls);
 * - a same-tenant child row is accepted (legitimate data stays valid);
 * - a child row naming ANOTHER tenant's parent is refused by the composite key
 *   itself, on INSERT and on UPDATE (SQLSTATE 23503). The check names the
 *   composite constraint, so a single-column key (which would accept the row)
 *   cannot satisfy it.
 *
 * and, for the set as a whole, that:
 *
 * - each parent carries `UNIQUE (tenant_id, id)` and the single-column keys are
 *   still there (dropped one release later);
 * - each key column is reachable by an index (the lookup PostgreSQL runs when a
 *   parent row changes), so no new index was needed;
 * - the ledger shrank: no entry is left for any of the fifteen keys, the catalog
 *   gate (G1) is green, and deleting or un-validating any one composite key
 *   turns it red (a mutation run against the REAL catalog, in a transaction that
 *   is always rolled back).
 *
 * ## Why the connection is the admin one
 *
 * The admin connection bypasses RLS, so the only thing standing between tenant
 * A's row and tenant B's parent is the foreign key under test (none of the
 * fifteen tables has a same-tenant trigger). Run against a database WITHOUT
 * sql/780-782 (move them out of `sql/`) every cross-tenant test goes red: the
 * row is accepted. That is the recorded red run in the PR.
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
  TABLE_OWNERS,
  TABLE_OWNERSHIP_REGISTRY
} from "../../scripts/lib/table-ownership-registry";
import {
  CASCADE_EXCEPTIONS,
  CATALOGUE_FKS_SQL,
  CATALOGUE_TABLES_SQL,
  CROSS_OWNER_FK_PAIRS,
  SINGLE_COLUMN_LEDGER_KEYS,
  findCatalogueProblems,
  type CatalogueFk,
  type CatalogueInput,
  type CatalogueTable
} from "../../scripts/lib/tenant-fk-catalogue";
import {
  INFRASTRUCTURE_OWNER,
  TOOLING_OWNER
} from "../../scripts/table-write-ownership-check";
import { listModules } from "../../src/modules";
import {
  assertRejected,
  getAdminSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";

const suite = integrationEnabled ? describe : describe.skip;

const A = "c0a2c0a2-1c0a-4c0a-8c0a-c0a2c0a2a001";
const B = "c0a2c0a2-1c0a-4c0a-8c0a-c0a2c0a2b002";

type Fixture = {
  tenant: string;
  author: string;
  thread: string;
  /** A second thread of the same tenant, so a same-tenant row can be moved. */
  spareThread: string;
  comment: string;
  ad: string;
  institution: string;
  menu: string;
  menuItem: string;
  page: string;
  post: string;
  term: string;
};

const fx: Record<"A" | "B", Fixture> = {
  A: {} as Fixture,
  B: {} as Fixture
};

const uuid = (): string => crypto.randomUUID();

async function seedTenant(
  label: "A" | "B",
  tenant: string,
  code: string
): Promise<void> {
  const sql = getAdminSql();
  const one = async (rows: Promise<unknown>) =>
    ((await rows) as { id: string }[])[0]!.id;

  await sql`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${tenant}, ${code}, ${code}, 'active')
  `;

  const profile = await one(sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenant}, 'person', ${code}) RETURNING id
  `);
  const identity = await one(sql`
    INSERT INTO awcms_identities
      (tenant_id, profile_id, login_identifier, password_hash, status)
    VALUES (${tenant}, ${profile}, ${code + "@example.test"}, 'not-a-real-hash', 'active')
    RETURNING id
  `);
  const author = await one(sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id, status)
    VALUES (${tenant}, ${identity}, 'active') RETURNING id
  `);

  const thread = await one(sql`
    INSERT INTO awcms_comments_threads
      (tenant_id, resource_type, resource_id, locale, url)
    VALUES (${tenant}, 'blog_post', 't1', 'en', 'https://x.example.test/t1')
    RETURNING id
  `);
  const spareThread = await one(sql`
    INSERT INTO awcms_comments_threads
      (tenant_id, resource_type, resource_id, locale, url)
    VALUES (${tenant}, 'blog_post', 't2', 'en', 'https://x.example.test/t2')
    RETURNING id
  `);
  const comment = await one(sql`
    INSERT INTO awcms_comments_comments (tenant_id, thread_id, body_text)
    VALUES (${tenant}, ${thread}, 'fixture') RETURNING id
  `);

  const ad = await one(sql`
    INSERT INTO awcms_blog_ads (tenant_id, name, image_url)
    VALUES (${tenant}, 'ad', 'https://x.example.test/a.png') RETURNING id
  `);
  const institution = await one(sql`
    INSERT INTO awcms_blog_institutions (tenant_id, branch, name, slug)
    VALUES (${tenant}, 'executive', 'inst', ${"inst-" + code}) RETURNING id
  `);
  const menu = await one(sql`
    INSERT INTO awcms_blog_menus (tenant_id, key, name)
    VALUES (${tenant}, 'main', 'Main') RETURNING id
  `);
  const menuItem = await one(sql`
    INSERT INTO awcms_blog_menu_items (tenant_id, menu_id, label, link_type)
    VALUES (${tenant}, ${menu}, 'item', 'url') RETURNING id
  `);
  const page = await one(sql`
    INSERT INTO awcms_blog_pages
      (tenant_id, author_tenant_user_id, title, slug, content_json, content_text)
    VALUES (${tenant}, ${author}, 'p', ${"page-" + code}, '{}'::jsonb, 'x')
    RETURNING id
  `);
  const post = await one(sql`
    INSERT INTO awcms_blog_posts
      (tenant_id, author_tenant_user_id, title, slug, content_json, content_text)
    VALUES (${tenant}, ${author}, 'p', ${"post-" + code}, '{}'::jsonb, 'x')
    RETURNING id
  `);
  const term = await one(sql`
    INSERT INTO awcms_blog_terms (tenant_id, taxonomy_type, name, slug)
    VALUES (${tenant}, 'category', 'cat', ${"cat-" + code}) RETURNING id
  `);

  fx[label] = {
    tenant,
    author,
    thread,
    spareThread,
    comment,
    ad,
    institution,
    menu,
    menuItem,
    page,
    post,
    term
  };
}

/**
 * One row of the table of keys. `insert(own, parent)` writes a child row of
 * tenant `own.tenant` whose reference column names `parent`; `table`/`col` are
 * used to move an existing row's reference in the UPDATE check.
 */
type KeyCase = {
  name: string;
  table: string;
  col: string;
  constraint: string;
  parentTable: string;
  /** The parent id the same-tenant row uses (and so the other tenant's parent id). */
  pick: (f: Fixture) => string;
  insert: (own: Fixture, parent: string) => Promise<void>;
};

const keys: KeyCase[] = [
  {
    name: "awcms_comments_comments.parent_id -> awcms_comments_comments",
    table: "awcms_comments_comments",
    col: "parent_id",
    constraint: "awcms_comments_comments_parent_tenant_fk",
    parentTable: "awcms_comments_comments",
    pick: (f) => f.comment,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_comments_comments
          (tenant_id, thread_id, parent_id, depth, body_text)
        VALUES (${own.tenant}, ${own.thread}, ${parent}, 1, 'reply')
      `;
    }
  },
  {
    name: "awcms_comments_comments.thread_id -> awcms_comments_threads",
    table: "awcms_comments_comments",
    col: "thread_id",
    constraint: "awcms_comments_comments_thread_tenant_fk",
    parentTable: "awcms_comments_threads",
    pick: (f) => f.thread,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_comments_comments (tenant_id, thread_id, body_text)
        VALUES (${own.tenant}, ${parent}, 'fixture')
      `;
    }
  },
  {
    name: "awcms_comments_moderation_events.comment_id -> awcms_comments_comments",
    table: "awcms_comments_moderation_events",
    col: "comment_id",
    constraint: "awcms_comments_moderation_events_comment_tenant_fk",
    parentTable: "awcms_comments_comments",
    pick: (f) => f.comment,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_comments_moderation_events
          (tenant_id, comment_id, action, actor_kind)
        VALUES (${own.tenant}, ${parent}, 'approve', 'system')
      `;
    }
  },
  {
    name: "awcms_comments_reply_subscriptions.comment_id -> awcms_comments_comments",
    table: "awcms_comments_reply_subscriptions",
    col: "comment_id",
    constraint: "awcms_comments_reply_subscriptions_comment_tenant_fk",
    parentTable: "awcms_comments_comments",
    pick: (f) => f.comment,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_comments_reply_subscriptions
          (tenant_id, thread_id, comment_id, subscriber_email_hash,
           subscriber_email_encrypted, unsubscribe_token_hash)
        VALUES (${own.tenant}, ${own.thread}, ${parent}, ${uuid()},
                'ciphertext', ${uuid()})
      `;
    }
  },
  {
    name: "awcms_comments_reply_subscriptions.thread_id -> awcms_comments_threads",
    table: "awcms_comments_reply_subscriptions",
    col: "thread_id",
    constraint: "awcms_comments_reply_subscriptions_thread_tenant_fk",
    parentTable: "awcms_comments_threads",
    pick: (f) => f.thread,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_comments_reply_subscriptions
          (tenant_id, thread_id, subscriber_email_hash,
           subscriber_email_encrypted, unsubscribe_token_hash)
        VALUES (${own.tenant}, ${parent}, ${uuid()}, 'ciphertext', ${uuid()})
      `;
    }
  },
  {
    name: "awcms_comments_reports.comment_id -> awcms_comments_comments",
    table: "awcms_comments_reports",
    col: "comment_id",
    constraint: "awcms_comments_reports_comment_tenant_fk",
    parentTable: "awcms_comments_comments",
    pick: (f) => f.comment,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_comments_reports
          (tenant_id, comment_id, reporter_ip_hash, reason_code)
        VALUES (${own.tenant}, ${parent}, ${uuid()}, 'spam')
      `;
    }
  },
  {
    name: "awcms_blog_ad_placements.ad_id -> awcms_blog_ads",
    table: "awcms_blog_ad_placements",
    col: "ad_id",
    constraint: "awcms_blog_ad_placements_ad_tenant_fk",
    parentTable: "awcms_blog_ads",
    pick: (f) => f.ad,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_blog_ad_placements (tenant_id, ad_id, placement_type)
        VALUES (${own.tenant}, ${parent}, 'global')
      `;
    }
  },
  {
    name: "awcms_blog_menu_items.menu_id -> awcms_blog_menus",
    table: "awcms_blog_menu_items",
    col: "menu_id",
    constraint: "awcms_blog_menu_items_menu_tenant_fk",
    parentTable: "awcms_blog_menus",
    pick: (f) => f.menu,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_blog_menu_items (tenant_id, menu_id, label, link_type)
        VALUES (${own.tenant}, ${parent}, 'item', 'url')
      `;
    }
  },
  {
    name: "awcms_blog_menu_items.parent_item_id -> awcms_blog_menu_items",
    table: "awcms_blog_menu_items",
    col: "parent_item_id",
    constraint: "awcms_blog_menu_items_parent_tenant_fk",
    parentTable: "awcms_blog_menu_items",
    pick: (f) => f.menuItem,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_blog_menu_items
          (tenant_id, menu_id, parent_item_id, label, link_type)
        VALUES (${own.tenant}, ${own.menu}, ${parent}, 'child', 'url')
      `;
    }
  },
  {
    name: "awcms_blog_pages.parent_page_id -> awcms_blog_pages",
    table: "awcms_blog_pages",
    col: "parent_page_id",
    constraint: "awcms_blog_pages_parent_tenant_fk",
    parentTable: "awcms_blog_pages",
    pick: (f) => f.page,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_blog_pages
          (tenant_id, author_tenant_user_id, parent_page_id, title, slug,
           content_json, content_text)
        VALUES (${own.tenant}, ${own.author}, ${parent}, 'child', ${"c-" + uuid()},
                '{}'::jsonb, 'x')
      `;
    }
  },
  {
    name: "awcms_blog_post_institutions.institution_id -> awcms_blog_institutions",
    table: "awcms_blog_post_institutions",
    col: "institution_id",
    constraint: "awcms_blog_post_institutions_institution_tenant_fk",
    parentTable: "awcms_blog_institutions",
    pick: (f) => f.institution,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_blog_post_institutions (tenant_id, post_id, institution_id)
        VALUES (${own.tenant}, ${own.post}, ${parent})
      `;
    }
  },
  {
    name: "awcms_blog_post_institutions.post_id -> awcms_blog_posts",
    table: "awcms_blog_post_institutions",
    col: "post_id",
    constraint: "awcms_blog_post_institutions_post_tenant_fk",
    parentTable: "awcms_blog_posts",
    pick: (f) => f.post,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_blog_post_institutions (tenant_id, post_id, institution_id)
        VALUES (${own.tenant}, ${parent}, ${own.institution})
      `;
    }
  },
  {
    name: "awcms_blog_post_terms.post_id -> awcms_blog_posts",
    table: "awcms_blog_post_terms",
    col: "post_id",
    constraint: "awcms_blog_post_terms_post_tenant_fk",
    parentTable: "awcms_blog_posts",
    pick: (f) => f.post,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_blog_post_terms (tenant_id, post_id, term_id)
        VALUES (${own.tenant}, ${parent}, ${own.term})
      `;
    }
  },
  {
    name: "awcms_blog_post_terms.term_id -> awcms_blog_terms",
    table: "awcms_blog_post_terms",
    col: "term_id",
    constraint: "awcms_blog_post_terms_term_tenant_fk",
    parentTable: "awcms_blog_terms",
    pick: (f) => f.term,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_blog_post_terms (tenant_id, post_id, term_id)
        VALUES (${own.tenant}, ${own.post}, ${parent})
      `;
    }
  },
  {
    name: "awcms_blog_terms.parent_id -> awcms_blog_terms",
    table: "awcms_blog_terms",
    col: "parent_id",
    constraint: "awcms_blog_terms_parent_tenant_fk",
    parentTable: "awcms_blog_terms",
    pick: (f) => f.term,
    insert: async (own, parent) => {
      await getAdminSql()`
        INSERT INTO awcms_blog_terms
          (tenant_id, taxonomy_type, parent_id, name, slug)
        VALUES (${own.tenant}, 'category', ${parent}, 'child', ${"t-" + uuid()})
      `;
    }
  }
];

/**
 * The nine parents sql/780 gives `UNIQUE (tenant_id, id)`, derived from the table
 * of keys (every parent of a key above), so a key added to the table without a
 * parent key behind it fails the parent test.
 */
const parents = [...new Set(keys.map((k) => k.parentTable))].sort();

/** Phase 1 (sql/540-542), still twinned; their ledger entries are gone too. */
const PHASE_1_LEDGER_KEYS = [
  "awcms_abac_decision_logs.tenant_user_id -> awcms_tenant_users(id)",
  "awcms_engagement_source_domains.tenant_domain_id -> awcms_tenant_domains(id)",
  "awcms_hr_attendance_corrections.workflow_instance_id -> awcms_workflow_instances(id)",
  "awcms_news_portal_ad_placements.media_object_id -> awcms_news_media_objects(id)",
  "awcms_omes_ai_egress_approvals.requested_by_tenant_user_id -> awcms_tenant_users(id)",
  "awcms_omes_ai_egress_approvals.workflow_instance_id -> awcms_workflow_instances(id)",
  "awcms_omes_operation_requests.workflow_instance_id -> awcms_workflow_instances(id)",
  "awcms_visit_events.identity_id -> awcms_identities(id)",
  "awcms_visitor_sessions.identity_id -> awcms_identities(id)"
];

const ledgerKeyOf = (k: KeyCase): string =>
  `${k.table}.${k.col} -> ${k.parentTable}(id)`;

const ROLLBACK = new Error("rollback sentinel");

suite(
  "phase-2 composite tenant-scoped foreign keys: comments and blog (#1640)",
  () => {
    beforeAll(async () => {
      await setupIntegrationDatabase();
    });

    afterAll(async () => {
      await teardownIntegrationDatabase();
    });

    beforeEach(async () => {
      await resetDatabase();
      await seedTenant("A", A, "cfk2-a");
      await seedTenant("B", B, "cfk2-b");
    });

    test("the table covers fifteen keys, each constraint name unique and within 63 bytes", () => {
      expect(keys).toHaveLength(15);
      expect(new Set(keys.map((k) => k.constraint)).size).toBe(15);
      expect(parents).toHaveLength(9);

      for (const k of keys) {
        expect(k.constraint.length).toBeLessThanOrEqual(63);
      }
    });

    test("every parent carries UNIQUE (tenant_id, id)", async () => {
      const rows = (await getAdminSql()`
      SELECT conrelid::regclass::text AS parent, pg_get_constraintdef(oid) AS def
      FROM pg_constraint
      WHERE contype = 'u' AND conrelid::regclass::text = ANY(${parents})
    `) as { parent: string; def: string }[];

      for (const parent of parents) {
        expect(
          rows.some(
            (r) => r.parent === parent && r.def === "UNIQUE (tenant_id, id)"
          ),
          parent
        ).toBe(true);
      }
    });

    test("every composite key exists, is validated, and keeps the old NO ACTION", async () => {
      const rows = (await getAdminSql()`
      SELECT conname,
             convalidated,
             confdeltype::text AS del,
             conrelid::regclass::text AS child,
             confrelid::regclass::text AS parent,
             pg_get_constraintdef(oid) AS def
      FROM pg_constraint
      WHERE contype = 'f' AND conname = ANY(${keys.map((k) => k.constraint)})
    `) as {
        conname: string;
        convalidated: boolean;
        del: string;
        child: string;
        parent: string;
        def: string;
      }[];
      const byName = new Map(rows.map((r) => [r.conname, r]));

      for (const k of keys) {
        const row = byName.get(k.constraint);

        expect(row, k.constraint).toBeDefined();
        // sql/782 ran: a key left NOT VALID would not cover the old rows.
        expect(row!.convalidated, `${k.constraint} validated`).toBe(true);
        expect(row!.child).toBe(k.table);
        expect(row!.parent).toBe(k.parentTable);
        expect(row!.def).toContain(
          `FOREIGN KEY (tenant_id, ${k.col}) REFERENCES ${k.parentTable}(tenant_id, id)`
        );
        // `a` is NO ACTION: the single-column key it twins has no ON DELETE.
        expect(row!.del, `${k.constraint} delete action`).toBe("a");
      }
    });

    test("the single-column keys are still in place (dropped one release later)", async () => {
      const rows = (await getAdminSql()`
      SELECT conrelid::regclass::text AS child, a.attname AS col
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f' AND array_length(c.conkey, 1) = 1
    `) as { child: string; col: string }[];
      const have = new Set(rows.map((r) => `${r.child}.${r.col}`));

      for (const k of keys) {
        expect(have.has(`${k.table}.${k.col}`), k.name).toBe(true);
      }
    });

    test("every key column is reachable by an index (no new index was needed)", async () => {
      // The lookup PostgreSQL runs when a parent row changes is
      // `WHERE tenant_id = $1 AND col = $2`: an index that leads with the column,
      // or with `(tenant_id, col)`, serves it. A partial index does not count; an
      // expression index does when the column is among its leading plain columns
      // (awcms_comments_reply_subscriptions_dedup is `(tenant_id, thread_id,
      // COALESCE(comment_id, ...))`, its first two key columns are plain).
      for (const k of keys) {
        const rows = (await getAdminSql()`
        SELECT i.indkey::int2[] AS cols, t.attnum AS tenant_attnum, c.attnum AS col_attnum
        FROM pg_index i
        JOIN pg_attribute t ON t.attrelid = i.indrelid AND t.attname = 'tenant_id'
        JOIN pg_attribute c ON c.attrelid = i.indrelid AND c.attname = ${k.col}
        WHERE i.indrelid = ${k.table}::regclass
          AND i.indpred IS NULL
      `) as {
          cols: number[];
          tenant_attnum: number;
          col_attnum: number;
        }[];
        const served = rows.some(
          (r) =>
            r.cols[0] === r.col_attnum ||
            (r.cols[0] === r.tenant_attnum && r.cols[1] === r.col_attnum)
        );

        expect(served, `${k.table}.${k.col} has a serving index`).toBe(true);
      }
    });

    for (const k of keys) {
      test(`${k.name}: same-tenant parent accepted, other tenant's parent refused`, async () => {
        // Existing legitimate data stays valid.
        await k.insert(fx.A, k.pick(fx.A));

        // INSERT naming tenant B's parent from tenant A's row.
        const rejected = await assertRejected(
          k.insert(fx.A, k.pick(fx.B)),
          `${k.table} insert naming another tenant's parent`
        );

        expect(String((rejected as { constraint?: string }).constraint)).toBe(
          k.constraint
        );
        expect(String((rejected as { errno?: string }).errno)).toBe("23503");
      });

      test(`${k.name}: re-pointing an existing row at another tenant's parent is refused`, async () => {
        await k.insert(fx.A, k.pick(fx.A));

        const rejected = await assertRejected(
          getAdminSql().unsafe(
            `UPDATE ${k.table} SET ${k.col} = $1 WHERE tenant_id = $2 AND ${k.col} = $3`,
            [k.pick(fx.B), A, k.pick(fx.A)]
          ),
          `${k.table} update to another tenant's parent`
        );

        expect(String((rejected as { constraint?: string }).constraint)).toBe(
          k.constraint
        );
        expect(String((rejected as { errno?: string }).errno)).toBe("23503");
      });
    }

    test("a NULL reference on a nullable key is still allowed (no parent is not another tenant's parent)", async () => {
      const sql = getAdminSql();

      // The four self-references and the reply subscription's comment.
      await sql`
      INSERT INTO awcms_comments_comments (tenant_id, thread_id, parent_id, body_text)
      VALUES (${A}, ${fx.A.thread}, NULL, 'top level')
    `;
      await sql`
      INSERT INTO awcms_blog_terms (tenant_id, taxonomy_type, parent_id, name, slug)
      VALUES (${A}, 'category', NULL, 'root', ${"r-" + uuid()})
    `;
      await sql`
      INSERT INTO awcms_blog_menu_items (tenant_id, menu_id, parent_item_id, label, link_type)
      VALUES (${A}, ${fx.A.menu}, NULL, 'root', 'url')
    `;
      await sql`
      INSERT INTO awcms_blog_pages
        (tenant_id, author_tenant_user_id, parent_page_id, title, slug, content_json, content_text)
      VALUES (${A}, ${fx.A.author}, NULL, 'root', ${"r-" + uuid()}, '{}'::jsonb, 'x')
    `;
      await sql`
      INSERT INTO awcms_comments_reply_subscriptions
        (tenant_id, thread_id, comment_id, subscriber_email_hash,
         subscriber_email_encrypted, unsubscribe_token_hash)
      VALUES (${A}, ${fx.A.thread}, NULL, ${uuid()}, 'ciphertext', ${uuid()})
    `;
    });

    test("deleting a parent that a child still names is refused, as before (NO ACTION)", async () => {
      const sql = getAdminSql();

      await sql`
      INSERT INTO awcms_blog_post_terms (tenant_id, post_id, term_id)
      VALUES (${A}, ${fx.A.post}, ${fx.A.term})
    `;

      const rejected = await assertRejected(
        sql`DELETE FROM awcms_blog_terms WHERE id = ${fx.A.term}`,
        "delete of a term a post still uses"
      );

      expect(String((rejected as { errno?: string }).errno)).toBe("23503");
    });

    // ---------------------------------------------------------------------
    // The ledger shrank, and G1 is what keeps it honest.
    // ---------------------------------------------------------------------

    test("the ledger holds no entry for any of the 15 phase-2 keys or the 9 phase-1 keys", () => {
      for (const k of keys) {
        expect(SINGLE_COLUMN_LEDGER_KEYS.has(ledgerKeyOf(k)), k.name).toBe(
          false
        );
      }

      for (const key of PHASE_1_LEDGER_KEYS) {
        expect(SINGLE_COLUMN_LEDGER_KEYS.has(key), key).toBe(false);
      }

      // The comments and blog tables left the ledger entirely.
      expect(
        [...SINGLE_COLUMN_LEDGER_KEYS].filter((key) =>
          /^awcms_(comments|blog)_/.test(key)
        )
      ).toEqual([]);
    });

    type World = Omit<CatalogueInput, "tables" | "fks">;

    const world = (): World => ({
      owners: TABLE_OWNERS,
      registry: TABLE_OWNERSHIP_REGISTRY,
      moduleKeys: new Set(listModules().map((module) => module.key)),
      nonModuleOwners: new Set([INFRASTRUCTURE_OWNER, TOOLING_OWNER]),
      literalWriters: new Map(),
      singleColumnLedger: SINGLE_COLUMN_LEDGER_KEYS,
      crossOwnerPairs: new Set(CROSS_OWNER_FK_PAIRS),
      cascadeExceptions: CASCADE_EXCEPTIONS
    });

    /** Runs `ddl` in a transaction that is ALWAYS rolled back, then reads G1 over the live catalog. */
    async function problemsAfter(ddl: string[]): Promise<string[]> {
      let found: string[] = [];

      try {
        await getAdminSql().begin(async (tx) => {
          for (const statement of ddl) {
            await tx.unsafe(statement);
          }

          const tables = (await tx.unsafe(
            CATALOGUE_TABLES_SQL
          )) as CatalogueTable[];
          const fks = (await tx.unsafe(CATALOGUE_FKS_SQL)) as CatalogueFk[];

          found = findCatalogueProblems({ ...world(), tables, fks });
          throw ROLLBACK;
        });
      } catch (error) {
        if (error !== ROLLBACK) {
          throw error;
        }
      }

      return found;
    }

    test("G1 is green over the migrated catalog", async () => {
      expect(await problemsAfter([])).toEqual([]);
    });

    for (const k of keys) {
      test(`mutation: dropping ${k.constraint} turns G1 red`, async () => {
        const problems = await problemsAfter([
          `ALTER TABLE ${k.table} DROP CONSTRAINT ${k.constraint}`
        ]);

        // The single-column key it twinned is unsafe again and not in the ledger.
        expect(
          problems.some((p) => p.includes(ledgerKeyOf(k))),
          `${ledgerKeyOf(k)} reported`
        ).toBe(true);
      });
    }

    test("mutation: a composite key left NOT VALID turns G1 red (old rows would be unchecked)", async () => {
      const k = keys[0]!;
      const problems = await problemsAfter([
        `ALTER TABLE ${k.table} DROP CONSTRAINT ${k.constraint}`,
        `ALTER TABLE ${k.table} ADD CONSTRAINT ${k.constraint}
         FOREIGN KEY (tenant_id, ${k.col})
         REFERENCES ${k.parentTable} (tenant_id, id) NOT VALID`
      ]);

      expect(problems.some((p) => p.includes(ledgerKeyOf(k)))).toBe(true);
    });

    test("mutation: a ledger entry brought back for a twinned key turns G1 red", async () => {
      const k = keys[0]!;
      let found: string[] = [];

      try {
        await getAdminSql().begin(async (tx) => {
          const tables = (await tx.unsafe(
            CATALOGUE_TABLES_SQL
          )) as CatalogueTable[];
          const fks = (await tx.unsafe(CATALOGUE_FKS_SQL)) as CatalogueFk[];

          found = findCatalogueProblems({
            ...world(),
            tables,
            fks,
            singleColumnLedger: new Set([
              ...SINGLE_COLUMN_LEDGER_KEYS,
              ledgerKeyOf(k)
            ])
          });
          throw ROLLBACK;
        });
      } catch (error) {
        if (error !== ROLLBACK) {
          throw error;
        }
      }

      expect(
        found.some(
          (p) =>
            p.includes(ledgerKeyOf(k)) && p.includes("twin now protects it")
        )
      ).toBe(true);
    });

    test("VALIDATE passes over legitimate data and refuses a pre-existing cross-tenant row", async () => {
      const sql = getAdminSql();
      const name = "awcms_blog_post_terms_term_tenant_fk";
      const ddlAdd = `ALTER TABLE awcms_blog_post_terms ADD CONSTRAINT ${name}
         FOREIGN KEY (tenant_id, term_id)
         REFERENCES awcms_blog_terms (tenant_id, id) NOT VALID`;

      // The key as sql/781 left it (NOT VALID), over legitimate data: sql/782's
      // statement must succeed. The transaction is thrown away afterwards.
      try {
        await sql.begin(async (tx) => {
          await tx`INSERT INTO awcms_blog_post_terms (tenant_id, post_id, term_id)
                 VALUES (${A}, ${fx.A.post}, ${fx.A.term})`;
          await tx.unsafe(
            `ALTER TABLE awcms_blog_post_terms DROP CONSTRAINT ${name}`
          );
          await tx.unsafe(ddlAdd);
          await tx.unsafe(
            `ALTER TABLE awcms_blog_post_terms VALIDATE CONSTRAINT ${name}`
          );
          throw ROLLBACK;
        });
      } catch (error) {
        expect(error).toBe(ROLLBACK);
      }

      // The same, with a row that predates the key and names tenant B's term
      // (written with FK triggers off, as a pre-existing corrupt row would be):
      // VALIDATE must refuse it, naming the constraint.
      let failure: unknown;

      try {
        await sql.begin(async (tx) => {
          await tx.unsafe(
            `ALTER TABLE awcms_blog_post_terms DROP CONSTRAINT ${name}`
          );
          await tx.unsafe(`SET LOCAL session_replication_role = replica`);
          await tx`INSERT INTO awcms_blog_post_terms (tenant_id, post_id, term_id)
                 VALUES (${A}, ${fx.A.post}, ${fx.B.term})`;
          await tx.unsafe(`SET LOCAL session_replication_role = origin`);
          await tx.unsafe(ddlAdd);
          await tx.unsafe(
            `ALTER TABLE awcms_blog_post_terms VALIDATE CONSTRAINT ${name}`
          );
        });
      } catch (error) {
        failure = error;
      }

      expect(failure).toBeDefined();
      expect(String((failure as { constraint?: string }).constraint)).toBe(
        name
      );

      // Nothing leaked out of the thrown-away transactions.
      const left = (await sql`
      SELECT convalidated FROM pg_constraint WHERE conname = ${name}
    `) as { convalidated: boolean }[];

      expect(left).toEqual([{ convalidated: true }]);
    });
  }
);
