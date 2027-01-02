/**
 * ADR-0200 slice 3: create a node, issue, list and revoke keys, set a node
 * back, activate and rename, through the REAL route handlers against a real
 * PostgreSQL. Also the activation rule of section 1 (a node registered by a
 * request is activated only once it has its own key) and the scheme check of a
 * node that is created while it makes its first contact.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test
} from "bun:test";
import { randomBytes } from "node:crypto";
import type { APIRoute } from "astro";

import {
  ensureHandlerDatabaseReady,
  getHandlerDatabaseClient,
  integrationEnabled,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import {
  createCrmFixture,
  restoreCrmEnv,
  useCrmEnv,
  type Caller
} from "./crm-leads-fixture";
import { probeSyncNodeKeys } from "../../scripts/security-readiness";
import { hashSessionToken } from "../../src/lib/auth/session-token";
import { linkIdentityToPrincipal } from "../../src/modules/identity-access/application/principal-store";
import {
  computeSyncSignatureV2,
  computeSyncSignatureV3
} from "../../src/modules/sync-storage/domain/sync-hmac";
import { POST as syncPull } from "../../src/pages/api/v1/sync/pull";
import { POST as createNode } from "../../src/pages/api/v1/sync/nodes/index";
import { PATCH as updateNode } from "../../src/pages/api/v1/sync/nodes/[id]";
import {
  GET as listKeys,
  POST as issueKey
} from "../../src/pages/api/v1/sync/nodes/[id]/keys/index";
import { POST as revokeKey } from "../../src/pages/api/v1/sync/nodes/[id]/keys/[keyId]/revoke";
import { POST as sharedScheme } from "../../src/pages/api/v1/sync/nodes/[id]/shared-scheme";

setDefaultTimeout(60_000);

const fx = createCrmFixture("sync-keys-2568");
const { call, admin } = fx;

// Built at runtime: secret scanners read every committed literal.
const SHARED = randomBytes(24).toString("hex");
const ENV: Record<string, string> = {
  AUTH_MFA_ENABLED: "true",
  AWCMS_SYNC_ENABLED: "true",
  AWCMS_SYNC_HMAC_SECRET: SHARED,
  AWCMS_SYNC_NODE_ENCRYPTION_KEYS: `n1:${randomBytes(32).toString("base64")}`
};
const BASE = "/api/v1/sync/nodes";

const READ = "sync_storage.node_management.read";
const UPDATE = "sync_storage.node_management.update";
const CREATE = "sync_storage.node_management.create";
const ISSUE = "sync_storage.node_keys.create";
const REVOKE = "sync_storage.node_keys.revoke";

type World = {
  tenantId: string;
  operator: Caller;
  noFactor: Caller;
  stale: Caller;
  revoker: Caller;
  renamer: Caller;
};

let world: World;
const saved = Object.keys(ENV).map((name) => [name, process.env[name]]);

/** An active TOTP factor; `fresh` also makes the session stepped up now. */
async function enrol(caller: Caller, fresh: boolean): Promise<void> {
  const sql = admin();
  const row = (await sql`
    SELECT tu.identity_id, i.login_identifier
    FROM awcms_tenant_users tu
    JOIN awcms_identities i ON i.id = tu.identity_id
    WHERE tu.id = ${caller.tenantUserId}
  `) as { identity_id: string; login_identifier: string }[];
  const principalId = await linkIdentityToPrincipal(
    sql,
    row[0]!.identity_id,
    row[0]!.login_identifier
  );

  await sql`
    INSERT INTO awcms_principal_mfa_factors
      (principal_id, factor_type, secret_ciphertext, status, last_used_step,
       activated_at)
    VALUES (${principalId}, 'totp', 'ciphertext-not-read', 'active', -1, now())
  `;

  if (fresh) {
    await sql`
      UPDATE awcms_sessions
      SET assurance_level = 'aal2', stepped_up_at = now(),
          stepped_up_method = 'totp'
      WHERE token_hash = ${hashSessionToken(caller.token)}
    `;
  }
}

const create = (
  caller: Caller,
  body: unknown,
  idempotencyKey?: string | null
) =>
  call(createNode, {
    method: "POST",
    path: BASE,
    body,
    token: caller.token,
    ...(idempotencyKey === undefined ? {} : { idempotencyKey })
  });

