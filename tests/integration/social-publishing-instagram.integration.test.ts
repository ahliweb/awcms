/**
 * The Instagram Professional connector end to end against PostgreSQL (Issue
 * #1147, ADR-0157 section 6, ADR-0174): the dispatcher runs on a REAL login as
 * `awcms_social_dispatch`, exactly as `social-publishing:dispatch` does in
 * production, with the real credential adapter, the real Instagram adapter and a
 * FAKE Graph behind the adapter's HTTP seam (no network, no real account).
 * Covered:
 *
 *   * two Professional accounts (business and creator) of ONE tenant: each is
 *     published with ITS OWN token to ITS OWN id, and no token reaches a row;
 *   * the wrong Instagram account (a token that answers as another user): the
 *     job fails NEEDS_REAUTH, the account degrades, nothing is created;
 *   * partial target publish: a container that fails leaves the sibling alone and
 *     a second pass sends nothing again;
 *   * an expired token holds the job with no call; a slow container retries
 *     with a new container; a lost answer at `media_publish` waits for an
 *     operator and is never retried; throttling waits for the usage header;
 *   * text and PNG are refused at enqueue, never downgraded;
 *   * the role reads ONLY the token of a live, publish-granted Facebook or
 *     Instagram account, and cannot widen its writes; `security:readiness` pins
 *     and probes the policies and fails when one is widened.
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
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import type { SsrfGuardResult } from "../../src/lib/auth/ssrf-guard";
import { resetProviderCircuitBreakersForTests } from "../../src/lib/database/circuit-breaker";
import { assertConnectedAsSocialDispatchRole } from "../../src/lib/database/social-publishing-dispatch-client";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { setAccountConnection } from "../../src/modules/channel-accounts/application/account-connection-directory";
import { createChannelAccountPortAdapter } from "../../src/modules/channel-accounts/application/channel-account-port-adapter";
import { createChannelSenderCredentialAdapter } from "../../src/modules/channel-accounts/application/channel-sender-credential-adapter";
import { createKeyRingSecretStore } from "../../src/modules/channel-accounts/application/secret-store";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import { PROVIDER_MATRIX_VERSION } from "../../src/modules/channel-accounts/domain/provider-matrix";
import {
  enqueuePublication,
  type EnqueueInput
} from "../../src/modules/social-publishing/application/publication-enqueue";
import {
  dispatchSocialPublishQueue,
  noPublishCredentialPort
} from "../../src/modules/social-publishing/application/social-publish-dispatch";
import type { SocialPublishHttp } from "../../src/modules/social-publishing/domain/social-publish-adapter";
import {
  buildContentSnapshot,
  type MediaFacts
} from "../../src/modules/social-publishing/domain/social-publish-content";
import { createInstagramPublishingAdapter } from "../../src/modules/social-publishing/infrastructure/instagram-publishing-adapter";
import { createSocialAdapterRegistry } from "../../src/modules/social-publishing/infrastructure/social-adapter-registry";
import { articlePublicationStatusAdapter } from "../../src/modules/blog-content/application/article-publication-status-adapter";
import { mediaPublicationRecheckAdapter } from "../../src/modules/media-library/application/media-publication-recheck-adapter";
import {
  SOCIAL_DISPATCH_PINNED_POLICIES,
  SOCIAL_DISPATCH_WRITE_POLICIES,
  checkWorkerSetupRoleGrants,
  pinPolicyExpression,
  probeSocialDispatchInstagramBoundary,
  probeSocialDispatchSecretVisibility
} from "../../scripts/security-readiness";
import { PUBLICATION_SOURCE_CHECKS } from "../../scripts/social-publishing-dispatch";

void articlePublicationStatusAdapter;
void mediaPublicationRecheckAdapter;

const TENANT_A = "a1147000-0000-4000-8000-00000000000a";
const TENANT_B = "a1147000-0000-4000-8000-00000000000b";
const ROLE = "awcms_social_dispatch";
const ROLE_PASSWORD = "t1147-fixture-password";
const FIXTURE_ACTOR = "a1147000-0000-4000-8000-0000000000ff";

const bytes = (mul: number) =>
  Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * mul + 5) % 251)
  ).toString("base64");
const ring = resolveChannelSecretsRing({
  CHANNEL_SECRETS_ENCRYPTION_KEYS: `k1:${bytes(23)}`
} as unknown as NodeJS.ProcessEnv);

if (!ring.ok) throw new Error(ring.reason);

const store = createKeyRingSecretStore(() => ring);
const ENV = {
  SOCIAL_PUBLISHING_ENABLED: "true",
  SOCIAL_PUBLISHING_INSTAGRAM_ENABLED: "true",
  CHANNEL_ACCOUNTS_ENABLED: "true",
  APP_ENV: "test"
} as unknown as NodeJS.ProcessEnv;
const publishers = createChannelAccountPortAdapter({ env: ENV });
const credentials = createChannelSenderCredentialAdapter({ store, env: ENV });

/** A virtual clock: the adapter's preparation budget advances only by waiting. */
let virtualMs = 0;
const instagram = createInstagramPublishingAdapter({
  sleep: async (ms) => {
    virtualMs += ms;
  },
  now: () => virtualMs
});
const registry = createSocialAdapterRegistry([instagram]);

