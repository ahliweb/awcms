/**
 * The management of the test-send recipient allowlist against a real PostgreSQL,
 * the real route handlers, the real chokepoint and the real test-send route
 * (Issue #1627, follow-up of #1521).
 *
 * What a source-text test cannot show, and this does:
 *
 *   * the default is deny: no `email.test_recipients.manage`, no read, no add, no
 *     remove (a holder of `email.senders.test` alone is refused too), and a
 *     machine credential cannot add or remove;
 *   * a new tenant's owner role HOLDS the permission (the seed reaches new
 *     tenants);
 *   * ISOLATION: another tenant's manager neither sees nor removes this tenant's
 *     entry, an unknown id, another tenant's id and a malformed id are one `404`,
 *     and the same address listed in two tenants is two rows;
 *   * only a hash and the masked form are stored; the raw address reaches
 *     neither the audit row, the idempotency record nor any response;
 *   * `Idempotency-Key` is required, a replay answers the stored response and
 *     changes nothing, a different request under the same key is a conflict;
 *   * an address added here is then really accepted by the test-send route, and
 *     is refused again once removed;
 *   * the list is bounded (25), duplicates are a no-op without a second audit;
 *   * `awcms_app` holds exactly SELECT, INSERT and DELETE on the table, and RLS
 *     binds it (a forged `tenant_id` and another tenant's row are out of reach).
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
import { randomBytes } from "node:crypto";

import {
  assertRejected,
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  getHandlerDatabaseClient,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  removeEmailTestRecipient,
  upgradeTestRecipientHash
} from "../../src/modules/email/application/email-test-recipients-directory";
import { decideEmailTestRecipient } from "../../src/modules/email/application/email-test-send";
import { EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT } from "../../src/modules/email/domain/email-test-recipients";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { issueMachineCredential } from "../../src/modules/identity-access/application/machine-credential-directory";
import { emailRecipientHashesFor } from "../../src/modules/email/domain/email-recipient-hash";
import {
  hashIdentifierValue,
  maskIdentifierValue
} from "../../src/modules/profile-identity/domain/identifier";
import { DELETE as removeRecipient } from "../../src/pages/api/v1/email/test-recipients/[id]";
import {
  GET as listRecipients,
  POST as addRecipient
} from "../../src/pages/api/v1/email/test-recipients/index";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";

const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const MANAGE_KEY = "email.test_recipients.manage";
const SENDERS_TEST_KEY = "email.senders.test";

type Member = { tenantUserId: string; token: string; login: string };
type Env = { tenantId: string; manager: Member; plain: Member };

let env: Env;
let counter = 0;
let keySeq = 0;
let handlerReady = false;
const admin = () => getHandlerAdminSql();

async function insertSession(
  tenantId: string,
  identityId: string
): Promise<string> {
  const opaque = generateSessionToken();

  await admin()`
    INSERT INTO awcms_sessions
      (tenant_id, identity_id, token_hash, expires_at, assurance_level,
       last_authenticated_at)
    VALUES (${tenantId}, ${identityId}, ${hashSessionToken(opaque)},
            now() + interval '8 hours', 'aal1', now())
  `;

  return opaque;
}

async function seedMember(
  tenantId: string,
  label: string,
  permissionKeys: readonly string[]
): Promise<Member> {
  counter += 1;
  const sql = admin();
  const tag = `${label}-${counter}`;
  const login = `${tag}@example.com`;
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`User ${tag}`}) RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${login}, 'fixture-no-login')
    RETURNING id
  `) as { id: string }[];
  const tenantUser = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];
  const token = await insertSession(tenantId, identity[0]!.id);
  const role = (await sql`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${tenantId}, ${`role-${tag}`}, ${`Role ${tag}`}) RETURNING id
  `) as { id: string }[];

  for (const key of permissionKeys) {
    const [moduleKey, activityCode, action] = key.split(".");
    const permission = (await sql`
      SELECT id FROM awcms_permissions
      WHERE module_key = ${moduleKey!} AND activity_code = ${activityCode!}
        AND action = ${action!}
    `) as { id: string }[];

    if (!permission[0]) throw new Error(`fixture: ${key} is not seeded`);

    await sql`
      INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
      VALUES (${tenantId}, ${role[0]!.id}, ${permission[0].id})
    `;
  }

  await withTenantOrThrow(getHandlerDatabaseClient(), tenantId, (tx) =>
    grantRolePolicy(tx, tenantId, {
      tenantUserId: tenantUser[0]!.id,
      roleId: role[0]!.id,
      grantedByTenantUserId: null,
      reason: "email test send fixture"
    })
  );

  return { tenantUserId: tenantUser[0]!.id, token, login };
}

async function bootstrap(): Promise<Env> {
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "Recipients Co",
      tenantCode: "rcp-co",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: "rcp-owner@example.com",
      ownerPassword: OWNER_PASSWORD,
      ownerDisplayName: "Owner"
    }
  });

  expect(setup.status).toBe(200);

  const tenantId = setup.body.data.tenantId;

  return {
    tenantId,
    manager: await seedMember(tenantId, "manager", [MANAGE_KEY]),
    // Holds the probe permission only: it may send tests, not manage who gets them.
    plain: await seedMember(tenantId, "plain", [SENDERS_TEST_KEY])
  };
}

async function otherTenantWithManager(code: string) {
  const id = crypto.randomUUID();

  await admin()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status, default_locale, default_theme)
    VALUES (${id}, ${code}, ${code}, 'active', 'en', 'light')
  `;

  return { tenantId: id, manager: await seedMember(id, "other", [MANAGE_KEY]) };
}

type Body = {
  success: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
};
type Result = { status: number; body: Body };

function headersFor(
  tenantId: string,
  token: string,
  key: string | null | undefined
): Record<string, string> {
  keySeq += 1;

  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${token}`,
    "x-awcms-tenant-id": tenantId
  };

  if (key !== null) headers["idempotency-key"] = key ?? `key-${keySeq}`;

  return headers;
}

async function list(tenantId: string, token: string): Promise<Result> {
  const res = await invoke<Body>(listRecipients, {
    method: "GET",
    path: "/api/v1/email/test-recipients",
    headers: {
      authorization: `Bearer ${token}`,
      "x-awcms-tenant-id": tenantId
    }
  });

  return { status: res.status, body: res.body };
}

async function add(options: {
  tenantId: string;
  token: string;
  recipient?: unknown;
  key?: string | null;
  rawBody?: unknown;
}): Promise<Result> {
  const res = await invoke<Body>(addRecipient, {
    method: "POST",
    path: "/api/v1/email/test-recipients",
    headers: headersFor(options.tenantId, options.token, options.key),
    body:
      options.rawBody !== undefined
        ? options.rawBody
        : { recipient: options.recipient }
  });

  return { status: res.status, body: res.body };
}

async function remove(options: {
  tenantId: string;
  token: string;
  id: string;
  key?: string | null;
}): Promise<Result> {
  const res = await invoke<Body>(removeRecipient, {
    method: "DELETE",
    path: `/api/v1/email/test-recipients/${options.id}`,
    params: { id: options.id },
    headers: headersFor(options.tenantId, options.token, options.key)
  });

  return { status: res.status, body: res.body };
}

async function rows(tenantId: string) {
  return (await admin()`
    SELECT id, recipient_hash, recipient_masked, created_by
    FROM awcms_email_test_recipients WHERE tenant_id = ${tenantId}
    ORDER BY created_at
  `) as {
    id: string;
    recipient_hash: string;
    recipient_masked: string;
    created_by: string | null;
  }[];
}

async function audits(tenantId: string, action: string) {
  return (await admin()`
    SELECT severity, message, attributes, resource_id
    FROM awcms_audit_events
    WHERE tenant_id = ${tenantId} AND action = ${action}
    ORDER BY created_at
  `) as {
    severity: string;
    message: string;
    attributes: unknown;
    resource_id: string;
  }[];
}

const ADDRESS = "Partner.Person@Partner.Example";
const NORMALIZED = ADDRESS.toLowerCase();

// Run-time keys, never committed literals (a ring must not read as a placeholder).
const RING_KEY_1 = randomBytes(32).toString("base64");
const RING_KEY_2 = randomBytes(32).toString("base64");
const RING = `k1:${RING_KEY_1}`;
const savedEnv: Record<string, string | undefined> = {};

/** The keyed hash a row for `address` carries under the active ring. */
function keyedFor(tenantId: string, address = NORMALIZED): string {
  const hashes = emailRecipientHashesFor(tenantId, address);

  if (!hashes) throw new Error("test ring is not configured");

  return hashes.primary;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("email test-recipient allowlist management (Issue #1627)", () => {
  beforeAll(async () => {
    savedEnv.EMAIL_RECIPIENT_HASH_KEYS = process.env.EMAIL_RECIPIENT_HASH_KEYS;
    process.env.EMAIL_RECIPIENT_HASH_KEYS = RING;
    handlerReady = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    if (savedEnv.EMAIL_RECIPIENT_HASH_KEYS === undefined) {
      delete process.env.EMAIL_RECIPIENT_HASH_KEYS;
    } else {
      process.env.EMAIL_RECIPIENT_HASH_KEYS =
        savedEnv.EMAIL_RECIPIENT_HASH_KEYS;
    }

    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    if (!handlerReady) return;
    process.env.EMAIL_RECIPIENT_HASH_KEYS = RING;
    await resetHandlerDatabase();
    env = await bootstrap();
  });

  test("default deny: no key, or only the probe key, is refused on all three routes and nothing changes", async () => {
    if (!handlerReady) return;

    await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: "keep@partner.example"
    });
    const [existing] = await rows(env.tenantId);

    for (const token of [env.plain.token, "not-a-session"]) {
      expect((await list(env.tenantId, token)).status).toBeGreaterThanOrEqual(
        401
      );
      expect(
        (await add({ tenantId: env.tenantId, token, recipient: ADDRESS }))
          .status
      ).toBeGreaterThanOrEqual(401);
      expect(
        (await remove({ tenantId: env.tenantId, token, id: existing!.id }))
          .status
      ).toBeGreaterThanOrEqual(401);
    }

    expect((await list(env.tenantId, env.plain.token)).status).toBe(403);
    expect(
      (
        await add({
          tenantId: env.tenantId,
          token: env.plain.token,
          recipient: ADDRESS
        })
      ).status
    ).toBe(403);
    expect(
      (
        await remove({
          tenantId: env.tenantId,
          token: env.plain.token,
          id: existing!.id
        })
      ).status
    ).toBe(403);
    expect(await rows(env.tenantId)).toHaveLength(1);
  });

  test("a new tenant's owner role holds the permission (the seed reaches new tenants)", async () => {
    if (!handlerReady) return;

    const held = (await admin()`
      SELECT 1
      FROM awcms_roles r
      JOIN awcms_role_permissions rp
        ON rp.tenant_id = r.tenant_id AND rp.role_id = r.id
      JOIN awcms_permissions p ON p.id = rp.permission_id
      WHERE r.tenant_id = ${env.tenantId} AND r.role_code = 'owner'
        AND p.module_key = 'email' AND p.activity_code = 'test_recipients'
        AND p.action = 'manage'
    `) as unknown[];

    expect(held).toHaveLength(1);
  });

  test("add: 201, a hash and the masked form stored, the raw address nowhere", async () => {
    if (!handlerReady) return;

    const res = await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: `  ${ADDRESS}  `,
      key: "add-1"
    });
    const masked = maskIdentifierValue(NORMALIZED, "email");

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      alreadyListed: false,
      entry: { recipientMasked: masked, createdBy: env.manager.tenantUserId }
    });

    const stored = await rows(env.tenantId);

    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      recipient_hash: keyedFor(env.tenantId),
      recipient_masked: masked,
      created_by: env.manager.tenantUserId
    });
    // Keyed (Issue #1663, ADR-0179): `keyId:hex`, and never the plain SHA-256
    // that a dictionary of addresses could recompute from a database copy.
    expect(stored[0]!.recipient_hash).toMatch(/^k1:[0-9a-f]{64}$/);
    expect(stored[0]!.recipient_hash).not.toContain(
      hashIdentifierValue(NORMALIZED)
    );

    const trail = await audits(env.tenantId, "email_test_recipient.added");

    expect(trail).toHaveLength(1);
    expect(trail[0]).toMatchObject({
      severity: "warning",
      resource_id: stored[0]!.id
    });
    expect(JSON.stringify(trail[0]!.attributes)).toContain(masked);

    // The raw address, in any case, appears in no audit row, idempotency
    // record or response; only the masked form does.
    const idem = await admin()`
      SELECT response_body FROM awcms_idempotency_keys
      WHERE tenant_id = ${env.tenantId} AND idempotency_key = 'add-1'
    `;
    const everything = JSON.stringify([
      res.body,
      trail,
      idem,
      await list(env.tenantId, env.manager.token)
    ]).toLowerCase();

    expect(everything).not.toContain(NORMALIZED);
    expect(everything).not.toContain("partner.person@");
  });

  // --- Issue #1663 (ADR-0179): the allow-list hash is keyed -------------------

  async function insertLegacyRow(tenantId: string, createdBy: string | null) {
    const inserted = (await admin()`
      INSERT INTO awcms_email_test_recipients
        (tenant_id, recipient_hash, recipient_masked, created_by,
         created_at)
      VALUES (${tenantId}, ${hashIdentifierValue(NORMALIZED)},
              ${maskIdentifierValue(NORMALIZED, "email")}, ${createdBy},
              now() - interval '3 days')
      RETURNING id, created_at
    `) as { id: string; created_at: Date }[];

    return inserted[0]!;
  }

  test("no ring: the add is a uniform 503, nothing is stored, nothing unkeyed is written, and the refusal is not recorded under the key", async () => {
    if (!handlerReady) return;

    for (const value of [
      undefined,
      "",
      "k1:not-32-bytes",
      `k1:${randomBytes(16).toString("base64")}`
    ]) {
      if (value === undefined) delete process.env.EMAIL_RECIPIENT_HASH_KEYS;
      else process.env.EMAIL_RECIPIENT_HASH_KEYS = value;

      const res = await add({
        tenantId: env.tenantId,
        token: env.manager.token,
        recipient: ADDRESS,
        key: "no-ring"
      });

      expect(res.status, String(value)).toBe(503);
      expect(res.body.error?.code).toBe("KEY_RING_UNAVAILABLE");
      expect(JSON.stringify(res.body).toLowerCase()).not.toContain(NORMALIZED);
      expect(await rows(env.tenantId)).toHaveLength(0);
    }

    // Authorization still comes first: no uniform-config answer to a denied caller.
    expect(
      (
        await add({
          tenantId: env.tenantId,
          token: env.plain.token,
          recipient: ADDRESS
        })
      ).status
    ).toBe(403);

    // 503 left no idempotency record, so the same key works once the ring is back.
    process.env.EMAIL_RECIPIENT_HASH_KEYS = RING;
    const retried = await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: ADDRESS,
      key: "no-ring"
    });

    expect(retried.status).toBe(201);
    expect((await rows(env.tenantId))[0]!.recipient_hash).toMatch(
      /^k1:[0-9a-f]{64}$/
    );
  });

  test("the same address in two tenants is two UNRELATED hashes", async () => {
    if (!handlerReady) return;

    const other = await otherTenantWithManager("keyed-iso");

    await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: ADDRESS
    });
    await add({
      tenantId: other.tenantId,
      token: other.manager.token,
      recipient: ADDRESS
    });

    const mine = (await rows(env.tenantId))[0]!.recipient_hash;
    const theirs = (await rows(other.tenantId))[0]!.recipient_hash;

    expect(mine).not.toBe(theirs);
    expect(mine).toBe(keyedFor(env.tenantId));
    expect(theirs).toBe(keyedFor(other.tenantId));
  });

  test("a row from before the change (unkeyed) still counts as listed and is rewritten under the active key when it is added again, keeping its id, author and age", async () => {
    if (!handlerReady) return;

    const legacy = await insertLegacyRow(
      env.tenantId,
      env.manager.tenantUserId
    );
    const again = await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: ADDRESS
    });

    expect(again.status).toBe(200);
    expect(again.body.data).toEqual({ alreadyListed: true });

    const stored = await rows(env.tenantId);

    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      id: legacy.id,
      recipient_hash: keyedFor(env.tenantId),
      created_by: env.manager.tenantUserId
    });

    const age = (await admin()`
      SELECT created_at FROM awcms_email_test_recipients WHERE id = ${legacy.id}
    `) as { created_at: Date }[];

    expect(age[0]!.created_at.getTime()).toBe(legacy.created_at.getTime());
    // Nothing is left on the unkeyed value.
    expect(
      stored.some(
        (row) => row.recipient_hash === hashIdentifierValue(NORMALIZED)
      )
    ).toBe(false);
  });

  test("the legacy row does not make the add a new row, and does not count against the bound twice", async () => {
    if (!handlerReady) return;

    await insertLegacyRow(env.tenantId, null);

    for (let i = 0; i < EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT - 1; i += 1) {
      await admin()`
        INSERT INTO awcms_email_test_recipients
          (tenant_id, recipient_hash, recipient_masked)
        VALUES (${env.tenantId}, ${`filler-${i}`}, 'f***@filler.example')
      `;
    }

    // The list is exactly full; re-adding the legacy address is still a no-op,
    // not LIST_FULL, and a different address is refused.
    expect(
      (
        await add({
          tenantId: env.tenantId,
          token: env.manager.token,
          recipient: ADDRESS
        })
      ).status
    ).toBe(200);
    expect(
      (
        await add({
          tenantId: env.tenantId,
          token: env.manager.token,
          recipient: "extra@partner.example"
        })
      ).status
    ).toBe(409);
    expect(await rows(env.tenantId)).toHaveLength(
      EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT
    );
  });

  const decideFor = (tenantId: string, who: string, address = ADDRESS) =>
    withTenantOrThrow(getHandlerDatabaseClient(), tenantId, (tx) =>
      decideEmailTestRecipient(tx, tenantId, who, address)
    );

  test("a remove cannot interleave with an upgrade-on-touch: it waits for the per-tenant lock and then removes the rewritten row, never a 404 over a row that stays (audit F-2)", async () => {
    if (!handlerReady) return;

    const legacy = await insertLegacyRow(
      env.tenantId,
      env.manager.tenantUserId
    );
    const hashes = emailRecipientHashesFor(env.tenantId, NORMALIZED)!;
    let upgradeDone!: () => void;
    let releaseUpgrade!: () => void;
    const upgraded = new Promise<void>((resolve) => (upgradeDone = resolve));
    const hold = new Promise<void>((resolve) => (releaseUpgrade = resolve));

    // Connection 1: rewrites the row (DELETE + INSERT) and keeps the
    // transaction open, so the keyed row is not yet visible to anyone else.
    const upgrade = withTenantOrThrow(
      getHandlerDatabaseClient(),
      env.tenantId,
      async (tx) => {
        const rewrote = await upgradeTestRecipientHash(
          tx,
          env.tenantId,
          legacy.id,
          hashIdentifierValue(NORMALIZED),
          hashes
        );

        upgradeDone();
        await hold;

        return rewrote;
      }
    );

    await upgraded;

    // Connection 2: the remove of the SAME row id, while the upgrade is open.
    let removeFinished = false;
    const removal = withTenantOrThrow(
      getHandlerDatabaseClient(),
      env.tenantId,
      (tx) => removeEmailTestRecipient(tx, env.tenantId, legacy.id)
    ).then((result) => {
      removeFinished = true;

      return result;
    });

    await Bun.sleep(300);
    expect(removeFinished).toBe(false);
    releaseUpgrade();

    expect(await upgrade).toBe(true);
    // Not null: the remove found the keyed row the upgrade committed, and the
    // list is empty. Without the lock it answered null (404) and the row stayed.
    expect(await removal).toMatchObject({ id: legacy.id });
    expect(await rows(env.tenantId)).toHaveLength(0);
  });

  test("decideEmailTestRecipient: a keyed row admits, another tenant's identical address never does, a legacy row admits and is upgraded on touch", async () => {
    if (!handlerReady) return;

    const other = await otherTenantWithManager("keyed-decide");

    // Listed only in ANOTHER tenant: this tenant is denied.
    await add({
      tenantId: other.tenantId,
      token: other.manager.token,
      recipient: ADDRESS
    });
    expect(
      (await decideFor(env.tenantId, env.plain.tenantUserId)).allowed
    ).toBe(false);

    // A keyed row of this tenant admits.
    await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: ADDRESS
    });
    expect(
      (await decideFor(env.tenantId, env.plain.tenantUserId)).allowed
    ).toBe(true);

    // Replace it with a legacy (unkeyed) row: it admits, and the decision
    // itself rewrites it under the active key.
    await admin()`
      DELETE FROM awcms_email_test_recipients WHERE tenant_id = ${env.tenantId}
    `;
    const legacy = await insertLegacyRow(env.tenantId, null);

    expect(
      (await decideFor(env.tenantId, env.plain.tenantUserId)).allowed
    ).toBe(true);

    const stored = await rows(env.tenantId);

    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      id: legacy.id,
      recipient_hash: keyedFor(env.tenantId)
    });
    // And the other tenant's row was not touched.
    expect((await rows(other.tenantId))[0]!.recipient_hash).toBe(
      keyedFor(other.tenantId)
    );
  });

  test("decideEmailTestRecipient with no usable ring: nothing is admitted (one answer), the caller's own login included because the queue row needs the keyed hash, and no row is touched", async () => {
    if (!handlerReady) return;

    await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: ADDRESS
    });
    // A legacy (unkeyed) row for ANOTHER address: with no ring it must not admit
    // either (the fallback to the unkeyed value is for READING under a ring only).
    await admin()`
      INSERT INTO awcms_email_test_recipients
        (tenant_id, recipient_hash, recipient_masked)
      VALUES (${env.tenantId},
              ${hashIdentifierValue("legacy.listed@partner.example")},
              'l***@partner.example')
    `;
    const before = await rows(env.tenantId);

    delete process.env.EMAIL_RECIPIENT_HASH_KEYS;

    expect(
      await decideFor(env.tenantId, env.manager.tenantUserId, ADDRESS)
    ).toEqual({ allowed: false });
    expect(
      await decideFor(
        env.tenantId,
        env.manager.tenantUserId,
        "not.listed@partner.example"
      )
    ).toEqual({ allowed: false });
    expect(
      await decideFor(
        env.tenantId,
        env.manager.tenantUserId,
        "legacy.listed@partner.example"
      )
    ).toEqual({ allowed: false });
    // Slice 2b: the queue row of a test send carries the KEYED hash of its
    // address, so with no ring even the caller's own login cannot be sent a test
    // (the same uniform answer, no oracle); it used to be exempt because nothing
    // was hashed for it.
    expect(
      await decideFor(env.tenantId, env.manager.tenantUserId, env.manager.login)
    ).toEqual({ allowed: false });
    expect(await rows(env.tenantId)).toEqual(before);
  });

  test("rotation: dropping k1 stops matching a k1 row; with k1 kept the row is found and REWRITTEN under k2 on touch (F-5); a new address is written under k2", async () => {
    if (!handlerReady) return;

    await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: ADDRESS
    });
    const underK1 = (await rows(env.tenantId))[0]!.recipient_hash;

    expect(underK1.startsWith("k1:")).toBe(true);

    // A candidate list that omits k1 cannot match a row written under it.
    process.env.EMAIL_RECIPIENT_HASH_KEYS = `k2:${RING_KEY_2}`;
    expect(
      (await decideFor(env.tenantId, env.plain.tenantUserId)).allowed
    ).toBe(false);
    expect((await rows(env.tenantId)).map((r) => r.recipient_hash)).toEqual([
      underK1
    ]);

    // k1 kept as the second key: the row is found, and because the raw address
    // is in hand it is rewritten under the ACTIVE key (audit F-5 of #1775: a row
    // on a non-active key used to stay there for ever, so k1 could not be
    // retired as soon as its rows were touched).
    process.env.EMAIL_RECIPIENT_HASH_KEYS = `k2:${RING_KEY_2},k1:${RING_KEY_1}`;
    expect(
      (await decideFor(env.tenantId, env.plain.tenantUserId)).allowed
    ).toBe(true);

    const rewritten = (await rows(env.tenantId)).map((r) => r.recipient_hash);

    expect(rewritten).toHaveLength(1);
    expect(rewritten[0]!.startsWith("k2:")).toBe(true);
    expect(rewritten[0]).toBe(keyedFor(env.tenantId));

    // The add path (a second touch) leaves the already-rewritten row alone.
    expect(
      (
        await add({
          tenantId: env.tenantId,
          token: env.manager.token,
          recipient: ADDRESS
        })
      ).body.data
    ).toEqual({ alreadyListed: true });
    expect((await rows(env.tenantId)).map((r) => r.recipient_hash)).toEqual(
      rewritten
    );

    // k1 is now retired for this row: dropping it changes nothing.
    process.env.EMAIL_RECIPIENT_HASH_KEYS = `k2:${RING_KEY_2}`;
    expect(
      (await decideFor(env.tenantId, env.plain.tenantUserId)).allowed
    ).toBe(true);

    // A NEW address is written under the first key.
    process.env.EMAIL_RECIPIENT_HASH_KEYS = `k2:${RING_KEY_2},k1:${RING_KEY_1}`;
    await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: "second@partner.example"
    });
    expect(
      (await rows(env.tenantId)).filter((r) =>
        r.recipient_hash.startsWith("k2:")
      )
    ).toHaveLength(2);
  });

  test("F-4: an Idempotency-Key replay after a ring rotation answers the stored response, not 409 (the request hash does not carry a recipient hash)", async () => {
    if (!handlerReady) return;

    const key = crypto.randomUUID();
    const first = await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: ADDRESS,
      key
    });

    expect(first.status).toBe(201);

    process.env.EMAIL_RECIPIENT_HASH_KEYS = `k2:${RING_KEY_2},k1:${RING_KEY_1}`;

    const replay = await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: ADDRESS,
      key
    });

    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);
  });

  test("list: masked entries and the limit, only for a manager", async () => {
    if (!handlerReady) return;

    await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: ADDRESS
    });

    const res = await list(env.tenantId, env.manager.token);

    expect(res.status).toBe(200);
    expect(res.body.data?.limit).toBe(EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT);
    expect(res.body.data?.entries).toHaveLength(1);
    expect(JSON.stringify(res.body)).not.toContain(NORMALIZED);
  });

  test("Idempotency-Key is required; a replay changes nothing; the same key with another address conflicts", async () => {
    if (!handlerReady) return;

    const missing = await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: ADDRESS,
      key: null
    });

    expect(missing.status).toBe(400);
    expect(missing.body.error?.code).toBe("IDEMPOTENCY_REQUIRED");
    expect(await rows(env.tenantId)).toHaveLength(0);

    const first = await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: ADDRESS,
      key: "same"
    });
    const replay = await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: ADDRESS,
      key: "same"
    });
    const conflict = await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: "someone.else@partner.example",
      key: "same"
    });

    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error?.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(await rows(env.tenantId)).toHaveLength(1);
    expect(
      await audits(env.tenantId, "email_test_recipient.added")
    ).toHaveLength(1);

    const noKeyDelete = await remove({
      tenantId: env.tenantId,
      token: env.manager.token,
      id: (await rows(env.tenantId))[0]!.id,
      key: null
    });

    expect(noKeyDelete.status).toBe(400);
    expect(await rows(env.tenantId)).toHaveLength(1);
  });

  test("validation runs after authorization; a bad body is 400 and nothing is stored", async () => {
    if (!handlerReady) return;

    for (const recipient of [
      "",
      "not-an-address",
      5,
      null,
      `${"a".repeat(250)}@b.cc`
    ]) {
      const res = await add({
        tenantId: env.tenantId,
        token: env.manager.token,
        recipient
      });

      expect(res.status, String(recipient)).toBe(400);
      expect(res.body.error?.code).toBe("VALIDATION_ERROR");
    }

    // Unauthorised AND invalid is the authorization answer, never validation.
    const denied = await add({
      tenantId: env.tenantId,
      token: env.plain.token,
      recipient: "not-an-address"
    });

    expect(denied.status).toBe(403);
    expect(await rows(env.tenantId)).toHaveLength(0);
  });

  test("a duplicate is a no-op without a second row or a second audit", async () => {
    if (!handlerReady) return;

    await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: ADDRESS
    });
    const again = await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: NORMALIZED.toUpperCase().replace(
        "@PARTNER.EXAMPLE",
        "@partner.example"
      )
    });

    expect(again.status).toBe(200);
    expect(again.body.data).toEqual({ alreadyListed: true });
    expect(await rows(env.tenantId)).toHaveLength(1);
    expect(
      await audits(env.tenantId, "email_test_recipient.added")
    ).toHaveLength(1);
  });

  test("the list is bounded: the 26th address is 409 LIST_FULL", async () => {
    if (!handlerReady) return;

    for (let i = 0; i < EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT; i += 1) {
      await admin()`
        INSERT INTO awcms_email_test_recipients
          (tenant_id, recipient_hash, recipient_masked)
        VALUES (${env.tenantId}, ${`bulk-${i}`}, 'b***@bulk.example')
      `;
    }

    const res = await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: ADDRESS
    });

    expect(res.status).toBe(409);
    expect(res.body.error?.code).toBe("LIST_FULL");
    expect(await rows(env.tenantId)).toHaveLength(
      EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT
    );

    const listed = await list(env.tenantId, env.manager.token);

    expect(listed.body.data?.entries).toHaveLength(
      EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT
    );
  });

  test("parallel adds cannot pass the limit", async () => {
    if (!handlerReady) return;

    for (let i = 0; i < EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT - 1; i += 1) {
      await admin()`
        INSERT INTO awcms_email_test_recipients
          (tenant_id, recipient_hash, recipient_masked)
        VALUES (${env.tenantId}, ${`bulk-${i}`}, 'b***@bulk.example')
      `;
    }

    const results = await Promise.all(
      [1, 2, 3, 4].map((n) =>
        add({
          tenantId: env.tenantId,
          token: env.manager.token,
          recipient: `racer${n}@partner.example`
        })
      )
    );

    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
    expect(await rows(env.tenantId)).toHaveLength(
      EMAIL_TEST_RECIPIENT_LIMIT_PER_TENANT
    );
  });

  test("remove: 200, the row is gone, audited with the masked address, a replay answers the same", async () => {
    if (!handlerReady) return;

    await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: ADDRESS
    });

    const [row] = await rows(env.tenantId);
    const first = await remove({
      tenantId: env.tenantId,
      token: env.manager.token,
      id: row!.id,
      key: "rm-1"
    });
    const replay = await remove({
      tenantId: env.tenantId,
      token: env.manager.token,
      id: row!.id,
      key: "rm-1"
    });

    expect(first.status).toBe(200);
    expect(first.body.data).toEqual({ removed: true, id: row!.id });
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    expect(await rows(env.tenantId)).toHaveLength(0);

    const trail = await audits(env.tenantId, "email_test_recipient.removed");

    expect(trail).toHaveLength(1);
    expect(trail[0]!.severity).toBe("warning");
    expect(JSON.stringify(trail[0]!.attributes)).toContain(
      row!.recipient_masked
    );
    expect(JSON.stringify(trail).toLowerCase()).not.toContain(NORMALIZED);

    // A fresh key for an id that is already gone is the uniform not-found.
    const gone = await remove({
      tenantId: env.tenantId,
      token: env.manager.token,
      id: row!.id
    });

    expect(gone.status).toBe(404);
  });

  test("ISOLATION: another tenant's manager neither sees nor removes this tenant's entry, and every miss is the same 404", async () => {
    if (!handlerReady) return;

    const other = await otherTenantWithManager("rcp-other");

    await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: ADDRESS
    });

    const [mine] = await rows(env.tenantId);
    const theirView = await list(other.tenantId, other.manager.token);

    expect(theirView.body.data?.entries).toEqual([]);

    const aimed = await remove({
      tenantId: other.tenantId,
      token: other.manager.token,
      id: mine!.id
    });
    const unknown = await remove({
      tenantId: other.tenantId,
      token: other.manager.token,
      id: crypto.randomUUID()
    });
    const malformed = await remove({
      tenantId: other.tenantId,
      token: other.manager.token,
      id: "not-a-uuid"
    });

    for (const res of [aimed, unknown, malformed]) {
      expect(res.status).toBe(404);
      expect(res.body.error?.code).toBe("NOT_FOUND");
    }

    expect(aimed.body).toEqual(unknown.body);
    expect(aimed.body).toEqual(malformed.body);
    expect(await rows(env.tenantId)).toHaveLength(1);
    expect(await rows(other.tenantId)).toHaveLength(0);

    // The same address in the other tenant is its own row; it never collides
    // with, or reveals, this tenant's.
    const theirs = await add({
      tenantId: other.tenantId,
      token: other.manager.token,
      recipient: ADDRESS
    });

    expect(theirs.status).toBe(201);
    expect(await rows(other.tenantId)).toHaveLength(1);
    expect(await rows(env.tenantId)).toHaveLength(1);

    // The token of one tenant is no credential in the other.
    expect(
      (await list(other.tenantId, env.manager.token)).status
    ).toBeGreaterThanOrEqual(401);
    expect(
      (
        await remove({
          tenantId: other.tenantId,
          token: env.manager.token,
          id: (await rows(other.tenantId))[0]!.id
        })
      ).status
    ).toBeGreaterThanOrEqual(401);
    expect(await rows(other.tenantId)).toHaveLength(1);
  });

  test("a machine credential cannot add or remove", async () => {
    if (!handlerReady) return;

    await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: ADDRESS
    });

    const [row] = await rows(env.tenantId);
    const issued = await withTenantOrThrow(
      getHandlerDatabaseClient(),
      env.tenantId,
      (tx) =>
        issueMachineCredential(
          tx,
          env.tenantId,
          env.manager.tenantUserId,
          {
            name: "probe",
            tenantUserId: env.manager.tenantUserId,
            allowedPermissionKeys: [MANAGE_KEY],
            allowedWriteActions: ["manage"],
            allowedIpCidrs: ["127.0.0.1/32"],
            expiresAt: new Date(Date.now() + 60 * 60 * 1000)
          },
          new Date()
        )
    );

    if (issued.outcome !== "issued") {
      throw new Error(`credential fixture failed: ${issued.outcome}`);
    }

    const machineAdd = await add({
      tenantId: env.tenantId,
      token: issued.token,
      recipient: "machine@partner.example"
    });
    // The CHOKEPOINT refuses it (ACCESS_DENIED) before the route runs; the
    // route's own `personOnlyRefusal` is a backup layer, tested in
    // tests/email-test-recipients.test.ts.
    expect(machineAdd.status).toBe(403);
    expect(machineAdd.body.error?.code).toBe("ACCESS_DENIED");
    expect(
      (
        await remove({
          tenantId: env.tenantId,
          token: issued.token,
          id: row!.id
        })
      ).status
    ).toBe(403);
    expect(await rows(env.tenantId)).toHaveLength(1);
  });

  test("an address added here is accepted for a test send, and refused again once removed", async () => {
    if (!handlerReady) return;

    const decide = () =>
      withTenantOrThrow(getHandlerDatabaseClient(), env.tenantId, (tx) =>
        decideEmailTestRecipient(
          tx,
          env.tenantId,
          env.plain.tenantUserId,
          ADDRESS
        )
      );

    expect((await decide()).allowed).toBe(false);

    await add({
      tenantId: env.tenantId,
      token: env.manager.token,
      recipient: ADDRESS
    });

    const decision = await decide();

    expect(decision.allowed).toBe(true);
    expect(decision.allowed && decision.recipient.source).toBe("allowlist");

    await remove({
      tenantId: env.tenantId,
      token: env.manager.token,
      id: (await rows(env.tenantId))[0]!.id
    });

    expect((await decide()).allowed).toBe(false);
  });

  test("awcms_app holds exactly SELECT, INSERT and DELETE, and RLS binds it", async () => {
    if (!handlerReady) return;

    const other = await otherTenantWithManager("rcp-grants");

    await admin()`
      INSERT INTO awcms_email_test_recipients
        (tenant_id, recipient_hash, recipient_masked)
      VALUES (${other.tenantId}, 'their-hash', 't***@theirs.example')
    `;

    const asApp = <T>(fn: (tx: Bun.TransactionSQL) => Promise<T>) =>
      withTenantOrThrow(
        getHandlerDatabaseClient(),
        env.tenantId,
        async (tx) => {
          await tx`SET LOCAL ROLE awcms_app`;

          return fn(tx);
        }
      );

    // Own tenant: INSERT and DELETE work.
    const inserted = (await asApp(
      (tx) => tx`
        INSERT INTO awcms_email_test_recipients
          (tenant_id, recipient_hash, recipient_masked)
        VALUES (${env.tenantId}, 'my-hash', 'm***@mine.example') RETURNING id`
    )) as { id: string }[];

    expect(inserted).toHaveLength(1);

    // Another tenant's tenant_id is refused by the WITH CHECK (42501).
    const forged = (await assertRejected(
      asApp(
        (tx) => tx`
          INSERT INTO awcms_email_test_recipients
            (tenant_id, recipient_hash, recipient_masked)
          VALUES (${other.tenantId}, 'forged', 'f***@forged.example')`
      ),
      "a forged tenant_id"
    )) as Error & { errno?: unknown };

    expect(String(forged.errno)).toBe("42501");

    // UPDATE is not granted: refused as a privilege error, not a filtered row.
    const update = (await assertRejected(
      asApp(
        (tx) => tx`UPDATE awcms_email_test_recipients SET recipient_hash = 'x'`
      ),
      "an UPDATE"
    )) as Error & { errno?: unknown };

    expect(String(update.errno)).toBe("42501");

    // DELETE reaches only this tenant's rows.
    const deleted = (await asApp(
      (tx) =>
        tx`DELETE FROM awcms_email_test_recipients RETURNING recipient_hash`
    )) as { recipient_hash: string }[];

    expect(deleted.map((r) => r.recipient_hash)).toEqual(["my-hash"]);
    expect(await rows(other.tenantId)).toHaveLength(1);
  });
});