const issue = (caller: Caller, nodeId: string, body: unknown = {}) =>
  call(issueKey, {
    method: "POST",
    path: `${BASE}/${nodeId}/keys`,
    params: { id: nodeId },
    body,
    token: caller.token,
    idempotencyKey: null
  });

const list = (caller: Caller, nodeId: string) =>
  call(listKeys, {
    path: `${BASE}/${nodeId}/keys`,
    params: { id: nodeId },
    token: caller.token
  });

const revoke = (
  caller: Caller,
  nodeId: string,
  keyId: string,
  idempotencyKey?: string
) =>
  call(revokeKey, {
    method: "POST",
    path: `${BASE}/${nodeId}/keys/${keyId}/revoke`,
    params: { id: nodeId, keyId },
    body: { reason: "lost device" },
    token: caller.token,
    ...(idempotencyKey ? { idempotencyKey } : {})
  });

const patch = (caller: Caller, nodeId: string, body: unknown) =>
  call(updateNode, {
    method: "PATCH",
    path: `${BASE}/${nodeId}`,
    params: { id: nodeId },
    body,
    token: caller.token
  });

const setShared = (caller: Caller, nodeId: string) =>
  call(sharedScheme, {
    method: "POST",
    path: `${BASE}/${nodeId}/shared-scheme`,
    params: { id: nodeId },
    body: { reason: "roll back" },
    token: caller.token
  });

async function sync(
  node: string,
  headers: (timestamp: string) => Record<string, string>
): Promise<{ status: number; code: string | undefined }> {
  const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const response = await (syncPull as APIRoute)({
    request: new Request("http://integration.test/api/v1/sync/pull", {
      method: "POST",
      headers: {
        "x-awcms-tenant-id": world.tenantId,
        "x-awcms-node-id": node,
        "x-awcms-timestamp": timestamp,
        ...headers(timestamp)
      },
      body: "{}"
    })
  } as unknown as Parameters<APIRoute>[0]);
  const answer = (await response.json()) as { error?: { code: string } };

  return { status: response.status, code: answer.error?.code };
}

const withShared = (node: string) =>
  sync(node, (timestamp) => ({
    "x-awcms-signature-version": "2",
    "x-awcms-signature": computeSyncSignatureV2(
      SHARED,
      world.tenantId,
      node,
      timestamp,
      "{}"
    )
  }));

const withKey = (node: string, keyId: string, key: string) =>
  sync(node, (timestamp) => {
    const nonce = crypto.randomUUID();
    const wireId = keyId.replaceAll("-", "");

    return {
      "x-awcms-signature-version": "3",
      "x-awcms-key-id": wireId,
      "x-awcms-nonce": nonce,
      "x-awcms-signature": computeSyncSignatureV3(key, {
        method: "POST",
        path: "/api/v1/sync/pull",
        tenantId: world.tenantId,
        nodeCode: node,
        keyId: wireId,
        timestamp,
        nonce,
        body: "{}"
      })
    };
  });

async function nodeRow(code: string) {
  const rows = (await admin()`
    SELECT id, status, auth_scheme, registration, node_code
    FROM awcms_sync_nodes
    WHERE tenant_id = ${world.tenantId} AND node_code = ${code}
  `) as {
    id: string;
    status: string;
    auth_scheme: string;
    registration: string;
    node_code: string;
  }[];

  return rows[0]!;
}

async function newNode(code: string): Promise<string> {
  const res = await create(world.operator, { nodeCode: code, nodeName: code });

  expect(res.status, JSON.stringify(res.body)).toBe(201);

  return res.body.data.nodeId;
}

const suite = integrationEnabled ? describe : describe.skip;
let handlerReady = false;

