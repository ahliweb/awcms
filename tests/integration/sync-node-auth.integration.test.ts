/**
 * The one check of the five node routes (ADR-0200 slice 2): the shared secret
 * works as before for a node on `shared`; a node's own key signs v2 or v3; the
 * first verified use moves the node up and it never goes down; a replay, a
 * revoked or ended key, another node and another tenant are refused.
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
import { randomBytes } from "node:crypto";
import type { APIRoute } from "astro";

import {
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  integrationEnabled,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import {
  encryptField,
  type KeyRing
} from "../../src/lib/security/field-encryption";
import {
  FAILED_CREDENTIAL_LIMIT,
  presentCredential,
  presentSignedRequest,
  resetPresentedCredentialsForTests,
  runWithCredentialSource
} from "../../src/lib/auth/presented-credential";
import { generateSessionToken } from "../../src/lib/auth/session-token";
import { getDatabaseClient } from "../../src/lib/database/client";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { checkRateLimit } from "../../src/lib/security/rate-limit";
import {
  computeSyncSignature,
  computeSyncSignatureV2,
  computeSyncSignatureV3
} from "../../src/modules/sync-storage/domain/sync-hmac";
import {
  resolveSyncNodeKeyRing,
  syncNodeKeyFieldContext
} from "../../src/modules/sync-storage/domain/sync-node-key-ring";
import { MAX_WAITING_SYNC_NODES } from "../../src/modules/sync-storage/application/sync-auth";
import { GET as objectStatus } from "../../src/pages/api/v1/sync/objects/status";
import { POST as syncPull } from "../../src/pages/api/v1/sync/pull";
import { POST as syncPush } from "../../src/pages/api/v1/sync/push";
import { GET as syncStatus } from "../../src/pages/api/v1/sync/status";

setDefaultTimeout(60_000);

const TENANT_A = "a2568a00-0000-4000-8000-00000000000a";
const TENANT_B = "a2568a00-0000-4000-8000-00000000000b";
// Built at runtime: secret scanners read every committed literal.
const SHARED = randomBytes(24).toString("hex");
const ENV = {
  AWCMS_SYNC_ENABLED: "true",
  AWCMS_SYNC_HMAC_SECRET: SHARED,
  AWCMS_SYNC_NODE_ENCRYPTION_KEYS: `n1:${randomBytes(32).toString("base64")}`
};

type NodeKey = { id: string; wireId: string; text: string };

type Send = {
  tenantId?: string;
  node?: string;
  route?: keyof typeof ROUTES;
  body?: string;
  nonce?: string;
  query?: string;
  /** What the signature covers, when it differs from what is sent. */
  signedPath?: string;
  signedBody?: string;
};

const ROUTES = {
  pull: ["POST", "/api/v1/sync/pull", syncPull],
  push: ["POST", "/api/v1/sync/push", syncPush],
  status: ["GET", "/api/v1/sync/status", syncStatus],
  objects: ["GET", "/api/v1/sync/objects/status", objectStatus]
} as const;

const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

async function call(
  options: Send,
  headers: (facts: {
    tenantId: string;
    node: string;
    method: string;
    path: string;
    body: string;
    timestamp: string;
  }) => Record<string, string>
): Promise<{ status: number; code: string | undefined }> {
  const tenantId = options.tenantId ?? TENANT_A;
  const node = options.node ?? "node-a";
  const [method, path, handler] = ROUTES[options.route ?? "pull"];
  const body = method === "GET" ? "" : (options.body ?? "{}");
  const request = new Request(
    `http://integration.test${path}${options.query ?? ""}`,
    {
      method,
      headers: {
        "x-awcms-tenant-id": tenantId,
        "x-awcms-node-id": node,
        ...headers({
          tenantId,
          node,
          method,
          path: options.signedPath ?? path,
          body: options.signedBody ?? body,
          timestamp: now()
        })
      },
      body: method === "GET" ? undefined : body
    }
  );
  const response = await (handler as APIRoute)({
    request
  } as unknown as Parameters<APIRoute>[0]);
  const answer = (await response.json()) as { error?: { code: string } };

  return { status: response.status, code: answer.error?.code };
}