const inTenant = <T>(
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
) => withTenantOrThrow(getRuntimeSql(), tenantId, fn);

const at = (minutes: number) => {
  const instant = new Date(Date.now() + minutes * 60_000 + 1000);

  return () => instant;
};

let dispatchSql: Bun.SQL | undefined;

function roleSql(): Bun.SQL {
  if (!dispatchSql) throw new Error("the dispatch role login is not open");

  return dispatchSql;
}

// ---------------------------------------------------------------------------
// The fake Graph (graph.instagram.com), behind the adapter's HTTP seam.
// ---------------------------------------------------------------------------

type Call = {
  stage: "me" | "create" | "status" | "publish";
  igId: string | null;
  token: string;
  body: string;
};
type Reply =
  | { status: number; body: unknown; headers?: Record<string, string> }
  | { lost: true };

const calls: Call[] = [];
/** token -> the Instagram id that token answers as in `GET /me`. */
const tokenOwner = new Map<string, { id: string; type: string }>();
let override: (call: Call) => Reply | undefined = () => undefined;
let published = 0;

const graphHttp: SocialPublishHttp = async (url, init) => {
  const parsed = new URL(url);
  const path = parsed.pathname;
  const token = (init?.headers?.Authorization ?? "").replace(/^Bearer /, "");
  const body = typeof init?.body === "string" ? init.body : "";
  const media = path.match(/^\/v27\.0\/([0-9]+)\/(media|media_publish)$/);
  let call: Call;
  let natural: Reply;

  if (path === "/v27.0/me") {
    const owner = tokenOwner.get(token);

    call = { stage: "me", igId: null, token, body };
    natural = owner
      ? {
          status: 200,
          body: { data: [{ user_id: owner.id, account_type: owner.type }] }
        }
      : { status: 400, body: { error: { code: 190, message: "x" } } };
  } else if (media && media[2] === "media") {
    call = { stage: "create", igId: media[1]!, token, body };
    natural = { status: 200, body: { id: `${media[1]}9${calls.length}` } };
  } else if (media) {
    call = { stage: "publish", igId: media[1]!, token, body };
    published += 1;
    natural = { status: 200, body: { id: `${media[1]}8${published}` } };
  } else if (path.match(/^\/v27\.0\/[0-9]+$/)) {
    call = { stage: "status", igId: null, token, body };
    natural = { status: 200, body: { status_code: "FINISHED" } };
  } else {
    throw new Error(`unexpected Graph URL ${url}`);
  }

  calls.push(call);

  const reply = override(call) ?? natural;

  if ("lost" in reply) {
    return { ok: false, reason: "request_failed" } as SsrfGuardResult;
  }

  return {
    ok: true,
    response: new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { "content-type": "application/json", ...reply.headers }
    })
  };
};

const stages = (...wanted: Call["stage"][]) =>
  calls.filter((call) => wanted.includes(call.stage));

