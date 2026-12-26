/**
 * The `push.delivery.progress` realtime topic end to end (Issue #1597, a slice
 * of #1171, ADR-0178): the REST snapshot and the SSE stream of the tenant's push
 * delivery progress, through the real routes and the real factory, against a
 * real PostgreSQL with real sessions.
 *
 * Covers what a database can answer: two tenants, a role revoked during a
 * stream, an expired session, wrong Origin, a missing permission (including
 * `diagnostics.read` alone, which is NOT this permission), reconnect with a
 * cursor, a foreign-tenant or malformed cursor, the per-actor connection cap, a
 * change set too large for one frame, and that no device, endpoint, recipient
 * or text is streamed.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test
} from "bun:test";
import type { APIContext, APIRoute } from "astro";
import { randomBytes } from "node:crypto";

import {
  createCookieJar,
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  getHandlerDatabaseClient,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import { hashSessionToken } from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { defineProgressSseRoute } from "../../src/modules/_shared/progress-sse-route";
import { createSseConnectionRegistry } from "../../src/modules/_shared/sse-progress";
import {
  announceDrain,
  resetDrainStateForTests
} from "../../src/lib/server/drain-state";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import {
  parsePushCursor,
  pushDeliveryProgressTopic
} from "../../src/modules/push-delivery/application/push-delivery-progress";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { GET as getSnapshot } from "../../src/pages/api/v1/push/progress";
import { GET as productionStream } from "../../src/pages/api/v1/push/progress/stream";
import { GET as queueStream } from "../../src/pages/api/v1/push/stream";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";

const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const PROGRESS = ["push_delivery.progress.read"];

type Envelope<T = unknown> = {
  success: boolean;
  data?: T;
  error?: { code: string; message: string };
};
type Snapshot = {
  cursor: string;
  counts: Record<string, number>;
  countWindowDays: number;
  recent: { id: string; status: string }[];
};
type SseEvent = { event: string; id?: string; data: unknown };

let tenantId = "";
let ownerTenantUserId = "";
let counter = 0;
const admin = () => getHandlerAdminSql();

async function bootstrap(): Promise<void> {
  const loginIdentifier = "pg-owner@example.com";
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "Push Co",
      tenantCode: "pg-one",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: loginIdentifier,
      ownerPassword: OWNER_PASSWORD,
      ownerDisplayName: "Owner"
    }
  });

  expect(setup.status).toBe(200);
  tenantId = setup.body.data.tenantId;

  const login = await invoke(authLogin, {
    method: "POST",
    path: "/api/v1/auth/login",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId
    },
    body: { loginIdentifier, password: OWNER_PASSWORD },
    cookies: createCookieJar()
  });

  expect(login.status).toBe(200);

  const owner = (await admin()`
    SELECT id FROM awcms_tenant_users WHERE tenant_id = ${tenantId} LIMIT 1
  `) as { id: string }[];

  ownerTenantUserId = owner[0]!.id;
}

async function seedUser(
  tenant: string,
  label: string,
  permissionKeys: readonly string[]
): Promise<{ token: string; tenantUserId: string; roleId: string }> {
  counter += 1;
  const sql = admin();
  const tag = `${label}-${counter}`;
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenant}, 'person', ${`User ${tag}`}) RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenant}, ${profile[0]!.id}, ${`${tag}@example.com`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const tenantUser = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenant}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];
  const token = `rt-${tag}-${Math.random().toString(36).slice(2)}`;

  await sql`
    INSERT INTO awcms_sessions
      (tenant_id, identity_id, token_hash, expires_at, assurance_level,
       last_authenticated_at)
    VALUES (${tenant}, ${identity[0]!.id}, ${hashSessionToken(token)},
            now() + interval '8 hours', 'aal1', now())
  `;

  const role = (await sql`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${tenant}, ${`role-${tag}`}, ${`Role ${tag}`}) RETURNING id
  `) as { id: string }[];

  for (const key of permissionKeys) {
    const [moduleKey, activityCode, action] = key.split(".");
    const permission = (await sql`
      SELECT id FROM awcms_permissions
      WHERE module_key = ${moduleKey!} AND activity_code = ${activityCode!}
        AND action = ${action!}
    `) as { id: string }[];

    if (!permission[0]) {
      throw new Error(`fixture: permission ${key} is not in the catalogue`);
    }

    await sql`
      INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
      VALUES (${tenant}, ${role[0]!.id}, ${permission[0].id})
    `;
  }

  await withTenantOrThrow(getHandlerDatabaseClient(), tenant, (tx) =>
    grantRolePolicy(tx, tenant, {
      tenantUserId: tenantUser[0]!.id,
      roleId: role[0]!.id,
      grantedByTenantUserId: null,
      reason: "push progress fixture"
    })
  );

  return { token, tenantUserId: tenantUser[0]!.id, roleId: role[0]!.id };
}

const SECRET_ENDPOINT = "fcm-token-SECRET-DEVICE-0001";
const SECRET_TITLE = "SECRET-TITLE-do-not-stream";
const SECRET_BODY = "SECRET-BODY-do-not-stream";

/** A device row (an FCM token) and one queued push message to it, with recognisable secrets so a leak is detectable. */
/**
 * Either the pooled admin client or a transaction on it, so a helper can run
 * inside one `begin` and its rows commit together.
 */
