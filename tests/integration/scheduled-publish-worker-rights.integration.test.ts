/**
 * The scheduled publish and withdrawal as `awcms_worker`, the role the job has
 * in production, with the settings that make it touch more tables: managed
 * media, the page cache and social publishing (Issue #2435). All were off in every other test of
 * this job as that role, so a missing right was not seen.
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
import { randomBytes } from "node:crypto";

import {
  getAdminSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import type { SocialPublishingPort } from "../../src/modules/_shared/ports/social-publishing-port";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  publishDueScheduledPosts,
  unpublishDuePosts
} from "../../src/modules/blog-content/application/blog-scheduled-publish";
import { createKeyRingSecretStore } from "../../src/modules/channel-accounts/application/secret-store";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import { PROVIDER_MATRIX_VERSION } from "../../src/modules/channel-accounts/domain/provider-matrix";
import { mediaLibraryPortAdapter } from "../../src/modules/media-library/application/media-library-port-adapter";
import { createSocialPublishingPortAdapter } from "../../src/modules/social-publishing/application/social-publishing-port-adapter";
import { createSocialAdapterRegistry } from "../../src/modules/social-publishing/infrastructure/social-adapter-registry";
import { createFakeSocialAdapter } from "../support/fake-social-publish-adapter";

const TENANT = "f2435000-0000-4000-8000-000000000001";
const OTHER_TENANT = "f2435000-0000-4000-8000-000000000002";
const AUTHOR = "f2435000-0000-4000-8000-000000000003";

const SETTINGS: Record<string, string> = {
  NEWS_MEDIA_R2_ENABLED: "true",
  NEWS_MEDIA_R2_ACCOUNT_ID: "acct-news",
  NEWS_MEDIA_R2_ACCESS_KEY_ID: "key-news",
  NEWS_MEDIA_R2_SECRET_ACCESS_KEY: "secret-news",
  NEWS_MEDIA_R2_BUCKET: "bucket-news",
  NEWS_MEDIA_R2_PUBLIC_BASE_URL: "https://media.example.test",
  EDGE_CACHE_MODE: "on",
  SOCIAL_PUBLISHING_ENABLED: "true",
  CHANNEL_ACCOUNTS_ENABLED: "true",
  APP_URL: "https://cms.example.test"
};

const suite = integrationEnabled ? describe : describe.skip;

suite("the publish job as the worker role", () => {
  const before = new Map<string, string | undefined>();

  const turnOn = (prefix: string) => {
    for (const [name, value] of Object.entries(SETTINGS))
      if (name.startsWith(prefix)) process.env[name] = value;
  };

  const seedPost = (slug: string, fields: Record<string, unknown>) =>
    getAdminSql()`
      INSERT INTO awcms_blog_posts ${getAdminSql()({
        tenant_id: TENANT,
        author_tenant_user_id: AUTHOR,
        title: slug,
        slug,
        content_json: {},
        content_text: "body",
        visibility: "public",
        locale: "id",
        ...fields
      })}
    `;
  const anHourAgo = () => new Date(Date.now() - 3_600_000);
  const seedDue = (slug: string, fields: Record<string, unknown> = {}) =>
    seedPost(slug, {
      status: "scheduled",
      scheduled_at: anHourAgo(),
      ...fields
    });

  const statuses = async () =>
    Object.fromEntries(
      (
        (await getAdminSql()`
          SELECT slug, status FROM awcms_blog_posts WHERE tenant_id = ${TENANT}
        `) as { slug: string; status: string }[]
      ).map((row) => [row.slug, row.status])
    );
  const purges = async () =>
    (await getAdminSql()`
      SELECT DISTINCT tenant_id, reason, status FROM awcms_edge_cache_purges
    `) as { tenant_id: string; reason: string; status: string }[];

  const publish = (socialPublishing?: SocialPublishingPort) =>
    publishDueScheduledPosts(
      getWorkerRoleSql(),
      TENANT,
      mediaLibraryPortAdapter,
      {},
      socialPublishing
    );

  /** What PostgreSQL answers to a statement of the worker for this tenant. */
  const refusal = (run: (tx: Bun.SQL) => Promise<unknown>) =>
    withTenantOrThrow(getWorkerRoleSql(), TENANT, run).then(
      () => "accepted",
      (error: Error) => error.message
    );

  beforeAll(async () => {
    for (const name of Object.keys(SETTINGS))
      before.set(name, process.env[name]);
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    for (const name of Object.keys(SETTINGS)) delete process.env[name];
    await resetDatabase();

    const admin = getAdminSql();
    await admin`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT}, 'worker-rights', 'Worker Rights'),
             (${OTHER_TENANT}, 'worker-rights-2', 'Worker Rights 2')
    `;
    const [profile] = (await admin`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${TENANT}, 'person', 'Author') RETURNING id
    `) as { id: string }[];
    const [identity] = (await admin`
      INSERT INTO awcms_identities
        (tenant_id, profile_id, login_identifier, password_hash)
      VALUES (${TENANT}, ${profile!.id}, 'worker-rights@example.test', 'x')
      RETURNING id
    `) as { id: string }[];
    await admin`
      INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
      VALUES (${AUTHOR}, ${TENANT}, ${identity!.id})
    `;
  });

  afterEach(() => {
    for (const [name, value] of before)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });

  test("it publishes and holds back posts of a tenant with managed media", async () => {
    if (!workerRoleActivated) return;

    turnOn("NEWS_MEDIA");
    await getAdminSql()`
      INSERT INTO awcms_media_library_tenant_state
        (tenant_id, managed_media_enforced_at, updated_at)
      VALUES (${TENANT}, now(), now())
    `;
    await seedDue("ready");
    await seedDue("unknown-image", { featured_media_id: crypto.randomUUID() });

    await publish();
    expect(await statuses()).toEqual({
      ready: "published",
      "unknown-image": "scheduled"
    });
  });

  test("it publishes while the page cache is on, and asks to purge", async () => {
    if (!workerRoleActivated) return;

    turnOn("EDGE_CACHE");
    await seedDue("ready");

    await publish();
    expect(await statuses()).toEqual({ ready: "published" });
    expect(await purges()).toEqual([
      { tenant_id: TENANT, reason: "blog.post.published", status: "pending" }
    ]);
  });

  test("it withdraws while the page cache is on, and asks to purge", async () => {
    if (!workerRoleActivated) return;

    turnOn("EDGE_CACHE");
    await seedPost("over", {
      status: "published",
      published_at: new Date(Date.now() - 7_200_000),
      unpublish_at: anHourAgo()
    });

    await unpublishDuePosts(getWorkerRoleSql(), TENANT);
    expect(await statuses()).toEqual({ over: "archived" });
    expect(await purges()).toEqual([
      { tenant_id: TENANT, reason: "blog.post.unpublished", status: "pending" }
    ]);
  });

  test("it queues a published post for social publishing", async () => {
    if (!workerRoleActivated) return;

    for (const name of ["SOCIAL_", "CHANNEL_", "APP_URL"]) turnOn(name);
    const admin = getAdminSql();
    const ring = resolveChannelSecretsRing({
      CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${randomBytes(32).toString("base64")}`
    } as unknown as NodeJS.ProcessEnv);
    const { secretId } = await withTenantOrThrow(
      getRuntimeSql(),
      TENANT,
      (tx) =>
        createKeyRingSecretStore(() => ring).put(tx, {
          tenantId: TENANT,
          purpose: "provider_access_token",
          plaintext: "invented",
          createdBy: null
        })
    );
    const [connection] = (await admin`
      INSERT INTO awcms_channel_provider_connections
        (tenant_id, provider, auth_mode, grant_state, access_secret_id)
      VALUES (${TENANT}, 'facebook', 'oauth2', 'active', ${secretId})
      RETURNING id
    `) as { id: string }[];
    const [account] = (await admin`
      INSERT INTO awcms_channel_accounts
        (tenant_id, provider, account_kind, external_id, display_name,
         auth_mode, status, connection_id)
      VALUES (${TENANT}, 'facebook', 'page', '2435', 'Page', 'oauth2',
              'connected', ${connection!.id})
      RETURNING id
    `) as { id: string }[];
    await admin`
      INSERT INTO awcms_channel_account_capabilities
        (tenant_id, account_id, capability, state, evidence_kind, evidence_ref,
         matrix_version, verified_at)
      VALUES (${TENANT}, ${account!.id}, 'publish', 'granted',
              'app_review_reference', 'evidence', ${PROVIDER_MATRIX_VERSION},
              now())
    `;
    await admin`
      INSERT INTO awcms_social_publishing_settings
        (tenant_id, auto_publish_enabled, approval_required)
      VALUES (${TENANT}, true, false)
    `;
    await admin`
      INSERT INTO awcms_social_publish_rules
        (tenant_id, trigger_event, channel_account_id, enabled)
      VALUES (${TENANT}, 'scheduled_published', ${account!.id}, true)
    `;
    await seedDue("ready");

    await publish(
      createSocialPublishingPortAdapter({
        mediaPort: mediaLibraryPortAdapter,
        registry: createSocialAdapterRegistry([
          createFakeSocialAdapter("facebook")
        ])
      })
    );

    expect(await statuses()).toEqual({ ready: "published" });
    // A failure of this part never stops the post, so its result is asked for.
    expect(
      (await admin`
        SELECT channel_account_id, status FROM awcms_social_publish_jobs
        WHERE tenant_id = ${TENANT}
      `) as unknown[]
    ).toEqual([{ channel_account_id: account!.id, status: "queued" }]);
  });

  test("it can ask for a purge of its own tenant only, with no other column", async () => {
    if (!workerRoleActivated) return;

    expect(
      await refusal(
        (tx) => tx`
          INSERT INTO awcms_edge_cache_purges (tenant_id, surrogate_key, reason)
          VALUES (${OTHER_TENANT}, 'k', 'r')
        `
      )
    ).toContain("row-level security");

    for (const [column, value] of [
      ["id", crypto.randomUUID()],
      ["status", "done"],
      ["attempts", 5],
      ["lease_expires_at", new Date()],
      ["last_error", "x"],
      ["created_at", new Date()],
      ["updated_at", new Date()],
      ["completed_at", new Date()]
    ] as const) {
      expect(
        await refusal(
          (tx) =>
            tx`INSERT INTO awcms_edge_cache_purges ${tx({
              tenant_id: TENANT,
              surrogate_key: "k",
              reason: "r",
              [column]: value
            })}`
        ),
        column
      ).toContain("permission denied");
    }
    expect(await purges()).toEqual([]);
  });

  test("it reads the media switch and cannot change it", async () => {
    if (!workerRoleActivated) return;

    const held = async (table: string) =>
      (
        (await getAdminSql()`
          SELECT privilege
          FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'])
            AS privilege
          WHERE has_table_privilege('awcms_worker', ${table}, privilege)
        `) as { privilege: string }[]
      ).map((row) => row.privilege);

    expect(await held("awcms_media_library_tenant_state")).toEqual(["SELECT"]);
    // sql/068. The right to insert is on three columns, not on the table.
    expect(await held("awcms_edge_cache_purges")).toEqual([
      "SELECT",
      "UPDATE",
      "DELETE"
    ]);
  });
});