function dispatch(
  tenantId: string,
  over: Partial<Parameters<typeof dispatchSocialPublishQueue>[2]> = {}
) {
  return dispatchSocialPublishQueue(roleSql(), tenantId, {
    publishers,
    credentials,
    health: publishers,
    sources: PUBLICATION_SOURCE_CHECKS,
    registry,
    env: ENV,
    clock: at(0),
    http: () => graphHttp,
    ...over
  });
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// Instagram ids are 17 digits: past 2^53, so the counter is a plain integer
// that is padded into the string, never added to a big number.
let idSeq = 0;

type Account = {
  id: string;
  igId: string;
  token: string;
  connectionId: string;
  secretId: string;
};

async function seedAccount(
  tenantId: string,
  seed: {
    provider?: string;
    kind?: string;
    capability?: "granted" | "denied";
    grantState?: string;
    expiresAt?: Date | null;
    type?: string;
    status?: string;
  } = {}
): Promise<Account> {
  const admin = getAdminSql();
  const provider = seed.provider ?? "instagram";
  const igId = `17841400${String((idSeq += 1)).padStart(9, "0")}`;
  const token = `IGTEST-${tenantId.slice(-1)}-${igId}`;
  const access = await inTenant(tenantId, (tx) =>
    store.put(tx, {
      tenantId,
      purpose: "provider_access_token",
      plaintext: token,
      createdBy: null
    })
  );
  const connection = (await admin`
    INSERT INTO awcms_channel_provider_connections
      (tenant_id, provider, auth_mode, grant_state, access_secret_id,
       expires_at)
    VALUES (${tenantId}, ${provider}, 'oauth2', ${seed.grantState ?? "active"},
            ${access.secretId},
            ${seed.expiresAt === undefined ? new Date(Date.now() + 30 * 86400_000) : seed.expiresAt})
    RETURNING id
  `) as { id: string }[];
  const account = (await admin`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name,
       auth_mode, status, connection_id)
    VALUES (${tenantId}, ${provider}, ${seed.kind ?? "professional_account"},
            ${igId}, ${`Account ${igId}`}, 'oauth2',
            ${seed.status ?? "connected"}, ${connection[0]!.id})
    RETURNING id
  `) as { id: string }[];
  const granted = (seed.capability ?? "granted") === "granted";

  await admin`
    INSERT INTO awcms_channel_account_capabilities
      (tenant_id, account_id, capability, state, evidence_kind, evidence_ref,
       matrix_version, verified_at)
    VALUES (${tenantId}, ${account[0]!.id}, 'publish',
            ${granted ? "granted" : "denied"},
            ${granted ? "app_review_reference" : null},
            ${granted ? "meta-app-review-fixture" : null},
            ${PROVIDER_MATRIX_VERSION}, ${granted ? new Date() : null})
  `;
  tokenOwner.set(token, { id: igId, type: seed.type ?? "BUSINESS" });

  return {
    id: account[0]!.id,
    igId,
    token,
    connectionId: connection[0]!.id,
    secretId: access.secretId
  };
}

async function seedMedia(tenantId: string): Promise<string> {
  const id = crypto.randomUUID();

  await getAdminSql()`
    INSERT INTO awcms_news_media_objects
      (id, tenant_id, bucket_name, object_key, public_url, mime_type,
       size_bytes, status, created_by_tenant_user_id, copyright_status,
       rights_verification_status, rights_verified_by, rights_verified_at)
    VALUES (${id}, ${tenantId}, 'fixture',
            ${`news-media/${tenantId}/2026/12/${id}.jpg`},
            ${`https://cdn.example/m/${id}.jpg`}, 'image/jpeg', 200000,
            'verified', ${FIXTURE_ACTOR}, 'owned', 'verified',
            ${FIXTURE_ACTOR}, ${new Date()})
  `;

  return id;
}

const jpegFacts = (): MediaFacts => ({
  publicUrl: "https://cdn.example/m/harbour.jpg",
  altText: "Harbour",
  mimeType: "image/jpeg",
  sizeBytes: 200_000,
  creditLine: "Fixture Photo",
  copyrightStatus: "owned"
});

function snapshot(media: MediaFacts | null, caption = "Hello Instagram.") {
  const built = buildContentSnapshot({
    title: "Headline",
    caption,
    linkUrl: "https://cms.example/blog/a/headline",
    media
  });

  if (!built.ok) throw new Error(`fixture: ${built.code}`);

  return built.snapshot;
}

async function imageInput(
  tenantId: string,
  accountIds: string[],
  over: Partial<EnqueueInput> = {}
): Promise<EnqueueInput> {
  return {
    source: { kind: "manual" },
    snapshot: snapshot(jpegFacts()),
    // A REAL registry row: the dispatcher re-checks it (ADR-0157 L8).
    mediaObjectId: await seedMedia(tenantId),
    accountIds,
    approvalRequired: false,
    notBefore: null,
    actorTenantUserId: null,
    correlationId: "corr-1147",
    ...over
  };
}

const enqueue = (tenantId: string, value: EnqueueInput) =>
  inTenant(tenantId, (tx) =>
    enqueuePublication(tx, tenantId, value, { publishers, registry })
  );

type JobRow = {
  id: string;
  channel_account_id: string;
  status: string;
  attempt_count: number;
  hold_count: number;
  failure_code: string | null;
  external_post_id: string | null;
  external_post_url: string | null;
  next_attempt_at: Date;
};

async function jobsOf(publicationId: string): Promise<JobRow[]> {
  return (await getAdminSql()`
    SELECT id, channel_account_id, status, attempt_count, hold_count,
           failure_code, external_post_id, external_post_url, next_attempt_at
    FROM awcms_social_publish_jobs WHERE publication_id = ${publicationId}
    ORDER BY created_at, id
  `) as JobRow[];
}

const byAccount = (rows: JobRow[], accountId: string) =>
  rows.find((row) => row.channel_account_id === accountId)!;

async function seedTenants(): Promise<void> {
  for (const [id, code] of [
    [TENANT_A, "ig1147-a"],
    [TENANT_B, "ig1147-b"]
  ] as const) {
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${id}, ${code}, ${code})
    `;
  }
}

const suite = integrationEnabled ? describe : describe.skip;