const v2 = (secret: string, options: Send = {}) =>
  call(options, ({ tenantId, node, body, timestamp }) => ({
    "x-awcms-timestamp": timestamp,
    "x-awcms-signature-version": "2",
    "x-awcms-signature": computeSyncSignatureV2(
      secret,
      tenantId,
      node,
      timestamp,
      body
    )
  }));

const v3 = (key: NodeKey, options: Send = {}) =>
  call(options, ({ tenantId, node, method, path, body, timestamp }) => {
    const nonce = options.nonce ?? crypto.randomUUID();

    return {
      "x-awcms-timestamp": timestamp,
      "x-awcms-signature-version": "3",
      "x-awcms-key-id": key.wireId,
      "x-awcms-nonce": nonce,
      "x-awcms-signature": computeSyncSignatureV3(key.text, {
        method,
        path,
        tenantId,
        nodeCode: node,
        keyId: key.wireId,
        timestamp,
        nonce,
        body
      })
    };
  });

/** `v2` as a handler answer, for a caller that takes a `Response`. */
async function v2Response(): Promise<Response> {
  const answer = await v2(SHARED);

  return new Response(null, { status: answer.status });
}

const OK = { status: 200, code: undefined };
const REFUSED = { status: 401, code: "AUTH_REQUIRED" };
const MOVED = { status: 401, code: "SYNC_NODE_KEY_REQUIRED" };

const suite = integrationEnabled ? describe : describe.skip;

