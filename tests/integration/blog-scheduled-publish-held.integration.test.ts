/**
 * Articles that the publish check holds back (Issue #2428).
 *
 * A due article that is refused stays `scheduled`, so every run finds it again.
 * It may not take the place of an article that can be published, and it is
 * reported once, not on every run.
 *
 * Gated on `DATABASE_URL` (harness §Gating).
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
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setOutboundHold,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import {
  fetchHeldSchedules,
  HELD_RECHECK_INTERVAL_MS,
  HELD_RECHECK_SHARE,
  publishDueScheduledPosts,
  SCHEDULED_PUBLISH_BATCH_LIMIT
} from "../../src/modules/blog-content/application/blog-scheduled-publish";
import { mediaLibraryPortAdapter } from "../../src/modules/media-library/application/media-library-port-adapter";

const TENANT = "f2428888-8888-4888-8888-888888888888";
const AUTHOR = "f2428000-0000-4000-8000-000000000001";
const MISSING_MEDIA = "f2428999-9999-4999-8999-999999999999";

const TEST_ENV: Record<string, string> = {
  NEWS_MEDIA_R2_ENABLED: "true",
  NEWS_MEDIA_R2_ACCOUNT_ID: "acct-news",
  NEWS_MEDIA_R2_ACCESS_KEY_ID: "key-news",
  NEWS_MEDIA_R2_SECRET_ACCESS_KEY: "secret-news",
  NEWS_MEDIA_R2_BUCKET: "bucket-news",
  NEWS_MEDIA_R2_PUBLIC_BASE_URL: "https://media.example.test",
  // On, so a cache purge that should not happen would leave a row.
  EDGE_CACHE_MODE: "on",
  EDGE_CACHE_PURGE_ENDPOINT: "http://127.0.0.1:9/purge"
};

async function seedTenant(): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${TENANT}, 'held-articles', 'Held Articles Tenant')
  `;
  const [profile] = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', 'Author')
    RETURNING id
  `) as { id: string }[];
  const [identity] = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile!.id}, 'held@example.test', 'x')
    RETURNING id
  `) as { id: string }[];
  await admin`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
    VALUES (${AUTHOR}, ${TENANT}, ${identity!.id})
  `;
  await admin`
    INSERT INTO awcms_media_library_tenant_state
      (tenant_id, managed_media_enforced_at, updated_at)
    VALUES (${TENANT}, now(), now())
  `;
}

/** Due articles. With a missing image each of them is refused. */
async function seedDue(
  prefix: string,
  count: number,
  hoursAgo: number,
  featuredMediaId: string | null
): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_blog_posts
      (tenant_id, author_tenant_user_id, title, slug, content_json, content_text,
       status, visibility, locale, scheduled_at, featured_media_id)
    SELECT ${TENANT}, ${AUTHOR}, ${prefix} || n, ${prefix} || '-' || n,
           '{}'::jsonb, 'body', 'scheduled', 'public', 'id',
           now() - make_interval(hours => ${hoursAgo}), ${featuredMediaId}
    FROM generate_series(1, ${count}) AS n
  `;
}

/** One run of the job, as the role it has in production where that exists. */
const run = (now?: Date): ReturnType<typeof publishDueScheduledPosts> =>
  publishDueScheduledPosts(
    workerRoleActivated ? getWorkerRoleSql() : getRuntimeSql(),
    TENANT,
    mediaLibraryPortAdapter,
    { now }
  );

/** The time of a run that comes this many recheck intervals later. */
const later = (intervals: number) =>
  new Date(Date.now() + intervals * HELD_RECHECK_INTERVAL_MS);

/** From here on nothing is refused, and no article itself was changed. */
const stopChecking = () => getAdminSql()`
  DELETE FROM awcms_media_library_tenant_state WHERE tenant_id = ${TENANT}
`;

/** An edit as every edit of an article is stored: the version goes up. */
const edit = (slug: string, featuredMediaId: string | null) => getAdminSql()`
  UPDATE awcms_blog_posts
  SET featured_media_id = ${featuredMediaId}, version = version + 1,
      updated_at = now()
  WHERE tenant_id = ${TENANT} AND slug = ${slug}