suite("the Instagram Professional connector against PostgreSQL", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();

    const admin = getAdminSql();
    const database = (
      (await admin`SELECT current_database() AS name`) as { name: string }[]
    )[0]!.name;
    const url = new URL(process.env.DATABASE_URL!);

    url.username = ROLE;
    url.password = ROLE_PASSWORD;
    url.pathname = `/${database}`;

    await admin.unsafe(`ALTER ROLE ${ROLE} LOGIN PASSWORD '${ROLE_PASSWORD}'`);
    dispatchSql = new Bun.SQL(url.toString(), { max: 2 });
  });

  afterAll(async () => {
    await dispatchSql?.close({ timeout: 1 });
    dispatchSql = undefined;
    await getAdminSql().unsafe(`ALTER ROLE ${ROLE} NOLOGIN PASSWORD NULL`);
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    resetProviderCircuitBreakersForTests();
    calls.length = 0;
    published = 0;
    virtualMs = 0;
    tokenOwner.clear();
    override = () => undefined;
    await seedTenants();
  });

  test("the dispatcher's connection IS awcms_social_dispatch, and a superuser connection is refused", async () => {
    await assertConnectedAsSocialDispatchRole(roleSql());

    let refused = false;

    try {
      await assertConnectedAsSocialDispatchRole(getAdminSql());
    } catch {
      refused = true;
    }

    expect(refused).toBe(true);
  });

  test("two Professional accounts (business and creator) of ONE tenant: each is published with ITS OWN token to ITS OWN id; no token reaches a row", async () => {
    const business = await seedAccount(TENANT_A, { type: "BUSINESS" });
    const creator = await seedAccount(TENANT_A, { type: "MEDIA_CREATOR" });
    const other = await seedAccount(TENANT_B);
    const pub = await enqueue(
      TENANT_A,
      await imageInput(TENANT_A, [business.id, creator.id])
    );
    const otherPub = await enqueue(
      TENANT_B,
      await imageInput(TENANT_B, [other.id])
    );

    expect(pub.jobsCreated).toBe(2);

    const result = await dispatch(TENANT_A);

    expect(result.published).toBe(2);

    // Tenant B untouched by tenant A's pass.
    expect(
      (await jobsOf(otherPub.publicationId!)).every(
        (job) => job.status === "queued"
      )
    ).toBe(true);

    for (const account of [business, creator]) {
      const own = calls.filter((call) => call.token === account.token);

      expect(own.map((call) => call.stage)).toEqual([
        "me",
        "create",
        "status",
        "publish"
      ]);
      expect(
        own
          .filter((call) => call.igId !== null)
          .every((call) => call.igId === account.igId)
      ).toBe(true);
    }

    // The container carries the snapshot's image and caption.
    const create = stages("create")[0]!;

    expect(JSON.parse(create.body)).toEqual({
      image_url: "https://cdn.example/m/harbour.jpg",
      caption: "Hello Instagram.\nhttps://cms.example/blog/a/headline"
    });

    const rows = await jobsOf(pub.publicationId!);

    for (const account of [business, creator]) {
      const job = byAccount(rows, account.id);

      expect(job.status).toBe("published");
      expect(job.external_post_id).toMatch(/^[1-9][0-9]{0,31}$/);
      // The adapter lists no host: no URL is ever stored.
      expect(job.external_post_url).toBeNull();
    }

    const leaked = (await getAdminSql()`
      SELECT
        (SELECT count(*) FROM awcms_social_publish_jobs
          WHERE coalesce(last_error, '') || coalesce(external_post_url, '') LIKE '%IGTEST%')
        + (SELECT count(*) FROM awcms_social_publish_attempts
            WHERE coalesce(error_message, '') LIKE '%IGTEST%')
        + (SELECT count(*) FROM awcms_audit_events WHERE attributes::text LIKE '%IGTEST%')
        + (SELECT count(*) FROM awcms_domain_events WHERE payload::text LIKE '%IGTEST%')
        AS n
    `) as { n: number }[];

    expect(Number(leaked[0]!.n)).toBe(0);
  });

  test("the wrong Instagram account: the token answers as another user, the job fails NEEDS_REAUTH, the account degrades and nothing is created", async () => {
    const wrong = await seedAccount(TENANT_A);
    const healthy = await seedAccount(TENANT_A);

    // The credential stored for `wrong` belongs to another Instagram user.
    tokenOwner.set(wrong.token, { id: "17841499999999999", type: "BUSINESS" });

    const pub = await enqueue(
      TENANT_A,
      await imageInput(TENANT_A, [wrong.id, healthy.id])
    );
    const result = await dispatch(TENANT_A);

    expect(result.failed).toBe(1);
    expect(result.published).toBe(1);
    expect(byAccount(await jobsOf(pub.publicationId!), wrong.id)).toMatchObject(
      { status: "failed", failure_code: "NEEDS_REAUTH" }
    );
    expect(
      calls.filter((call) => call.token === wrong.token).map((c) => c.stage)
    ).toEqual(["me"]);

    const account = (await getAdminSql()`
      SELECT a.status, a.status_reason, h.state, h.reason_code
      FROM awcms_channel_accounts a
      JOIN awcms_channel_account_health h
        ON h.tenant_id = a.tenant_id AND h.account_id = a.id
      WHERE a.id = ${wrong.id}
    `) as Record<string, string>[];

    expect(account[0]).toEqual({
      status: "degraded",
      status_reason: "PUBLISH_CREDENTIAL_REJECTED",
      state: "failing",
      reason_code: "PUBLISH_CREDENTIAL_REJECTED"
    });
  });

  test("a personal account is refused as the token's owner type, the same way", async () => {
    const personal = await seedAccount(TENANT_A, { type: "PERSONAL" });
    const pub = await enqueue(
      TENANT_A,
      await imageInput(TENANT_A, [personal.id])
    );

    await dispatch(TENANT_A);

    expect((await jobsOf(pub.publicationId!))[0]).toMatchObject({
      status: "failed",
      failure_code: "NEEDS_REAUTH"
    });
    expect(stages("create", "publish")).toHaveLength(0);
  });

  test("partial target publish: a container that fails leaves the sibling published, and a second pass sends nothing", async () => {
    const good = await seedAccount(TENANT_A);
    const bad = await seedAccount(TENANT_A);

    override = (call) =>
      call.stage === "status" && call.token === bad.token
        ? { status: 200, body: { status_code: "ERROR" } }
        : undefined;

    const pub = await enqueue(
      TENANT_A,
      await imageInput(TENANT_A, [good.id, bad.id])
    );
    const first = await dispatch(TENANT_A);

    expect(first.published).toBe(1);
    expect(first.failed).toBe(1);
    expect(byAccount(await jobsOf(pub.publicationId!), bad.id)).toMatchObject({
      status: "failed",
      failure_code: "IG_MEDIA_REJECTED"
    });
    // Nothing was published for the failed target.
    expect(
      stages("publish").filter((call) => call.token === bad.token)
    ).toHaveLength(0);

    calls.length = 0;

    const replay = await dispatch(TENANT_A, { clock: at(60) });

    expect(replay.claimed).toBe(0);
    expect(calls).toHaveLength(0);
  });

  test("an expired token holds the job and makes no call; a container that is not ready retries with a new container", async () => {
    const expired = await seedAccount(TENANT_A, {
      expiresAt: new Date(Date.now() - 3600_000)
    });
    const slow = await seedAccount(TENANT_A);

    override = (call) =>
      call.stage === "status" && call.token === slow.token
        ? { status: 200, body: { status_code: "IN_PROGRESS" } }
        : undefined;

    const pub = await enqueue(
      TENANT_A,
      await imageInput(TENANT_A, [expired.id, slow.id])
    );
    await dispatch(TENANT_A);

    const rows = await jobsOf(pub.publicationId!);

    // The dispatcher waits for the connector's refresh or a re-authorisation
    // (CONNECTION_EXPIRED); it neither fails the job nor calls the provider.
    expect(byAccount(rows, expired.id)).toMatchObject({
      status: "retry_wait",
      failure_code: "HELD_CONNECTION_EXPIRED"
    });
    expect(calls.some((call) => call.token === expired.token)).toBe(false);
    expect(byAccount(rows, slow.id)).toMatchObject({
      status: "retry_wait",
      failure_code: "IG_CONTAINER_NOT_READY"
    });
    expect(
      stages("publish").filter((call) => call.token === slow.token)
    ).toHaveLength(0);
  });

  test("a lost answer waits for an operator and is never retried, before media_publish as at it (the dispatcher treats any lost HTTP answer as unknown)", async () => {
    const lostPublish = await seedAccount(TENANT_A);
    const lostCreate = await seedAccount(TENANT_A);

    override = (call) =>
      (call.stage === "publish" && call.token === lostPublish.token) ||
      (call.stage === "create" && call.token === lostCreate.token)
        ? { lost: true }
        : undefined;

    const pub = await enqueue(
      TENANT_A,
      await imageInput(TENANT_A, [lostPublish.id, lostCreate.id])
    );
    const result = await dispatch(TENANT_A);
    const rows = await jobsOf(pub.publicationId!);

    // The adapter calls a lost answer BEFORE media_publish retryable (nothing
    // is public); the dispatcher reads an ambiguous HTTP result as unknown for
    // every adapter, so both jobs wait for an operator. Safe, and stated.
    expect(result.unknown).toBe(2);
    expect(byAccount(rows, lostPublish.id)).toMatchObject({
      status: "needs_reconciliation",
      failure_code: "IG_ANSWER_LOST"
    });
    expect(byAccount(rows, lostCreate.id)).toMatchObject({
      status: "needs_reconciliation",
      failure_code: "IG_ANSWER_LOST"
    });

    calls.length = 0;
    override = () => undefined;
    await dispatch(TENANT_A, { clock: at(600) });

    expect(stages("publish")).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  test("throttling (80002 with a usage header): retry_wait for the time the header asks, nothing failed", async () => {
    const account = await seedAccount(TENANT_A);

    override = (call) =>
      call.stage === "create"
        ? {
            status: 400,
            body: { error: { code: 80002, message: "x" } },
            headers: {
              "x-business-use-case-usage": JSON.stringify({
                "1": [{ estimated_time_to_regain_access: 30 }]
              })
            }
          }
        : undefined;

    const pub = await enqueue(
      TENANT_A,
      await imageInput(TENANT_A, [account.id])
    );
    const before = Date.now();

    await dispatch(TENANT_A);

    const job = (await jobsOf(pub.publicationId!))[0]!;

    expect(job.status).toBe("retry_wait");
    expect(job.failure_code).toBe("IG_RATE_LIMITED");
    expect(job.next_attempt_at.getTime() - before).toBeGreaterThanOrEqual(
      29 * 60_000
    );
  });

  test("the account's daily cap still applies: three publications, a cap of two, the third waits", async () => {
    const account = await seedAccount(TENANT_A);

    for (let n = 0; n < 3; n += 1) {
      await enqueue(
        TENANT_A,
        await imageInput(TENANT_A, [account.id], {
          snapshot: snapshot(jpegFacts(), `Post ${n}.`)
        })
      );
    }

    const result = await dispatch(TENANT_A, {
      accountDailyCap: 2,
      perAccountBatch: 3
    });

    expect(result.published).toBe(2);
    expect(stages("publish")).toHaveLength(2);
  });

  test("text and PNG are refused at enqueue for Instagram, never downgraded", async () => {
    const account = await seedAccount(TENANT_A);
    const text = await enqueue(TENANT_A, {
      source: { kind: "manual" },
      snapshot: snapshot(null),
      mediaObjectId: null,
      accountIds: [account.id],
      approvalRequired: false,
      notBefore: null,
      actorTenantUserId: null,
      correlationId: "corr-1147"
    });
    const png = await enqueue(
      TENANT_A,
      await imageInput(TENANT_A, [account.id], {
        snapshot: snapshot({ ...jpegFacts(), mimeType: "image/png" })
      })
    );

    expect(text.accounts[0]).toMatchObject({ outcome: "refused" });
    expect(png.accounts).toEqual([
      {
        accountId: account.id,
        outcome: "refused",
        reason: "MEDIA_TYPE_UNSUPPORTED"
      }
    ]);
    expect(text.jobsCreated + png.jobsCreated).toBe(0);
  });

  test("with the credential path OFF (the default composition) nothing is decrypted and Graph is never called", async () => {
    const account = await seedAccount(TENANT_A);

    await enqueue(TENANT_A, await imageInput(TENANT_A, [account.id]));

    const result = await dispatch(TENANT_A, {
      credentials: noPublishCredentialPort
    });

    expect(result.published).toBe(0);
    expect(calls).toHaveLength(0);
  });

  test("#2358: nothing can be queued for a pending account, so connecting it sends nothing by itself", async () => {
    const account = await seedAccount(TENANT_A, { status: "pending" });
    const input = await imageInput(TENANT_A, [account.id]);
    const refused = await enqueue(TENANT_A, input);

    expect(refused.jobsCreated).toBe(0);
    expect(refused.accounts).toEqual([
      {
        accountId: account.id,
        outcome: "refused",
        reason: "ACCOUNT_PENDING"
      }
    ]);

    const [profile] = (await getAdminSql()`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${TENANT_A}, 'person', 'Operator') RETURNING id
    `) as { id: string }[];
    const [identity] = (await getAdminSql()`
      INSERT INTO awcms_identities
        (tenant_id, profile_id, login_identifier, password_hash)
      VALUES (${TENANT_A}, ${profile!.id}, 'operator@example.test', 'x')
      RETURNING id
    `) as { id: string }[];

    await getAdminSql()`
      INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
      VALUES (${FIXTURE_ACTOR}, ${TENANT_A}, ${identity!.id})
    `;

    // The person connects it: the token's own subject is the account.
    await getAdminSql()`
      UPDATE awcms_channel_provider_connections
      SET external_subject_id = ${account.igId}
      WHERE id = ${account.connectionId}
    `;

    const bound = await inTenant(TENANT_A, (tx) =>
      setAccountConnection(
        tx,
        store,
        TENANT_A,
        FIXTURE_ACTOR,
        account.id,
        account.connectionId,
        account.connectionId
      )
    );

    expect(bound).toMatchObject({
      outcome: "set",
      account: { status: "connected" }
    });
    expect((await dispatch(TENANT_A)).published).toBe(0);
    expect(calls).toHaveLength(0);

    // From here on it works, for what is queued AFTER the act.
    expect((await enqueue(TENANT_A, input)).jobsCreated).toBe(1);
    expect((await dispatch(TENANT_A)).published).toBe(1);
  });

  test("a disconnect erases the ciphertext, and the role can no longer read the token", async () => {
    const account = await seedAccount(TENANT_A);

    // The account's own revoke path (channel_accounts) hard-deletes the secret.
    const { revokeConnection } =
      await import("../../src/modules/channel-accounts/application/connection-directory");
    const revoked = await inTenant(TENANT_A, (tx) =>
      revokeConnection(tx, store, TENANT_A, account.connectionId)
    );

    expect(revoked).toMatchObject({ outcome: "revoked" });

    const left = (await getAdminSql()`
      SELECT count(*)::int AS n FROM awcms_channel_secrets
      WHERE id = ${account.secretId}
    `) as { n: number }[];

    expect(left[0]!.n).toBe(0);
  });

  describe("the role's boundary (sql/775)", () => {
    test("as awcms_social_dispatch, only the token of a LIVE, publish-granted Facebook or Instagram account of the scoped tenant is readable", async () => {
      const live = await seedAccount(TENANT_A);
      const facebook = await seedAccount(TENANT_A, {
        provider: "facebook",
        kind: "page"
      });
      const denied = await seedAccount(TENANT_A, { capability: "denied" });
      const revoked = await seedAccount(TENANT_A, { status: "revoked" });
      const expired = await seedAccount(TENANT_A, { grantState: "expired" });
      const threads = await seedAccount(TENANT_A, {
        provider: "threads",
        kind: "profile"
      });
      const whatsapp = await seedAccount(TENANT_A, {
        provider: "whatsapp_cloud",
        kind: "waba_phone_number"
      });
      const otherTenant = await seedAccount(TENANT_B);

      const visible = await withTenantOrThrow(
        roleSql(),
        TENANT_A,
        async (tx) =>
          (await tx`SELECT id FROM awcms_channel_secrets`) as { id: string }[]
      );

      expect(visible.map((row) => row.id).sort()).toEqual(
        [live.secretId, facebook.secretId].sort()
      );

      for (const hidden of [
        denied,
        revoked,
        expired,
        threads,
        whatsapp,
        otherTenant
      ]) {
        expect(visible.map((row) => row.id)).not.toContain(hidden.secretId);
      }

      expect(
        await withTenantOrThrow(roleSql(), TENANT_A, (tx) =>
          credentials.resolvePublishCredential(tx, {
            tenantId: TENANT_A,
            accountId: live.id
          })
        )
      ).toEqual({ ok: true, credential: live.token });
    });

    test("it cannot read a refresh token of an Instagram connection", async () => {
      const account = await seedAccount(TENANT_A);
      const refresh = await inTenant(TENANT_A, (tx) =>
        store.put(tx, {
          tenantId: TENANT_A,
          purpose: "provider_refresh_token",
          plaintext: "IGTEST-refresh-not-a-secret",
          createdBy: null
        })
      );

      await getAdminSql()`
        UPDATE awcms_channel_provider_connections
        SET refresh_secret_id = ${refresh.secretId}
        WHERE id = ${account.connectionId}
      `;

      const visible = await withTenantOrThrow(
        roleSql(),
        TENANT_A,
        async (tx) =>
          (await tx`SELECT id FROM awcms_channel_secrets`) as { id: string }[]
      );

      expect(visible.map((row) => row.id)).toEqual([account.secretId]);
    });

    test("as the role, an Instagram job takes a media id and no URL, only declared codes, and a report degrades only a live Instagram account", async () => {
      const probe = await probeSocialDispatchInstagramBoundary(getAdminSql());

      expect(probe).toEqual({ ran: true });
    });

    test("readiness pins every dispatcher policy and its probes pass on the migrated database", async () => {
      for (const pin of [
        ...SOCIAL_DISPATCH_PINNED_POLICIES,
        ...SOCIAL_DISPATCH_WRITE_POLICIES
      ]) {
        expect(
          await pinPolicyExpression(getAdminSql(), pin),
          pin.policy
        ).toBeNull();
      }

      expect(await probeSocialDispatchSecretVisibility(getAdminSql())).toEqual({
        ran: true
      });
      expect((await checkWorkerSetupRoleGrants()).status).toBe("pass");
    });

    /**
     * Each widening drops the CURRENT policy (sql/775; the secret policy was
     * re-created by sql/1110) and installs a wider
     * one; readiness must go red and green again once it is restored.
     */
    const MUTATIONS: [string, string, string, (s: string) => string][] = [
      [
        "awcms_channel_secrets",
        "awcms_channel_secrets_social_dispatch_publish",
        "YouTube admitted next to Facebook and Instagram",
        (s) =>
          s.replace(
            "c.provider IN ('facebook', 'instagram')",
            "c.provider IN ('facebook', 'instagram', 'youtube')"
          )
      ],
      [
        "awcms_channel_secrets",
        "awcms_channel_secrets_social_dispatch_publish",
        "the provider test dropped",
        (s) => s.replace("AND c.provider IN ('facebook', 'instagram')", "")
      ],
      [
        "awcms_channel_secrets",
        "awcms_channel_secrets_social_dispatch_publish",
        "the publish capability no longer required",
        (s) => s.replace("AND k.state = 'granted'", "")
      ],
      [
        "awcms_channel_secrets",
        "awcms_channel_secrets_social_dispatch_publish",
        "the purpose of the connection no longer tested",
        (s) => s.replace("AND c.purpose = 'publishing'", "")
      ],
      [
        "awcms_social_publish_jobs",
        "awcms_social_publish_jobs_social_dispatch_update",
        "the Instagram media id shape relaxed to anything",
        (s) =>
          s.replace(
            "external_post_id ~ '^[1-9][0-9]{0,31}$'",
            "external_post_id IS NOT NULL"
          )
      ],
      [
        "awcms_social_publish_jobs",
        "awcms_social_publish_jobs_social_dispatch_update",
        "the Instagram branch replaced by a Facebook-shaped id",
        (s) =>
          s.replace(
            "external_post_id ~ '^[1-9][0-9]{0,31}$'",
            // A function: a "$'" in a replacement string is a JS pattern.
            () => "external_post_id ~ '^[0-9]{1,32}_[0-9]{1,32}$'"
          )
      ]
    ];

    for (const [table, policy, label, widen] of MUTATIONS) {
      test(`readiness FAILS with ${label} on ${policy}, and passes once it is restored`, async () => {
        const local = new Bun.SQL(process.env.DATABASE_URL!, { max: 1 });
        const original = await Bun.file(
          table === "awcms_channel_secrets"
            ? "sql/1110_awcms_channel_connection_purpose.sql"
            : "sql/775_awcms_social_dispatch_instagram.sql"
        ).text();
        const from = original.indexOf(`CREATE POLICY ${policy}\n`);
        const statement = original.slice(
          from,
          original.indexOf("\n  );\n", from) + "\n  );".length
        );
        const mutated = widen(statement);

        expect(from).toBeGreaterThan(0);
        expect(mutated).not.toBe(statement);

        try {
          await local.unsafe(`DROP POLICY ${policy} ON ${table}`);

          let status: string;
          let secretProbe: { ran: boolean; finding?: string };
          let instagramProbe: { ran: boolean; finding?: string };

          try {
            await local.unsafe(mutated);
            status = (await checkWorkerSetupRoleGrants()).status;
            secretProbe = await probeSocialDispatchSecretVisibility(local);
            instagramProbe = await probeSocialDispatchInstagramBoundary(local);
          } finally {
            await local.unsafe(`DROP POLICY IF EXISTS ${policy} ON ${table}`);
            await local.unsafe(statement);
          }

          // The pin catches every widening; the behavioural probes catch the
          // ones that change what the role can do.
          expect(status).toBe("fail");

          if (table === "awcms_channel_secrets") {
            expect(secretProbe.finding).toBeDefined();
          } else {
            expect(instagramProbe.finding).toBeDefined();
          }

          expect((await checkWorkerSetupRoleGrants()).status).toBe("pass");
        } finally {
          await local.close({ timeout: 1 });
        }
      });
    }

    test("the credential-rejected function with its Instagram branch removed leaves an Instagram account undegraded, and readiness FAILS", async () => {
      const local = new Bun.SQL(process.env.DATABASE_URL!, { max: 1 });
      const original = await Bun.file(
        "sql/775_awcms_social_dispatch_instagram.sql"
      ).text();
      const from = original.indexOf(
        "CREATE OR REPLACE FUNCTION awcms_social_report_credential_rejected("
      );
      const to = original.indexOf("$function$;", from) + "$function$;".length;
      const statement = original.slice(from, to);
      const mutated = statement.replace(
        "      OR (a.provider = 'instagram' AND a.account_kind = 'professional_account')\n",
        ""
      );

      expect(mutated).not.toBe(statement);

      try {
        await local.unsafe(mutated);

        const status = (await checkWorkerSetupRoleGrants()).status;
        const probe = await probeSocialDispatchInstagramBoundary(local);

        await local.unsafe(statement);

        expect(status).toBe("fail");
        expect(probe.finding).toBeDefined();
        expect((await checkWorkerSetupRoleGrants()).status).toBe("pass");
      } finally {
        await local.unsafe(statement);
        await local.close({ timeout: 1 });
      }
    });
  });
});