suite("ADR-0200 slice 3: sync nodes and their keys", () => {
  beforeAll(async () => {
    handlerReady = await ensureHandlerDatabaseReady();

    if (!handlerReady) return;

    useCrmEnv();
    Object.assign(process.env, ENV);
    await resetHandlerDatabase();

    const base = await fx.buildBase("sync-keys-2568");

    world = {
      tenantId: base.tenantId,
      operator: await base.mk("sync-operator", {
        tenantWideKeys: [READ, UPDATE, CREATE, ISSUE, REVOKE]
      }),
      noFactor: await base.mk("sync-no-factor", {
        tenantWideKeys: [READ, ISSUE]
      }),
      stale: await base.mk("sync-stale", { tenantWideKeys: [READ, ISSUE] }),
      revoker: await base.mk("sync-revoker", { tenantWideKeys: [REVOKE] }),
      renamer: await base.mk("sync-renamer", {
        tenantWideKeys: [READ, UPDATE]
      })
    };

    await enrol(world.operator, true);
    await enrol(world.stale, false);
  });

  afterAll(async () => {
    restoreCrmEnv();
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name!];
      else process.env[name!] = value;
    }
    await teardownHandlerDatabase();
  });

  test("a created node is active on node-v2, refuses the shared secret, and is created once", async () => {
    const key = `create-${crypto.randomUUID()}`;
    const body = { nodeCode: "created-1", nodeName: "Created" };
    const first = await create(world.operator, body, key);
    const replay = await create(world.operator, body, key);

    expect(first.status).toBe(201);
    expect(replay.body).toEqual(first.body);
    expect(await nodeRow("created-1")).toMatchObject({
      status: "active",
      auth_scheme: "node-v2",
      registration: "admin"
    });
    expect((await create(world.operator, body)).body.error?.code).toBe(
      "SYNC_NODE_CODE_TAKEN"
    );
    expect(await withShared("created-1")).toEqual({
      status: 401,
      code: "SYNC_NODE_KEY_REQUIRED"
    });
    expect((await create(world.operator, body, null)).body.error?.code).toBe(
      "IDEMPOTENCY_REQUIRED"
    );
    expect((await create(world.renamer, body)).status).toBe(403);

    for (const invalid of [
      { nodeCode: "caf\u00e9", nodeName: "x" },
      { nodeCode: " padded", nodeName: "x" },
      { nodeCode: "ok", nodeName: "" },
      { nodeCode: "ok", nodeName: "x", status: "active" }
    ]) {
      expect((await create(world.operator, invalid)).status).toBe(400);
    }
  });

  test("issuing needs the permission, a factor and a fresh step-up", async () => {
    const nodeId = await newNode("guarded");

    expect((await issue(world.renamer, nodeId)).status).toBe(403);
    expect((await issue(world.noFactor, nodeId)).body.error?.code).toBe(
      "MFA_ENROLMENT_REQUIRED"
    );
    expect((await issue(world.stale, nodeId)).body.error?.code).toBe(
      "STEP_UP_REQUIRED"
    );
    expect((await list(world.operator, nodeId)).body.data.keys).toEqual([]);
  });

  test("a key is shown once, signs, and appears in no list, audit or idempotency row", async () => {
    const nodeId = await newNode("issued");
    const issued = await issue(world.operator, nodeId, { overlapDays: 0 });

    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    expect(issued.response.headers.get("cache-control")).toBe(
      "private, no-store"
    );

    const { keyId, key } = issued.body.data;

    expect(key).toMatch(/^awcmsn_[0-9a-f]{32}_[A-Za-z0-9_-]{43}$/);
    expect(await withKey("issued", keyId, key)).toEqual({
      status: 200,
      code: undefined
    });
    expect((await nodeRow("issued")).auth_scheme).toBe("node-v3");

    const listed = await list(world.operator, nodeId);

    expect(listed.body.data.keys).toHaveLength(1);
    expect(JSON.stringify(listed.body)).not.toContain(key.slice(-43));
    expect(JSON.stringify(listed.body)).not.toContain("ciphertext");

    for (const table of ["awcms_audit_events", "awcms_idempotency_keys"]) {
      const rows = await admin().unsafe(`SELECT * FROM ${table}`);

      expect(JSON.stringify(rows)).not.toContain(key.slice(-43));
    }

    expect((await issue(world.operator, nodeId)).status).toBe(200);
    expect((await issue(world.operator, nodeId)).body.error?.code).toBe(
      "SYNC_NODE_KEY_LIMIT"
    );
    expect((await issue(world.operator, crypto.randomUUID())).status).toBe(404);
    expect(
      (await issue(world.operator, nodeId, { overlapDays: 31 })).status
    ).toBe(400);
  });

  test("a key past its overlap gives its slot back and is erased", async () => {
    const nodeId = await newNode("expired");
    const first = (await issue(world.operator, nodeId)).body.data;

    await issue(world.operator, nodeId);
    await admin()`
      UPDATE awcms_sync_node_keys SET retire_at = now() - interval '1 second'
      WHERE id = ${first.keyId}
    `;

    expect((await issue(world.operator, nodeId)).status).toBe(200);

    const rows = (await admin()`
      SELECT ciphertext, revoked_at FROM awcms_sync_node_keys
      WHERE id = ${first.keyId}
    `) as { ciphertext: string | null; revoked_at: Date | null }[];

    expect(rows[0]!.ciphertext).toBeNull();
    expect(rows[0]!.revoked_at).not.toBeNull();
  });

  test("revoking needs no factor, takes effect at once and is idempotent", async () => {
    const nodeId = await newNode("revoked");
    const { keyId, key } = (await issue(world.operator, nodeId)).body.data;
    const idempotencyKey = `revoke-${crypto.randomUUID()}`;

    expect((await revoke(world.renamer, nodeId, keyId)).status).toBe(403);

    const first = await revoke(world.revoker, nodeId, keyId, idempotencyKey);

    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(
      (await revoke(world.revoker, nodeId, keyId, idempotencyKey)).body
    ).toEqual(first.body);
    expect((await revoke(world.revoker, nodeId, keyId)).body.error?.code).toBe(
      "SYNC_NODE_KEY_ALREADY_REVOKED"
    );
    expect(
      (await revoke(world.revoker, nodeId, crypto.randomUUID())).status
    ).toBe(404);
    expect(await withKey("revoked", keyId, key)).toEqual({
      status: 401,
      code: "AUTH_REQUIRED"
    });
  });

  test("a node registered by a request is activated only once it has its own key", async () => {
    await withShared("self-new");

    const node = await nodeRow("self-new");

    expect(node).toMatchObject({ status: "inactive", registration: "self" });

    const refused = await patch(world.operator, node.id, { status: "active" });

    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe("SYNC_NODE_HAS_NO_KEY");
    expect((await nodeRow("self-new")).status).toBe("inactive");

    // A revoked key does not count.
    const old = (await issue(world.operator, node.id)).body.data;

    await revoke(world.revoker, node.id, old.keyId);
    expect(
      (await patch(world.operator, node.id, { status: "active" })).status
    ).toBe(409);

    await issue(world.operator, node.id);
    expect(
      (await patch(world.operator, node.id, { status: "active" })).status
    ).toBe(200);
  });

  test("activation ends the shared secret, even while the key is unused or revoked", async () => {
    await withShared("self-closed");

    const node = await nodeRow("self-closed");
    const { keyId } = (await issue(world.operator, node.id)).body.data;

    expect(
      (await patch(world.operator, node.id, { status: "active" })).status
    ).toBe(200);
    expect((await nodeRow("self-closed")).auth_scheme).toBe("node-v2");

    const refused = { status: 401, code: "SYNC_NODE_KEY_REQUIRED" };

    expect(await withShared("self-closed")).toEqual(refused);

    const revoked = await revoke(world.revoker, node.id, keyId);

    expect(revoked.body.data.authScheme).toBe("node-v2");
    expect((await list(world.operator, node.id)).body.data.authScheme).toBe(
      "node-v2"
    );
    expect(await withShared("self-closed")).toEqual(refused);

    const audits = await admin()`
      SELECT 1 FROM awcms_audit_events
      WHERE action = 'node_auth_scheme_raised' AND resource_id = ${node.id}
    `;

    expect(audits).toHaveLength(1);
  });

  test("the database keeps a created node off the shared secret", async () => {
    const id = await newNode("checked");
    let code: unknown;

    try {
      await admin()`
        UPDATE awcms_sync_nodes SET auth_scheme = 'shared' WHERE id = ${id}
      `;
    } catch (error) {
      code = (error as { errno?: unknown }).errno;
    }

    expect(code).toBe("23514");
  });

  test("a node from before this change is activated without a key", async () => {
    const rows = (await admin()`
      INSERT INTO awcms_sync_nodes
        (tenant_id, node_code, node_name, status, registration)
      VALUES (${world.tenantId}, 'old-node', 'old', 'inactive', 'legacy')
      RETURNING id
    `) as { id: string }[];

    expect(
      (await patch(world.operator, rows[0]!.id, { status: "active" })).status
    ).toBe(200);
    expect((await nodeRow("old-node")).auth_scheme).toBe("shared");
    expect((await withShared("old-node")).status).toBe(200);
  });

  test("a node that registered itself can be set back; a created one cannot", async () => {
    await withShared("self-back");

    const node = await nodeRow("self-back");
    const { keyId, key } = (await issue(world.operator, node.id)).body.data;

    await patch(world.operator, node.id, { status: "active" });
    await withKey("self-back", keyId, key);
    expect((await withShared("self-back")).code).toBe("SYNC_NODE_KEY_REQUIRED");
    expect((await setShared(world.renamer, node.id)).status).toBe(403);
    expect((await setShared(world.stale, node.id)).body.error?.code).toBe(
      "STEP_UP_REQUIRED"
    );
    expect((await setShared(world.operator, node.id)).status).toBe(200);
    expect((await withShared("self-back")).status).toBe(200);
    expect((await setShared(world.operator, node.id)).body.error?.code).toBe(
      "SYNC_NODE_ALREADY_SHARED"
    );

    const created = await newNode("never-shared");

    expect((await setShared(world.operator, created)).body.error?.code).toBe(
      "SYNC_NODE_NEVER_SHARED"
    );
  });

  test("only a code that cannot sign version 3 is renamed", async () => {
    const rows = (await admin()`
      INSERT INTO awcms_sync_nodes
        (tenant_id, node_code, node_name, status, registration)
      VALUES (${world.tenantId}, ${"caf\u00e9"}, 'x', 'active', 'legacy')
      RETURNING id
    `) as { id: string }[];
    const id = rows[0]!.id;
    const ascii = await newNode("ascii-code");

    expect(
      (await patch(world.renamer, ascii, { nodeCode: "other" })).body.error
        ?.code
    ).toBe("SYNC_NODE_CODE_IMMUTABLE");
    expect(
      (await patch(world.renamer, id, { nodeCode: "ascii-code" })).body.error
        ?.code
    ).toBe("SYNC_NODE_CODE_TAKEN");
    expect((await patch(world.renamer, id, { nodeCode: "cafe" })).status).toBe(
      200
    );
    expect((await nodeRow("cafe")).id).toBe(id);
  });

  test("a node created while it makes its first contact is judged by its scheme", async () => {
    const lock = `sync_node_register:${world.tenantId}`;
    let answer!: ReturnType<typeof withShared>;

    await admin().begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`;
      answer = withShared("raced");

      // Until the request has looked the node up and waits for the lock.
      for (let i = 0; i < 100; i += 1) {
        const waiting = await tx`
          SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
        `;

        if (waiting.length > 0) break;
        await Bun.sleep(20);
      }

      await tx`
        INSERT INTO awcms_sync_nodes
          (tenant_id, node_code, node_name, status, auth_scheme, registration)
        VALUES (${world.tenantId}, 'raced', 'raced', 'active', 'node-v2',
                'admin')
      `;
    });

    expect(await answer).toEqual({
      status: 401,
      code: "SYNC_NODE_KEY_REQUIRED"
    });
  });

  test("readiness counts the live keys the ring cannot read", async () => {
    const sql = getHandlerDatabaseClient();
    const good = await probeSyncNodeKeys(process.env, sql);

    expect(good.liveKeys).toBeGreaterThan(0);
    expect(good.undecryptable).toBe(0);

    const wrong = await probeSyncNodeKeys(
      {
        ...process.env,
        AWCMS_SYNC_NODE_ENCRYPTION_KEYS: `n1:${randomBytes(32).toString("base64")}`
      },
      sql
    );

    expect(wrong).toEqual({
      liveKeys: good.liveKeys,
      undecryptable: good.liveKeys
    });
  });
});