type SqlRunner = Bun.SQL | Bun.TransactionSQL;

async function pushMessage(
  tenant: string,
  tenantUserId: string,
  status = "queued",
  db: SqlRunner = admin()
): Promise<string> {
  counter += 1;
  const sub = (await db`
    INSERT INTO awcms_push_subscriptions
      (tenant_id, tenant_user_id, transport, endpoint, endpoint_hash, endpoint_masked)
    VALUES (${tenant}, ${tenantUserId}, 'fcm', ${`${SECRET_ENDPOINT}-${counter}`},
            ${`k1:hash-${counter}-${tenant}`}, 'fcm-t****')
    RETURNING id
  `) as { id: string }[];
  const rows = (await db`
    INSERT INTO awcms_push_messages
      (tenant_id, category, subscription_id, recipient_tenant_user_id, status,
       title, body, target_path, provider_name, provider_message_id, last_error)
    VALUES (${tenant}, 'it.progress', ${sub[0]!.id}, ${tenantUserId}, ${status},
            ${SECRET_TITLE}, ${SECRET_BODY}, '/secret/path', 'fcm',
            'SECRET-PROVIDER-ID', 'SECRET-ERROR-TEXT')
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function touch(messageId: string, status: string) {
  // A fresh transaction per call, so `updated_at = now()` advances.
  await admin()`
    UPDATE awcms_push_messages
    SET status = ${status}, updated_at = now()
    WHERE id = ${messageId}
  `;
}

function headersFor(token: string, extra: Record<string, string> = {}) {
  return {
    "x-awcms-tenant-id": tenantId,
    authorization: `Bearer ${token}`,
    ...extra
  };
}

function snapshot(token: string) {
  return invoke<Envelope<Snapshot>>(getSnapshot, {
    path: "/api/v1/push/progress",
    headers: headersFor(token),
    locals: { correlationId: "corr-it1597-push" }
  });
}

/** A test route: the production topic and factory, with test-sized numbers. */
function testRoute(options: {
  connections?: ReturnType<typeof createSseConnectionRegistry>;
  maxChangesPerFrame?: number;
  env?: NodeJS.ProcessEnv;
}): APIRoute {
  return defineProgressSseRoute({
    topic: pushDeliveryProgressTopic,
    workClass: "interactive",
    tickIntervalMs: 40,
    heartbeatMs: 10_000,
    maxConnectionMs: 60_000,
    maxChangesPerFrame: options.maxChangesPerFrame ?? 50,
    maxFrameBytes: 16_384,
    retryMs: 1_000,
    connections: options.connections ?? createSseConnectionRegistry(),
    env: options.env ?? { ...process.env, APP_URL: "https://app.example" }
  });
}

type OpenStream = {
  response: Response;
  events: SseEvent[];
  /** Waits until an event matches, or fails after `timeoutMs`. */
  waitFor: (
    predicate: (event: SseEvent) => boolean,
    timeoutMs?: number
  ) => Promise<SseEvent>;
  /** Resolves when the server ends the stream. */
  ended: Promise<void>;
  close: () => void;
};

async function open(
  route: APIRoute,
  token: string,
  extraHeaders: Record<string, string> = {}
): Promise<OpenStream> {
  const controller = new AbortController();
  const url = new URL("https://app.example/api/v1/push/progress/stream");
  const request = new Request(url, {
    headers: headersFor(token, extraHeaders),
    signal: controller.signal
  });
  const response = await route({
    request,
    url,
    params: {},
    locals: {},
    cookies: createCookieJar(),
    clientAddress: "127.0.0.1"
  } as unknown as APIContext);
  const events: SseEvent[] = [];
  const listeners = new Set<() => void>();
  let buffer = "";
  let finished = false;

  const ended = (async () => {
    if (!response.body || response.status !== 200) return;

    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    try {
      for (;;) {
        const { value, done } = await reader.read();

        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        let split = buffer.indexOf("\n\n");

        while (split >= 0) {
          const block = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          split = buffer.indexOf("\n\n");

          let event = "message";
          let id: string | undefined;
          let data = "";

          for (const line of block.split("\n")) {
            if (line.startsWith("event: ")) event = line.slice(7);
            else if (line.startsWith("id: ")) id = line.slice(4);
            else if (line.startsWith("data: ")) data += line.slice(6);
          }

          if (data !== "") {
            events.push({ event, id, data: JSON.parse(data) });
            for (const notify of listeners) notify();
          }
        }
      }
    } catch {
      // Aborted by the test.
    } finally {
      finished = true;
      for (const notify of listeners) notify();
    }
  })();

  const waitFor = (
    predicate: (event: SseEvent) => boolean,
    timeoutMs = 4_000
  ): Promise<SseEvent> =>
    new Promise((resolve, reject) => {
      const check = () => {
        const found = events.find(predicate);

        if (found) {
          cleanup();
          resolve(found);
        } else if (finished) {
          cleanup();
          reject(
            new Error(
              `stream ended without a match: ${JSON.stringify(events.map((e) => e.event))}`
            )
          );
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(
          new Error(
            `timed out; saw ${JSON.stringify(events.map((e) => e.event))}`
          )
        );
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        listeners.delete(check);
      };

      listeners.add(check);
      check();
    });

  return {
    response,
    events,
    waitFor,
    ended,
    close: () => controller.abort()
  };
}

const progressWith =
  (predicate: (data: Record<string, unknown>) => boolean) =>
  (event: SseEvent) =>
    event.event === "progress" &&
    predicate(event.data as Record<string, unknown>);

setDefaultTimeout(30_000);

const suite = integrationEnabled ? describe : describe.skip;
let handlerReady = false;

suite("realtime progress stream: push.delivery.progress (#1597)", () => {
  beforeAll(async () => {
    handlerReady = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    expect(handlerReady, "the handler database must be available").toBe(true);
    await resetHandlerDatabase();
    await bootstrap();
  });

  test("a server that starts to drain ends both kinds of open stream, and one opened afterwards", async () => {
    const viewer = await seedUser(tenantId, "drain", [
      ...PROGRESS,
      "push_delivery.diagnostics.read"
    ]);
    const progress = await open(productionStream, viewer.token);
    const queue = await open(queueStream, viewer.token);

    try {
      expect(progress.response.status).toBe(200);
      expect(queue.response.status).toBe(200);
      await queue.waitFor((event) => event.event === "push-queue-summary");

      const started = Date.now();
      announceDrain();
      await Promise.all([progress.ended, queue.ended]);

      // Both tick every 5 s, so this is the drain and not the next tick.
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(progress.events.at(-1)?.event).toBe("stream-expired");

      const late = await open(productionStream, viewer.token);
      await late.ended;
      expect(late.events.at(-1)?.event).toBe("stream-expired");
    } finally {
      progress.close();
      queue.close();
      resetDrainStateForTests();
    }
  });

  test("snapshot: counts per status, ids only; permission required; another tenant's queue is invisible; a path id is not a thing", async () => {
    const m1 = await pushMessage(tenantId, ownerTenantUserId);
    await pushMessage(tenantId, ownerTenantUserId, "sent");
    await pushMessage(tenantId, ownerTenantUserId, "failed");

    const other = (await admin()`
      INSERT INTO awcms_tenants (tenant_code, tenant_name)
      VALUES ('pg-two', 'Push Two') RETURNING id
    `) as { id: string }[];
    const otherUser = await seedUser(other[0]!.id, "other-owner", []);

    await pushMessage(other[0]!.id, otherUser.tenantUserId);

    const viewer = await seedUser(tenantId, "viewer", PROGRESS);
    const snap = await snapshot(viewer.token);

    expect(snap.status).toBe(200);
    expect(snap.body.data!.counts).toEqual({
      queued: 1,
      retry_wait: 0,
      sending: 0,
      sent: 1,
      failed: 1,
      cancelled: 0
    });
    expect(snap.body.data!.countWindowDays).toBe(7);
    expect(snap.body.data!.recent).toHaveLength(3);
    expect(snap.body.data!.recent.map((r) => r.id)).toContain(m1);
    expect(parsePushCursor(snap.body.data!.cursor)).not.toBeNull();

    const serialized = JSON.stringify(snap.body);

    for (const secret of [
      "SECRET",
      "fcm-t",
      "k1:hash",
      "/secret/path",
      "subscription",
      "recipient",
      "title",
      "endpoint"
    ]) {
      expect(serialized).not.toContain(secret);
    }

    const noPerm = await seedUser(tenantId, "noperm", []);
    const diagnosticsOnly = await seedUser(tenantId, "diag", [
      "push_delivery.diagnostics.read"
    ]);

    expect((await snapshot(noPerm.token)).status).toBe(403);
    expect((await snapshot(diagnosticsOnly.token)).status).toBe(403);
    expect((await snapshot("bogus-token")).status).toBe(401);

    // The viewer of tenant two sees only tenant two.
    const otherViewer = await seedUser(other[0]!.id, "other-viewer", PROGRESS);
    const otherSnap = await invoke<Envelope<Snapshot>>(getSnapshot, {
      path: "/api/v1/push/progress",
      headers: {
        "x-awcms-tenant-id": other[0]!.id,
        authorization: `Bearer ${otherViewer.token}`
      }
    });

    expect(otherSnap.body.data!.counts.queued).toBe(1);
    expect(otherSnap.body.data!.recent).toHaveLength(1);
  });

  test("another tenant's messages never appear in A's frames, change list or cursor, even when the database does not filter them (L-1)", async () => {
    const other = (await admin()`
      INSERT INTO awcms_tenants (tenant_code, tenant_name)
      VALUES ('pg-two', 'Push Two') RETURNING id
    `) as { id: string }[];
    const otherUser = await seedUser(other[0]!.id, "other-owner", []);
    // B has a message BEFORE A has any: A's head must still be "nothing seen".
    const bBefore = await pushMessage(other[0]!.id, otherUser.tenantUserId);
    const viewer = await seedUser(tenantId, "viewer", PROGRESS);
    const stream = await open(testRoute({}), viewer.token);
    const opening = await stream.waitFor((e) => e.event === "progress");

    expect(opening.id).toBe("psh1.0.00000000-0000-0000-0000-000000000000");

    const bDuring = await pushMessage(other[0]!.id, otherUser.tenantUserId);
    const own = await pushMessage(tenantId, ownerTenantUserId);
    const frame = await stream.waitFor(
      progressWith((d) => (d.changes as unknown[]).length >= 1)
    );

    expect(
      (frame.data as { changes: { id: string }[] }).changes.map((c) => c.id)
    ).toEqual([own]);
    await touch(bDuring, "sent");
    await Bun.sleep(300);

    const serialized = JSON.stringify(stream.events);

    for (const foreign of [bBefore, bDuring]) {
      expect(serialized).not.toContain(foreign);
    }
    expect(
      (stream.events.at(-1)?.data as { counts: Record<string, number> }).counts
        .sent
    ).toBe(0);
    stream.close();
    await stream.ended;
  });

  test("opening: wrong Origin, missing auth and no permission open no stream; the production route honours them too", async () => {
    const viewer = await seedUser(tenantId, "viewer", PROGRESS);
    const noPerm = await seedUser(tenantId, "noperm", []);
    const route = testRoute({});
    const evil = { origin: "https://evil.example" };

    expect((await open(route, viewer.token, evil)).response.status).toBe(403);
    expect((await open(route, "bogus-token")).response.status).toBe(401);
    expect((await open(route, noPerm.token)).response.status).toBe(403);
    expect(
      (await open(productionStream, viewer.token, evil)).response.status
    ).toBe(403);
  });

  test("live: a STATUS change committed to the row arrives as a frame with a database cursor; only ids, statuses and times are streamed", async () => {
    const first = await pushMessage(tenantId, ownerTenantUserId);
    const viewer = await seedUser(tenantId, "viewer", PROGRESS);
    const stream = await open(testRoute({}), viewer.token);

    expect(stream.response.status).toBe(200);

    const opening = await stream.waitFor((e) => e.event === "progress");
    const openingData = opening.data as {
      counts: Record<string, number>;
      cursor: string;
      v: number;
      topic: string;
    };

    expect(openingData.v).toBe(1);
    expect(openingData.topic).toBe("push.delivery.progress");
    expect(openingData.counts.queued).toBe(1);
    expect(opening.id).toBe(openingData.cursor);
    expect(parsePushCursor(opening.id!)?.messageId).toBe(first);

    await touch(first, "sent");

    const changed = await stream.waitFor(
      progressWith((d) => (d.counts as Record<string, number>).sent === 1)
    );

    expect((changed.data as { changes: unknown[] }).changes).toEqual([
      expect.objectContaining({ id: first, status: "sent" })
    ]);

    const serialized = JSON.stringify(stream.events);

    for (const secret of [
      "SECRET",
      "fcm-t",
      "k1:hash",
      "/secret/path",
      "subscriptionId",
      "recipient",
      "endpoint",
      "title",
      "body"
    ]) {
      expect(serialized).not.toContain(secret);
    }

    stream.close();
    await stream.ended;
  });

  test("role revoked during the stream ends it with authorization-revoked, audited", async () => {
    await pushMessage(tenantId, ownerTenantUserId);

    const viewer = await seedUser(tenantId, "viewer", PROGRESS);
    const stream = await open(testRoute({}), viewer.token);

    await stream.waitFor((e) => e.event === "progress");
    await admin()`DELETE FROM awcms_role_permissions WHERE role_id = ${viewer.roleId}`;

    const revoked = await stream.waitFor(
      (e) => e.event === "authorization-revoked"
    );

    expect((revoked.data as { status: number }).status).toBe(403);
    await stream.ended;

    const audit = (await admin()`
      SELECT actor_tenant_user_id, attributes
      FROM awcms_audit_events
      WHERE tenant_id = ${tenantId} AND action = 'realtime_stream.revoked'
    `) as { actor_tenant_user_id: string; attributes: { topic: string } }[];

    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_tenant_user_id).toBe(viewer.tenantUserId);
    expect(audit[0]!.attributes.topic).toBe("push.delivery.progress");
  });

  test("an expired session ends the stream as a revocation (401)", async () => {
    const viewer = await seedUser(tenantId, "viewer", PROGRESS);
    const stream = await open(testRoute({}), viewer.token);

    await stream.waitFor((e) => e.event === "progress");
    await admin()`
      UPDATE awcms_sessions SET expires_at = now() - interval '1 second'
      WHERE token_hash = ${hashSessionToken(viewer.token)}
    `;

    const revoked = await stream.waitFor(
      (e) => e.event === "authorization-revoked"
    );

    expect((revoked.data as { status: number }).status).toBe(401);
  });

  test("reconnect with Last-Event-ID resumes after the cursor; a malformed, foreign-tenant or unknown cursor is snapshot-required", async () => {
    const m1 = await pushMessage(tenantId, ownerTenantUserId);
    const viewer = await seedUser(tenantId, "viewer", PROGRESS);
    const first = await open(testRoute({}), viewer.token);
    const opening = await first.waitFor((e) => e.event === "progress");

    first.close();
    await first.ended;

    await touch(m1, "sent");

    const m2 = await pushMessage(tenantId, ownerTenantUserId);
    const resumed = await open(testRoute({}), viewer.token, {
      "last-event-id": opening.id!
    });
    const frame = await resumed.waitFor(
      progressWith((d) => (d.changes as unknown[]).length >= 1)
    );
    const ids = (frame.data as { changes: { id: string }[] }).changes.map(
      (c) => c.id
    );

    expect(ids).toContain(m1);
    expect(ids).toContain(m2);
    resumed.close();
    await resumed.ended;

    // A cursor naming a real row of ANOTHER tenant is not honourable here.
    const other = (await admin()`
      INSERT INTO awcms_tenants (tenant_code, tenant_name)
      VALUES ('pg-two', 'Push Two') RETURNING id
    `) as { id: string }[];
    const otherUser = await seedUser(other[0]!.id, "other-owner", []);
    const foreign = await pushMessage(other[0]!.id, otherUser.tenantUserId);
    const foreignMicros = (await admin()`
      SELECT ((extract(epoch FROM updated_at) * 1000000)::bigint)::text AS micros
      FROM awcms_push_messages WHERE id = ${foreign}
    `) as { micros: string }[];

    for (const bad of [
      "garbage",
      "psh1.1.00000000-0000-0000-0000-000000000099",
      `psh1.${"9".repeat(17)}.${m1}`,
      `psh1.${foreignMicros[0]!.micros}.${foreign}`
    ]) {
      const stream = await open(testRoute({}), viewer.token, {
        "last-event-id": bad
      });
      const required = await stream.waitFor(
        (e) => e.event === "snapshot-required"
      );

      expect((required.data as { reason: string }).reason).toBe(
        "cursor_unknown"
      );
      stream.close();
      await stream.ended;
    }
  });

  test("a change set too large for one frame becomes snapshot-required, not a bigger frame", async () => {
    const viewer = await seedUser(tenantId, "viewer", PROGRESS);
    const stream = await open(
      testRoute({ maxChangesPerFrame: 2 }),
      viewer.token
    );

    await stream.waitFor((e) => e.event === "progress");
    // ONE transaction: the wake hint fires per row but is only delivered at
    // COMMIT, so a tick can never see a partial set and split it across frames.
    await admin().begin(async (tx) => {
      for (let i = 0; i < 4; i += 1) {
        await pushMessage(tenantId, ownerTenantUserId, "queued", tx);
      }
    });

    const required = await stream.waitFor(
      (e) => e.event === "snapshot-required"
    );

    expect((required.data as { reason: string }).reason).toBe(
      "too_many_changes"
    );
    stream.close();
    await stream.ended;
  });

  test("caps: over the per-actor cap is 429 with Retry-After; a departed client returns its slot", async () => {
    const viewer = await seedUser(tenantId, "viewer", PROGRESS);
    const connections = createSseConnectionRegistry();
    const route = testRoute({
      connections,
      env: {
        ...process.env,
        APP_URL: "https://app.example",
        REALTIME_SSE_MAX_CONNECTIONS_PER_ACTOR: "1"
      }
    });
    const first = await open(route, viewer.token);

    expect(first.response.status).toBe(200);
    expect(connections.openCount()).toBe(1);

    const second = await open(route, viewer.token);

    expect(second.response.status).toBe(429);
    expect(second.response.headers.get("retry-after")).toBe("30");

    // Another actor of the same tenant is not charged to this one's cap.
    const other = await seedUser(tenantId, "other", PROGRESS);
    const otherStream = await open(route, other.token);

    expect(otherStream.response.status).toBe(200);
    otherStream.close();
    await otherStream.ended;

    first.close();
    await first.ended;
    for (let i = 0; i < 50 && connections.openCount() > 0; i += 1) {
      await Bun.sleep(10);
    }

    const third = await open(route, viewer.token);

    expect(third.response.status).toBe(200);
    third.close();
    await third.ended;
  });
});
