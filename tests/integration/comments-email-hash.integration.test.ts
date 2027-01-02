/**
 * Comments after ADR-0179 slice 3 (Issue #1663), on a real PostgreSQL as the
 * request role: no commenter or reporter address hash is stored, the duplicate
 * fingerprint carries no address, and a reply subscription is keyed under
 * `COMMENTS_EMAIL_HASH_KEYS` with dual-read and upgrade on touch.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";
import { createHash, randomBytes } from "node:crypto";

import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  reportComment,
  submitComment
} from "../../src/modules/comments/application/comment-service";
import { createReplySubscription } from "../../src/modules/comments/application/reply-subscription";
import { resolvePublishedCommentableResource } from "../../src/modules/comments/application/commentable-resource-engine";
import { getOrCreateThread } from "../../src/modules/comments/application/comment-thread-directory";
import { DEFAULT_COMMENT_SETTINGS } from "../../src/modules/comments/domain/comment-settings";
import { getRegisteredCommentableResources } from "../../src/modules/comments/presentation/commentable-resources";
import {
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";

const suite = integrationEnabled ? describe : describe.skip;

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const TENANT_B = "22222222-2222-2222-2222-222222222222";
const AUTHOR = "33333333-3333-3333-3333-333333333333";
const ADDRESS = "visitor@example.com";

const k1 = randomBytes(32).toString("base64");
const k2 = randomBytes(32).toString("base64");
const ringEnv = (ring: string | undefined): NodeJS.ProcessEnv => ({
  COMMENTS_EMAIL_HASH_KEYS: ring,
  COMMENTS_SUBSCRIBER_ENCRYPTION_KEY: randomBytes(32).toString("base64")
});

const legacyHash = (address: string): string =>
  `sha256:${createHash("sha256").update(address).digest("hex")}`;

const settings = {
  ...DEFAULT_COMMENT_SETTINGS,
  minSubmitSeconds: 0,
  blockedTerms: []
};

async function seedTenant(id: string, code: string): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_tenants
      (id, tenant_code, tenant_name, legal_name, status, default_locale, default_theme)
    VALUES (${id}, ${code}, ${code + " Name"}, ${code + " Legal"}, 'active', 'en', 'light')
    ON CONFLICT (id) DO NOTHING
  `;
}

async function insertPost(tenantId: string, slug: string): Promise<string> {
  const id = crypto.randomUUID();

  await getAdminSql()`
    INSERT INTO awcms_blog_posts
      (id, tenant_id, author_tenant_user_id, title, slug, content_json, content_text,
       status, visibility, locale, published_at, created_at, updated_at)
    VALUES (
      ${id}, ${tenantId}, ${AUTHOR}, ${"Post " + slug}, ${slug}, '{}'::jsonb, 'body',
      'published', 'public', 'en', ${new Date("2026-01-01T00:00:00Z")}, now(), now()
    )
  `;

  return id;
}

type Submitted = { accepted: boolean; commentId: string | null };

async function submit(
  tenantId: string,
  postId: string,
  body: string,
  authorEmail: string | null,
  ipHash = "iphash"
): Promise<Submitted> {
  return withTenantOrThrow(getRuntimeSql(), tenantId, async (tx) => {
    const resolved = await resolvePublishedCommentableResource(
      tx,
      tenantId,
      {
        resourceType: "blog_post",
        resourceId: postId,
        locale: "en",
        tenantCode: "tenant-a"
      },
      getRegisteredCommentableResources()
    );

    if (!resolved) return { accepted: false, commentId: null };

    const thread = await getOrCreateThread(tx, tenantId, resolved, settings);
    const result = await submitComment(
      tx,
      tenantId,
      resolved,
      thread,
      settings,
      {
        body,
        parentId: null,
        authorKind: "anonymous",
        authorUserId: null,
        authorDisplayName: "Visitor",
        authorEmail,
        honeypot: "",
        elapsedMs: 10000,
        ipHash,
        userAgentHash: "uahash"
      }
    );

    return {
      accepted: result.accepted,
      commentId: result.accepted ? result.commentId : null
    };
  });
}

async function seedThread(tenantId: string): Promise<string> {
  const rows = (await getAdminSql()`
    INSERT INTO awcms_comments_threads
      (tenant_id, resource_type, resource_id, locale, url, comment_count)
    VALUES (${tenantId}, 'blog_post', 'post-1663', 'en', '/blog/x/post', 0)
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

type SubscriptionRow = { id: string; subscriber_email_hash: string };

async function subscriptions(tenantId: string): Promise<SubscriptionRow[]> {
  return (await getAdminSql()`
    SELECT id, subscriber_email_hash FROM awcms_comments_reply_subscriptions
    WHERE tenant_id = ${tenantId} ORDER BY created_at
  `) as SubscriptionRow[];
}

function subscribe(
  tenantId: string,
  threadId: string,
  env: NodeJS.ProcessEnv,
  commentId: string | null = null
) {
  return withTenantOrThrow(getRuntimeSql(), tenantId, (tx) =>
    createReplySubscription(
      tx,
      tenantId,
      { threadId, commentId, normalizedEmail: ADDRESS },
      // No mail queue in this suite: the confirmation counts as queued.
      { queue: async () => crypto.randomUUID(), cancel: async () => false },
      env
    )
  );
}

suite("comments keyed hashes and stopped writes (ADR-0179 slice 3)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  }, 120000);

  afterAll(async () => {
    await teardownIntegrationDatabase();
  }, 60000);

  beforeEach(async () => {
    await resetDatabase();
    await seedTenant(TENANT_A, "tenant-a");
    await seedTenant(TENANT_B, "tenant-b");
  }, 30000);

  test("a new comment stores the mask but NO address hash, and its fingerprint is not a function of the address", async () => {
    const post = await insertPost(TENANT_A, "alpha");
    const first = await submit(TENANT_A, post, "Hello there", ADDRESS);

    expect(first.accepted).toBe(true);

    const rows = (await getAdminSql()`
      SELECT author_email_hash, author_email_masked, content_fingerprint
      FROM awcms_comments_comments WHERE id = ${first.commentId}
    `) as {
      author_email_hash: string | null;
      author_email_masked: string | null;
      content_fingerprint: string;
    }[];

    expect(rows[0]!.author_email_hash).toBeNull();
    expect(rows[0]!.author_email_masked).not.toBeNull();
    expect(rows[0]!.author_email_masked).not.toContain("visitor@");

    const withAddress = createHash("sha256")
      .update(`${ADDRESS}\u0000hello there`)
      .digest("hex");

    expect(rows[0]!.content_fingerprint).not.toBe(withAddress);
  });

  test("duplicate detection survives: the same body from the same hashed IP is a duplicate whatever address was typed", async () => {
    const post = await insertPost(TENANT_A, "beta");

    expect((await submit(TENANT_A, post, "Same body", ADDRESS)).accepted).toBe(
      true
    );
    expect(
      (await submit(TENANT_A, post, "Same body", "someone-else@example.org"))
        .accepted
    ).toBe(false);
    expect((await submit(TENANT_A, post, "Same body", null)).accepted).toBe(
      false
    );
    // A different hashed IP is a different author.
    expect(
      (await submit(TENANT_A, post, "Same body", ADDRESS, "otheriphash"))
        .accepted
    ).toBe(true);
  });

  test("a report stores no reporter address hash (the parameter is gone)", async () => {
    const post = await insertPost(TENANT_A, "gamma");
    const comment = await submit(TENANT_A, post, "Reported text", null);
    const result = await withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
      reportComment(tx, TENANT_A, comment.commentId!, {
        reporterIpHash: "reporteriphash",
        reason: "spam",
        detail: null
      })
    );

    expect(result.ok).toBe(true);

    const rows = (await getAdminSql()`
      SELECT reporter_email_hash FROM awcms_comments_reports
      WHERE tenant_id = ${TENANT_A}
    `) as { reporter_email_hash: string | null }[];

    expect(rows).toHaveLength(1);
    expect(rows[0]!.reporter_email_hash).toBeNull();
  });

  test("a reply subscription is keyed (keyId:hex), tenant-bound, and de-duplicated", async () => {
    const threadA = await seedThread(TENANT_A);
    const threadB = await seedThread(TENANT_B);
    const env = ringEnv(`k1:${k1}`);
    const first = await subscribe(TENANT_A, threadA, env);
    const again = await subscribe(TENANT_A, threadA, env);

    expect(first).not.toBeNull();
    expect(again!.subscriptionId).toBe(first!.subscriptionId);

    await subscribe(TENANT_B, threadB, env);

    const a = await subscriptions(TENANT_A);
    const b = await subscriptions(TENANT_B);

    expect(a).toHaveLength(1);
    expect(a[0]!.subscriber_email_hash).toMatch(/^k1:[0-9a-f]{64}$/);
    expect(a[0]!.subscriber_email_hash).not.toBe(legacyHash(ADDRESS));
    expect(a[0]!.subscriber_email_hash).not.toBe(b[0]!.subscriber_email_hash);
  });

  test("with no usable ring nothing is stored, and never an unkeyed hash", async () => {
    const thread = await seedThread(TENANT_A);

    for (const ring of [undefined, "", "k1:short"]) {
      expect(await subscribe(TENANT_A, thread, ringEnv(ring))).toBeNull();
    }

    expect(await subscriptions(TENANT_A)).toHaveLength(0);
  });

  test("a legacy sha256: row is matched and upgraded under the active key instead of duplicating (dual-read)", async () => {
    const thread = await seedThread(TENANT_A);

    await getAdminSql()`
      INSERT INTO awcms_comments_reply_subscriptions
        (tenant_id, thread_id, subscriber_email_hash, subscriber_email_encrypted,
         unsubscribe_token_hash)
      VALUES (${TENANT_A}, ${thread}, ${legacyHash(ADDRESS)}, 'unresolvable', 'sha256:legacytoken')
    `;

    const before = await subscriptions(TENANT_A);
    const result = await subscribe(TENANT_A, thread, ringEnv(`k1:${k1}`));
    const after = await subscriptions(TENANT_A);

    expect(result).not.toBeNull();
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(before[0]!.id);
    expect(after[0]!.subscriber_email_hash).toMatch(/^k1:[0-9a-f]{64}$/);
  });

  test("rotation: a k1 row is matched under a ring that now writes k2, and rewritten to k2", async () => {
    const thread = await seedThread(TENANT_A);

    await subscribe(TENANT_A, thread, ringEnv(`k1:${k1}`));

    const rotated = ringEnv(`k2:${k2},k1:${k1}`);

    await subscribe(TENANT_A, thread, rotated);

    const rows = await subscriptions(TENANT_A);

    expect(rows).toHaveLength(1);
    expect(rows[0]!.subscriber_email_hash).toMatch(/^k2:[0-9a-f]{64}$/);

    // A ring that omits both ids cannot find the row: it adds a new one rather
    // than matching, which is why a key id is retired only at zero rows.
    await subscribe(
      TENANT_A,
      thread,
      ringEnv(`k3:${randomBytes(32).toString("base64")}`)
    );
    expect(await subscriptions(TENANT_A)).toHaveLength(2);
  });

  test("a whole-thread and a per-comment subscription for the same address stay separate", async () => {
    const post = await insertPost(TENANT_A, "delta");
    const comment = await submit(TENANT_A, post, "A comment", null);
    const thread = (await getAdminSql()`
      SELECT thread_id FROM awcms_comments_comments WHERE id = ${comment.commentId}
    `) as { thread_id: string }[];
    const env = ringEnv(`k1:${k1}`);

    await subscribe(TENANT_A, thread[0]!.thread_id, env, null);
    await subscribe(TENANT_A, thread[0]!.thread_id, env, comment.commentId);
    await subscribe(TENANT_A, thread[0]!.thread_id, env, comment.commentId);

    expect(await subscriptions(TENANT_A)).toHaveLength(2);
  });
});