suite("ADR-0200 slice 2: one check for the node routes", () => {
  const before = Object.keys(ENV).map((name) => [name, process.env[name]]);
  const actors: Record<string, string> = {};
  const nodes: Record<string, string> = {};

  const admin = () => getHandlerAdminSql();

  async function seedNode(
    tenantId: string,
    code: string,
    status = "active"
  ): Promise<string> {
    const rows = (await admin()`
      INSERT INTO awcms_sync_nodes (tenant_id, node_code, node_name, status)
      VALUES (${tenantId}, ${code}, ${code}, ${status}) RETURNING id
    `) as { id: string }[];

    return rows[0]!.id;
  }

  /** As the slice that issues keys will store one. */
  async function issueKey(
    tenantId: string,
    nodeId: string,
    slot = 1,
    createdMinutesAgo = 0,
    overlapDays = 7
  ): Promise<NodeKey> {
    const id = crypto.randomUUID();
    const wireId = id.replaceAll("-", "");
    const text = `awcmsn_${wireId}_${randomBytes(32).toString("base64url")}`;
    const ring = resolveSyncNodeKeyRing() as KeyRing;
    const ciphertext = encryptField(
      text,
      syncNodeKeyFieldContext(tenantId, nodeId, id),
      ring
    );

    await admin()`
      INSERT INTO awcms_sync_node_keys
        (id, tenant_id, node_id, slot, ciphertext, ring_key_id, created_by,
         overlap_days, created_at)
      VALUES (${id}, ${tenantId}, ${nodeId}, ${slot}, ${ciphertext}, 'n1',
              ${actors[tenantId]!}, ${overlapDays},
              now() - make_interval(mins => ${createdMinutesAgo}))
    `;

    return { id, wireId, text };
  }

  const revoke = (keyId: string) => admin()`
    UPDATE awcms_sync_node_keys
    SET revoked_at = now(), revoke_reason = 'test',
        ciphertext = NULL, ring_key_id = NULL
    WHERE id = ${keyId}
  `;

  async function nodeRow(id: string) {
    const rows = (await admin()`
      SELECT auth_scheme, last_contact_at, old_scheme_refused_at
      FROM awcms_sync_nodes WHERE id = ${id}
    `) as {
      auth_scheme: string;
      last_contact_at: Date | null;
      old_scheme_refused_at: Date | null;
    }[];

    return rows[0]!;
  }

  async function count(table: string, where = "true"): Promise<number> {
    const rows = (await admin().unsafe(
      `SELECT count(*)::int AS n FROM ${table} WHERE ${where}`
    )) as { n: number }[];

    return rows[0]!.n;
  }

  beforeAll(async () => {
    await ensureHandlerDatabaseReady();
    Object.assign(process.env, ENV);
  });

  afterAll(async () => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name!];
      else process.env[name!] = value;
    }
    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    await resetHandlerDatabase();

    for (const [tenantId, code] of [
      [TENANT_A, "it2568a"],
      [TENANT_B, "it2568b"]
    ] as const) {
      await admin()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenantId}, ${code}, ${code})
      `;
      const rows = (await admin()`
        WITH profile AS (
          INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
          VALUES (${tenantId}, 'person', 'Actor') RETURNING id
        ), identity AS (
          INSERT INTO awcms_identities
            (tenant_id, profile_id, login_identifier, password_hash)
          SELECT ${tenantId}, id, ${`${code}@example.com`}, 'x' FROM profile
          RETURNING id
        )
        INSERT INTO awcms_tenant_users (tenant_id, identity_id)
        SELECT ${tenantId}, id FROM identity RETURNING id
      `) as { id: string }[];

      actors[tenantId] = rows[0]!.id;
    }

    nodes.a = await seedNode(TENANT_A, "node-a");
    nodes.other = await seedNode(TENANT_A, "node-b");
    nodes.foreign = await seedNode(TENANT_B, "node-a");
  });

  test("a node on the shared secret notices nothing", async () => {
    for (const route of ["pull", "status", "objects"] as const) {
      expect(await v2(SHARED, { route })).toEqual(OK);
    }

    const row = await nodeRow(nodes.a!);

    expect(row.auth_scheme).toBe("shared");
    expect(row.last_contact_at).not.toBeNull();
    expect(await count("awcms_sync_node_nonces")).toBe(0);
  });

  test("the first v2 use of the own key moves the node and ends the shared secret for it", async () => {
    const key = await issueKey(TENANT_A, nodes.a!);

    expect(await v2(key.text)).toEqual(OK);
    expect((await nodeRow(nodes.a!)).auth_scheme).toBe("node-v2");
    expect(
      await count("awcms_sync_node_keys", "first_used_at IS NOT NULL")
    ).toBe(1);

    expect(await v2(SHARED)).toEqual(MOVED);
    expect((await nodeRow(nodes.a!)).old_scheme_refused_at).not.toBeNull();
    // Another node is not touched.
    expect(await v2(SHARED, { node: "node-b" })).toEqual(OK);
    expect(
      await count(
        "awcms_audit_events",
        "action = 'node_auth_scheme_raised' AND actor_tenant_user_id IS NULL"
      )
    ).toBe(1);
  });

  test("v3 moves the node to node-v3, and v2 with the same key is then refused", async () => {
    const key = await issueKey(TENANT_A, nodes.a!);

    for (const route of ["pull", "status", "objects"] as const) {
      expect(await v3(key, { route })).toEqual(OK);
    }

    expect((await nodeRow(nodes.a!)).auth_scheme).toBe("node-v3");
    expect(await v2(key.text)).toEqual(MOVED);
    expect(await v2(SHARED)).toEqual(MOVED);
    expect((await nodeRow(nodes.a!)).auth_scheme).toBe("node-v3");
  });

  test("a node goes from node-v2 up to node-v3", async () => {
    const key = await issueKey(TENANT_A, nodes.a!);

    expect(await v2(key.text)).toEqual(OK);
    expect(await v3(key)).toEqual(OK);
    expect((await nodeRow(nodes.a!)).auth_scheme).toBe("node-v3");
  });

  test("a v1 signature with the shared secret is refused for a moved node", async () => {
    const key = await issueKey(TENANT_A, nodes.a!);

    expect(await v3(key)).toEqual(OK);
    process.env.SYNC_HMAC_ALLOW_LEGACY = "true";

    try {
      expect(
        await call({}, ({ body, timestamp }) => ({
          "x-awcms-timestamp": timestamp,
          "x-awcms-signature": computeSyncSignature(SHARED, timestamp, body)
        }))
      ).toEqual(MOVED);
    } finally {
      delete process.env.SYNC_HMAC_ALLOW_LEGACY;
    }
  });

  test("a replayed nonce is refused, and a new one with the same batch is a duplicate", async () => {
    const key = await issueKey(TENANT_A, nodes.a!);
    const body = JSON.stringify({
      batchId: "batch-1",
      events: [{ eventType: "t.e", aggregateType: "t", payload: {} }]
    });
    const options = { route: "push" as const, body, nonce: "nonce-0000000001" };

    expect(await v3(key, options)).toEqual(OK);
    expect(await v3(key, options)).toEqual(REFUSED);
    expect(await v3(key, { ...options, route: "status" })).toEqual(REFUSED);
    expect(await v3(key, { route: "push", body })).toEqual(OK);
    expect(await count("awcms_sync_inbox")).toBe(1);
  });

  test("method, path, body and query are bound by v3", async () => {
    const key = await issueKey(TENANT_A, nodes.a!);

    expect(await v3(key, { signedPath: "/api/v1/sync/push" })).toEqual(REFUSED);
    expect(await v3(key, { signedBody: '{"limit":1}' })).toEqual(REFUSED);
    expect(await v3(key, { query: "?limit=1" })).toEqual(REFUSED);
    expect(await count("awcms_sync_node_nonces")).toBe(0);
    expect((await nodeRow(nodes.a!)).auth_scheme).toBe("shared");
  });

  test("a revoked key gets 401 and the node does not fall back to the shared secret", async () => {
    const key = await issueKey(TENANT_A, nodes.a!);

    expect(await v3(key)).toEqual(OK);
    await revoke(key.id);
    expect(await v3(key)).toEqual(REFUSED);
    expect(await v2(key.text)).toEqual(REFUSED);
    expect(await v2(SHARED)).toEqual(MOVED);
  });

  test("the key of one node does not sign for another node", async () => {
    const key = await issueKey(TENANT_A, nodes.a!);

    expect(await v3(key, { node: "node-b" })).toEqual(REFUSED);
    expect(await v2(key.text, { node: "node-b" })).toEqual(REFUSED);
    expect(await v3(key, { node: "node-unknown" })).toEqual(REFUSED);
    expect((await nodeRow(nodes.other!)).auth_scheme).toBe("shared");
    expect(await count("awcms_sync_nodes")).toBe(3);
  });

  test("the key of one tenant does not sign for the same node code of another", async () => {
    const key = await issueKey(TENANT_A, nodes.a!);

    expect(await v3(key, { tenantId: TENANT_B })).toEqual(REFUSED);
    expect(await v2(key.text, { tenantId: TENANT_B })).toEqual(REFUSED);
    expect((await nodeRow(nodes.foreign!)).auth_scheme).toBe("shared");
    expect(await v2(SHARED, { tenantId: TENANT_B })).toEqual(OK);
  });

  test("the old key works until the new one is used, then for its overlap", async () => {
    const older = await issueKey(TENANT_A, nodes.a!, 1, 60);
    const newer = await issueKey(TENANT_A, nodes.a!, 2, 0, 0);

    expect(await v3(older)).toEqual(OK);
    expect(await count("awcms_sync_node_keys", "retire_at IS NOT NULL")).toBe(
      0
    );
    expect(await v3(newer)).toEqual(OK);
    // Overlap 0 of the new key: the old one has ended.
    expect(await v3(older)).toEqual(REFUSED);
    expect(await v3(newer)).toEqual(OK);
  });

  test("an inactive node with a right signature gets 403 and does not move", async () => {
    const id = await seedNode(TENANT_A, "node-off", "inactive");
    const key = await issueKey(TENANT_A, id);

    expect(await v3(key, { node: "node-off" })).toEqual({
      status: 403,
      code: "ACCESS_DENIED"
    });
    expect((await nodeRow(id)).auth_scheme).toBe("shared");
  });

  test("without the ring no node key is accepted and the shared secret works", async () => {
    const key = await issueKey(TENANT_A, nodes.a!);
    const ring = process.env.AWCMS_SYNC_NODE_ENCRYPTION_KEYS;
    delete process.env.AWCMS_SYNC_NODE_ENCRYPTION_KEYS;

    try {
      expect(await v3(key)).toEqual(REFUSED);
      expect(await v2(key.text)).toEqual(REFUSED);
      expect(await v2(SHARED)).toEqual(OK);
    } finally {
      process.env.AWCMS_SYNC_NODE_ENCRYPTION_KEYS = ring;
    }
  });

  test("without a shared secret a node key still works", async () => {
    const key = await issueKey(TENANT_A, nodes.a!);
    delete process.env.AWCMS_SYNC_HMAC_SECRET;

    try {
      expect(await v3(key)).toEqual(OK);
      expect(await v2(SHARED, { node: "node-b" })).toEqual(REFUSED);
    } finally {
      process.env.AWCMS_SYNC_HMAC_SECRET = SHARED;
    }
  });

  test("no more than the limit of nodes wait for an administrator", async () => {
    await admin()`
      INSERT INTO awcms_sync_nodes (tenant_id, node_code, node_name, status)
      SELECT ${TENANT_A}, 'waiting-' || n, 'waiting', 'inactive'
      FROM generate_series(1, ${MAX_WAITING_SYNC_NODES}) AS n
    `;
    const total = await count("awcms_sync_nodes");

    expect(await v2(SHARED, { node: "one-more" })).toEqual({
      status: 403,
      code: "ACCESS_DENIED"
    });
    expect(await count("awcms_sync_nodes")).toBe(total);
    // Another tenant has its own count.
    expect((await v2(SHARED, { tenantId: TENANT_B, node: "new" })).status).toBe(
      403
    );
    expect(await count("awcms_sync_nodes")).toBe(total + 1);
  });

  test("an administrator who saves a waiting node frees its place", async () => {
    await admin()`
      INSERT INTO awcms_sync_nodes (tenant_id, node_code, node_name, status)
      SELECT ${TENANT_A}, 'forged-' || n, 'forged', 'inactive'
      FROM generate_series(1, ${MAX_WAITING_SYNC_NODES}) AS n
    `;
    const total = await count("awcms_sync_nodes");

    await v2(SHARED, { node: "real-node" });
    expect(await count("awcms_sync_nodes")).toBe(total);

    // What PATCH /api/v1/sync/nodes/{id} writes.
    await admin()`
      UPDATE awcms_sync_nodes SET status = 'inactive', updated_at = now()
      WHERE tenant_id = ${TENANT_A} AND node_code = 'forged-1'
    `;
    await v2(SHARED, { node: "real-node" });

    expect(await count("awcms_sync_nodes")).toBe(total + 1);
    expect(await count("awcms_sync_nodes", "node_code = 'real-node'")).toBe(1);
  });

  test("a valid shared signature does not wait in the lane of a failing source", async () => {
    const source = { key: () => "test:sync-lane", count: checkRateLimit };

    resetPresentedCredentialsForTests();

    try {
      for (let i = 0; i <= FAILED_CREDENTIAL_LIMIT; i += 1) {
        await runWithCredentialSource(source, async () => {
          presentSignedRequest(`wrong-${i}`);

          return new Response(null, { status: 401 });
        });
      }

      // An unknown credential of the same source takes the lane and keeps it.
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const holding = new Promise<void>((resolve) => (entered = resolve));
      const holder = runWithCredentialSource(source, async () => {
        presentCredential(generateSessionToken());
        await withTenantOrThrow(getDatabaseClient(), TENANT_A, async () => {
          entered();
          await gate;
        });

        return new Response(null, { status: 200 });
      });

      await holding;

      try {
        // Without the early acceptance this waits for the lane and gets 429.
        const answer = await runWithCredentialSource(source, v2Response);

        expect(answer.status).toBe(200);
      } finally {
        release();
        await holder;
      }
    } finally {
      resetPresentedCredentialsForTests();
    }
  });

  test("a blank shared secret is no secret, and node keys still work", async () => {
    const key = await issueKey(TENANT_A, nodes.a!);
    process.env.AWCMS_SYNC_HMAC_SECRET = "   ";

    try {
      expect(await v2("   ", { node: "node-b" })).toEqual(REFUSED);
      expect(await v3(key)).toEqual(OK);
    } finally {
      process.env.AWCMS_SYNC_HMAC_SECRET = SHARED;
    }
  });
});