`;

type Row = {
  id: string;
  version: number;
  updated_at: Date;
  schedule_held_at: Date | null;
  schedule_held_rules: string[] | null;
};

async function rowOf(slug: string): Promise<Row> {
  const [row] = (await getAdminSql()`
    SELECT id, version, updated_at, schedule_held_at, schedule_held_rules
    FROM awcms_blog_posts WHERE tenant_id = ${TENANT} AND slug = ${slug}
  `) as Row[];
  return row!;
}

async function statusOf(slug: string): Promise<string> {
  const [row] = (await getAdminSql()`
    SELECT status FROM awcms_blog_posts
    WHERE tenant_id = ${TENANT} AND slug = ${slug}
  `) as { status: string }[];
  return row!.status;
}

async function heldReports(): Promise<number> {
  const [row] = (await getAdminSql()`
    SELECT count(*)::int AS count FROM awcms_audit_events
    WHERE tenant_id = ${TENANT}
      AND action = 'blog.post.scheduled_publish_blocked'
  `) as { count: number }[];
  return row!.count;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("articles that the publish check holds back", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    Object.assign(process.env, TEST_ENV);
    await seedTenant();
  });

  afterEach(() => {
    for (const name of Object.keys(TEST_ENV)) delete process.env[name];
  });

  test("a full batch of held articles does not stop a later one", async () => {
    await seedDue("held", SCHEDULED_PUBLISH_BATCH_LIMIT, 2, MISSING_MEDIA);
    await seedDue("ready", 1, 1, null);

    await run();
    await run();

    expect(await statusOf("ready-1")).toBe("published");
  });

  test("under an outbound hold, an article that was due before it gets no social job (Issue #2437)", async () => {
    // The hold starts between the two. Neither time is close to a boundary:
    // seeding uses the database clock and the run uses the clock of this
    // process, so an article that is due "right now" by one of them may not be
    // due yet by the other.
    await seedDue("old", 1, 3, null);
    await seedDue("new", 1, 1, null);
    const posted: string[] = [];
    const publish = () =>
      publishDueScheduledPosts(
        workerRoleActivated ? getWorkerRoleSql() : getRuntimeSql(),
        TENANT,
        mediaLibraryPortAdapter,
        {},
        {
          onArticlePublished: async (_tx, _tenantId, event) => {
            posted.push(event.slug);
            return { jobsCreated: 1 };
          }
        }
      );

    await setOutboundHold(new Date(Date.now() - 2 * 3_600_000).toISOString());
    try {
      const result = await publish();

      expect(result.publishedCount).toBe(2);
      expect(result.socialSkippedCount).toBe(1);
      expect(posted).toEqual(["new-1"]);
    } finally {
      await setOutboundHold(null);
    }
  });

  test("a held article is reported once while nothing changes", async () => {
    await seedDue("held", 1, 1, MISSING_MEDIA);

    await run();
    await run(later(1));

    expect(await heldReports()).toBe(1);
    expect(await statusOf("held-1")).toBe("scheduled");
  });

  test("a corrected article is judged in the next run, whatever stands before it", async () => {
    await seedDue("held", 1, 1, MISSING_MEDIA);
    await run();
    await seedDue("older", SCHEDULED_PUBLISH_BATCH_LIMIT + 1, 9, MISSING_MEDIA);
    await edit("held-1", null);

    await run();

    expect(await statusOf("held-1")).toBe("published");
  });

  test("new and held articles both make progress in one run", async () => {
    await seedDue("held", 1, 1, MISSING_MEDIA);
    await run();
    await seedDue("new", SCHEDULED_PUBLISH_BATCH_LIMIT + 1, 9, null);
    await stopChecking();

    const result = await run(later(1));

    expect(await statusOf("held-1")).toBe("published");
    expect(result.publishedCount).toBe(SCHEDULED_PUBLISH_BATCH_LIMIT + 1);
    expect(result.partial).toBe(true);
  });

  test("held articles take turns, the longest unchecked first", async () => {
    const capacity = SCHEDULED_PUBLISH_BATCH_LIMIT + HELD_RECHECK_SHARE;
    await seedDue("held", capacity + 1, 9, MISSING_MEDIA);
    await run();
    await run();
    const before = later(1);

    const turns = [await run(before), await run(later(2))];

    expect(turns.map((one) => one.blockedCount)).toEqual([capacity, capacity]);
    // Held articles alone are not a backlog that another run could finish.
    expect(turns.map((one) => one.partial)).toEqual([false, false]);
    const [oldest] = (await getAdminSql()`
      SELECT min(schedule_held_at) AS checked FROM awcms_blog_posts
      WHERE tenant_id = ${TENANT}
    `) as { checked: Date }[];
    expect(oldest!.checked.getTime()).toBeGreaterThanOrEqual(before.getTime());
  });

  test("a held article is checked again after 15 minutes, not before", async () => {
    await seedDue("held", 1, 1, MISSING_MEDIA);
    const refusedAt = new Date();
    await run(refusedAt);
    await stopChecking();
    const minutesLater = (minutes: number) =>
      new Date(refusedAt.getTime() + minutes * 60_000);

    const early = await run(minutesLater(14));
    expect(early.blockedCount).toBe(0);
    expect(await statusOf("held-1")).toBe("scheduled");
    expect((await rowOf("held-1")).schedule_held_at).toEqual(refusedAt);

    await run(minutesLater(15));
    expect(await statusOf("held-1")).toBe("published");
  });

  test("a refusal does not touch what an editor holds, and purges no cache", async () => {
    await seedDue("held", 1, 1, MISSING_MEDIA);
    const before = await rowOf("held-1");

    await run();

    const after = await rowOf("held-1");
    expect(after.schedule_held_at).not.toBeNull();
    expect([after.version, after.updated_at]).toEqual([
      before.version,
      before.updated_at
    ]);
    const purges = await getAdminSql()`
      SELECT reason FROM awcms_edge_cache_purges WHERE tenant_id = ${TENANT}
    `;
    expect(purges).toHaveLength(0);
  });

  test("an article is reported again when it was edited or the reasons changed", async () => {
    await seedDue("held", 1, 1, MISSING_MEDIA);
    await run();
    await edit("held-1", MISSING_MEDIA);
    await run();
    expect(await heldReports()).toBe(2);

    await getAdminSql()`
      INSERT INTO awcms_blog_settings (tenant_id, settings)
      VALUES (${TENANT}, ${{
        contentQualityChecklistPolicy: { excerpt_present: "blocking" }
      }}::jsonb)
    `;
    await run(later(1));
    await run(later(2));

    expect(await heldReports()).toBe(3);
    expect((await rowOf("held-1")).schedule_held_rules).toEqual([
      "excerpt_present",
      "featured_image_verified_r2"
    ]);
  });

  test("the reasons are known until the article is edited or published", async () => {
    await seedDue("held", 1, 1, MISSING_MEDIA);
    const { id } = await rowOf("held-1");
    const checkedAt = new Date();
    const held = () => fetchHeldSchedules(getAdminSql(), TENANT, [id]);
    expect(await held()).toEqual(new Map());

    await run(checkedAt);
    expect(await held()).toEqual(
      new Map([
        [id, { heldAt: checkedAt, ruleIds: ["featured_image_verified_r2"] }]
      ])
    );
    expect(
      await fetchHeldSchedules(getAdminSql(), crypto.randomUUID(), [id])
    ).toEqual(new Map());

    await edit("held-1", null);
    expect(await held()).toEqual(new Map());

    await run();
    expect(await held()).toEqual(new Map());
    expect((await rowOf("held-1")).schedule_held_at).toBeNull();
  });

  test("an article in the bin shows no reasons", async () => {
    await seedDue("held", 1, 1, MISSING_MEDIA);
    await run();
    const { id } = await rowOf("held-1");
    const held = () => fetchHeldSchedules(getAdminSql(), TENANT, [id]);
    expect((await held()).size).toBe(1);

    await getAdminSql()`
      UPDATE awcms_blog_posts SET deleted_at = now()
      WHERE tenant_id = ${TENANT} AND id = ${id}
    `;

    expect(await held()).toEqual(new Map());
  });

  test("the reasons can hold codes only", async () => {
    await seedDue("held", 1, 1, null);
    const store = async (rules: string[]) =>
      getAdminSql()`
        UPDATE awcms_blog_posts
        SET schedule_held_at = now(), schedule_held_version = version,
            schedule_held_rules = ${getAdminSql().array(rules, "text")}
        WHERE tenant_id = ${TENANT} AND slug = 'held-1'
      `;

    await store(["title_present"]);
    for (const rules of [[], ["The harbour of 1900"], ["title_present", "A b"]])
      await expect(store(rules)).rejects.toThrow(
        "awcms_blog_posts_schedule_held_check"
      );
  });
});
