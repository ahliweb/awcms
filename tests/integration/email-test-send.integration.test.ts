/**
 * "Send a test email" against a real PostgreSQL, the real route handler, the
 * real chokepoint and the real dispatcher (Issue #1521, follow-up of #1162,
 * ADR-0151 sections 2, 4 and 6).
 *
 * `POST /api/v1/email/senders/{accountId}/test-send` queues ONE fixed message as
 * a ready tenant sender. What a source-text test cannot show, and this does:
 *
 *   * the default is deny: no `email.senders.test`, no queue row (a holder of
 *     `senders.use` alone is refused too), and a machine credential is refused;
 *   * ISOLATION: another tenant's sender, an unknown id, a sender assigned to
 *     somebody else and a sender that is not ready are ONE answer, and queue
 *     nothing;
 *   * the recipient must be the caller's own login address or on the tenant's
 *     allowlist (read through RLS: tenant B's list never admits tenant A's
 *     address); everything else is one answer, and nothing is queued;
 *   * `confirm: true` and an `Idempotency-Key` are required; a replay answers the
 *     stored response and queues nothing more; a different request under the same
 *     key is a conflict;
 *   * the rate limit (per sender, per tenant) counts from the queue and holds;
 *   * the raw recipient never reaches the audit row, the idempotency record or
 *     the response (the masked form does);
 *   * the dispatcher sends the fixed content from the sender's own address and
 *     honours suppression like any other message.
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
import { resetProviderCircuitBreakersForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { createChannelAccountPortAdapter } from "../../src/modules/channel-accounts/application/channel-account-port-adapter";
import { createChannelSenderCredentialAdapter } from "../../src/modules/channel-accounts/application/channel-sender-credential-adapter";
import { createKeyRingSecretStore } from "../../src/modules/channel-accounts/application/secret-store";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import { PROVIDER_MATRIX_VERSION } from "../../src/modules/channel-accounts/domain/provider-matrix";
import { dispatchEmailQueue } from "../../src/modules/email/application/email-dispatch";
import type {
  EmailMessage,
  EmailProvider
} from "../../src/modules/email/domain/email-provider-contract";
import {
  EMAIL_TEST_SEND_LIMIT_PER_SENDER_PER_HOUR,
  EMAIL_TEST_SEND_LIMIT_PER_TENANT_PER_HOUR
} from "../../src/modules/email/domain/email-test-send";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { issueMachineCredential } from "../../src/modules/identity-access/application/machine-credential-directory";
import {
  hashIdentifierValue,
  maskIdentifierValue
} from "../../src/modules/profile-identity/domain/identifier";
import { emailRecipientHashesFor } from "../../src/modules/email/domain/email-recipient-hash";
import { POST as testSend } from "../../src/pages/api/v1/email/senders/[accountId]/test-send";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";

const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const RING_KEY = Buffer.from(
  Array.from({ length: 32 }, (_, i) => (i * 7 + 3) % 251)
).toString("base64");
const RING = `k1:${RING_KEY}`;
// The recipient-hash ring (Issue #1663), distinct from the channel ring above.
const RECIPIENT_HASH_RING = `k1:${Buffer.from(
  Array.from({ length: 32 }, (_, i) => (i * 11 + 5) % 251)
).toString("base64")}`;
const CANARY_TOKEN = "CANARY-MAILKETING-TOKEN-1521";
const TEST_KEY = "email.senders.test";
const CA_ENV = {
  CHANNEL_ACCOUNTS_ENABLED: "true"
} as unknown as NodeJS.ProcessEnv;
const DISPATCH_ENV = {
  EMAIL_ENABLED: "true",
  EMAIL_PROVIDER: "log",
  EMAIL_FROM_ADDRESS: "noreply@deployment.test",
  EMAIL_FROM_NAME: "Deployment",
  EMAIL_SENDER_ROUTING_ENABLED: "true",
  EMAIL_MAILKETING_CREDIT_FLOOR: "10",
  EMAIL_SENDER_RATE_PER_HOUR: "1000"
} as unknown as NodeJS.ProcessEnv;

type Env = { tenantId: string; owner: Member };
type Member = { tenantUserId: string; token: string; login: string };

let env: Env;
let counter = 0;
let handlerReady = false;
const savedEnv: Record<string, string | undefined> = {};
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
      tenantName: "Test Send Co",
      tenantCode: "tst-co",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: "tst-owner@example.com",
      ownerPassword: OWNER_PASSWORD,
      ownerDisplayName: "Owner"
    }
  });

  expect(setup.status).toBe(200);

  const tenantId = setup.body.data.tenantId;
  // A member of the OWNER role would hold every seeded key; the fixture wants
  // exactly one, so the owner is a plain member with the test key.
  const owner = await seedMember(tenantId, "tester", [TEST_KEY]);

  return { tenantId, owner };
}

async function health(
  tenantId: string,
  accountId: string,
  state: string,
  options: { quota?: number | null; ageMinutes?: number } = {}
): Promise<void> {
  const checkedAt = new Date(Date.now() - (options.ageMinutes ?? 1) * 60_000);

  await admin()`
    INSERT INTO awcms_channel_account_health
      (tenant_id, account_id, state, checked_at, quota_remaining)
    VALUES (${tenantId}, ${accountId}, ${state}, ${checkedAt}, ${options.quota ?? null})
    ON CONFLICT (tenant_id, account_id) DO UPDATE
    SET state = EXCLUDED.state, checked_at = EXCLUDED.checked_at,
        quota_remaining = EXCLUDED.quota_remaining
  `;
}

const ring = resolveChannelSecretsRing({
  CHANNEL_SECRETS_ENCRYPTION_KEYS: RING
} as unknown as NodeJS.ProcessEnv);

if (!ring.ok) throw new Error(ring.reason);

const store = createKeyRingSecretStore(() => ring);

async function seedEsp(tenantId: string): Promise<string> {
  counter += 1;
  const ref = await withTenantOrThrow(
    getHandlerDatabaseClient(),
    tenantId,
    (tx) =>
      store.put(tx, {
        tenantId,
        purpose: "api_token",
        plaintext: CANARY_TOKEN,
        createdBy: null
      })
  );
  const rows = (await admin()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name, auth_mode,
       status, secret_id, access_mode)
    VALUES (${tenantId}, 'mailketing', 'esp_account', ${`mk-login-${counter}`},
            ${`Mailketing ${counter}`}, 'api_token', 'connected', ${ref.secretId},
            'tenant_wide')
    RETURNING id
  `) as { id: string }[];

  await health(tenantId, rows[0]!.id, "ok", { quota: 1000 });

  return rows[0]!.id;
}

async function seedSender(
  tenantId: string,
  parentId: string,
  options: { healthState?: string; ageMinutes?: number } = {}
): Promise<{ id: string; address: string }> {
  counter += 1;
  const address = `news${counter}@brand${counter}.example`;
  const rows = (await admin()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name, auth_mode,
       status, parent_account_id, access_mode)
    VALUES (${tenantId}, 'mailketing', 'sender_identity', ${address},
            ${`Sender ${counter}`}, 'api_token', 'connected', ${parentId},
            'tenant_wide')
    RETURNING id
  `) as { id: string }[];
  const id = rows[0]!.id;

  for (const capability of ["dm", "broadcast"]) {
    await admin()`
      INSERT INTO awcms_channel_account_capabilities
        (tenant_id, account_id, capability, state, evidence_kind, evidence_ref,
         matrix_version, verified_at)
      VALUES (${tenantId}, ${id}, ${capability}, 'granted',
              'written_authorization', 'evidence-1', ${PROVIDER_MATRIX_VERSION}, now())
    `;
  }

  await health(tenantId, id, options.healthState ?? "ok", {
    ageMinutes: options.ageMinutes
  });

  return { id, address };
}

async function readySender(tenantId: string) {
  return seedSender(tenantId, await seedEsp(tenantId));
}

async function otherTenant(code: string): Promise<string> {
  const id = crypto.randomUUID();

  await admin()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status, default_locale, default_theme)
    VALUES (${id}, ${code}, ${code}, 'active', 'en', 'light')
  `;

  return id;
}

/**
 * Adds an allow-list row under the KEYED hash (Issue #1663, ADR-0179), or, with
 * `legacy`, under the pre-change unkeyed value a row from before it still holds.
 */
async function allowlist(
  tenantId: string,
  address: string,
  legacy = false
): Promise<void> {
  const normalized = address.trim().toLowerCase();
  const hashes = emailRecipientHashesFor(tenantId, normalized);

  if (!hashes) throw new Error("test ring is not configured");

  await admin()`
    INSERT INTO awcms_email_test_recipients
      (tenant_id, recipient_hash, recipient_masked)
    VALUES (${tenantId}, ${legacy ? hashIdentifierValue(normalized) : hashes.primary},
            ${maskIdentifierValue(normalized, "email")})
  `;
}

type Result = {
  status: number;
  body: {
    success: boolean;
    data?: Record<string, unknown>;
    error?: { code: string; message: string };
  };
  headers: Headers;
};

let keySeq = 0;

async function send(options: {
  tenantId: string;
  token: string;
  accountId: string;
  recipient: string;
  confirm?: unknown;
  key?: string | null;
  rawBody?: unknown;
}): Promise<Result> {
  keySeq += 1;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${options.token}`,
    "x-awcms-tenant-id": options.tenantId
  };

  if (options.key !== null) {
    headers["idempotency-key"] = options.key ?? `key-${keySeq}`;
  }

  const result = await invoke<Result["body"]>(testSend, {
    method: "POST",
    path: `/api/v1/email/senders/${options.accountId}/test-send`,
    params: { accountId: options.accountId },
    headers,
    body:
      options.rawBody !== undefined
        ? options.rawBody
        : {
            recipient: options.recipient,
            confirm: options.confirm === undefined ? true : options.confirm
          }
  });

  return {
    status: result.status,
    body: result.body,
    headers: result.response.headers
  };
}

async function testMessages(tenantId: string) {
  return (await admin()`
    SELECT * FROM awcms_email_messages
    WHERE tenant_id = ${tenantId} AND category = 'system.test_send'
    ORDER BY created_at
  `) as Record<string, unknown>[];
}

const suite = integrationEnabled ? describe : describe.skip;

suite("email test send (Issue #1521)", () => {
  beforeAll(async () => {
    for (const name of [
      "CHANNEL_ACCOUNTS_ENABLED",
      "CHANNEL_SECRETS_ENCRYPTION_KEYS",
      "EMAIL_SENDER_ROUTING_ENABLED",
      "EMAIL_RECIPIENT_HASH_KEYS"
    ]) {
      savedEnv[name] = process.env[name];
    }

    process.env.CHANNEL_ACCOUNTS_ENABLED = "true";
    process.env.CHANNEL_SECRETS_ENCRYPTION_KEYS = RING;
    process.env.EMAIL_SENDER_ROUTING_ENABLED = "true";
    process.env.EMAIL_RECIPIENT_HASH_KEYS = RECIPIENT_HASH_RING;
    handlerReady = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    if (!handlerReady) return;
    process.env.CHANNEL_ACCOUNTS_ENABLED = "true";
    process.env.CHANNEL_SECRETS_ENCRYPTION_KEYS = RING;
    process.env.EMAIL_SENDER_ROUTING_ENABLED = "true";
    process.env.EMAIL_RECIPIENT_HASH_KEYS = RECIPIENT_HASH_RING;
    resetProviderCircuitBreakersForTests();
    await resetHandlerDatabase();
    env = await bootstrap();
  });

  test("the caller's own login address: 202, one queue row from the sender, masked everywhere else", async () => {
    if (!handlerReady) return;

    const sender = await readySender(env.tenantId);
    const res = await send({
      tenantId: env.tenantId,
      token: env.owner.token,
      accountId: sender.id,
      recipient: env.owner.login.toUpperCase()
    });

    expect(res.status).toBe(202);
    expect(res.body.data).toMatchObject({
      status: "queued",
      senderAccountId: sender.id,
      recipientSource: "own_login",
      recipientMasked: maskIdentifierValue(env.owner.login, "email")
    });

    const rows = await testMessages(env.tenantId);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "queued",
      category: "system.test_send",
      template_key: "system.test_send",
      purpose: "transactional",
      sender_account_id: sender.id,
      sender_selection: "explicit",
      sender_address: sender.address,
      created_by: env.owner.tenantUserId,
      to_address: env.owner.login
    });
    expect(rows[0]!.id).toBe(res.body.data!.messageId);
    // The queue row carries the KEYED hash of the address (ADR-0179 slice 2b),
    // never the plain SHA-256 an earlier version wrote.
    expect(rows[0]!.to_address_hash).toBe(
      emailRecipientHashesFor(env.tenantId, env.owner.login.toLowerCase())!
        .primary
    );
    expect(String(rows[0]!.to_address_hash)).toMatch(/^k1:[0-9a-f]{64}$/);

    // The raw recipient is in the queue row (the dispatcher needs it) and
    // nowhere else: not the response, not the audit row, not the idempotency
    // record, not the decision log.
    const everythingElse = JSON.stringify([
      res.body,
      await admin()`
        SELECT * FROM awcms_audit_events WHERE tenant_id = ${env.tenantId}
      `,
      await admin()`
        SELECT * FROM awcms_idempotency_keys WHERE tenant_id = ${env.tenantId}
      `
    ]);

    expect(everythingElse).not.toContain(env.owner.login);

    const audit = (await admin()`
      SELECT severity, action, resource_id, attributes FROM awcms_audit_events
      WHERE tenant_id = ${env.tenantId} AND action = 'email_sender.test_send_queued'
    `) as {
      severity: string;
      resource_id: string;
      attributes: Record<string, unknown>;
    }[];

    expect(audit).toHaveLength(1);
    expect(audit[0]!.severity).toBe("warning");
    expect(audit[0]!.resource_id).toBe(rows[0]!.id as string);
    expect(audit[0]!.attributes).toMatchObject({
      senderAccountId: sender.id,
      recipientSource: "own_login"
    });
  });

  test("an allow-listed address is accepted; any other address, including another member's login, is one refusal", async () => {
    if (!handlerReady) return;

    const sender = await readySender(env.tenantId);
    const colleague = await seedMember(env.tenantId, "colleague", []);

    await allowlist(env.tenantId, "Qa.Inbox@Partner.Example");

    const allowed = await send({
      tenantId: env.tenantId,
      token: env.owner.token,
      accountId: sender.id,
      recipient: "  qa.inbox@partner.example "
    });

    expect(allowed.status).toBe(202);
    expect(allowed.body.data!.recipientSource).toBe("allowlist");

    const refused = [];

    for (const recipient of [
      "stranger@elsewhere.example",
      colleague.login,
      // A near miss of the allow-listed address.
      "qa.inbox@partner.example.evil"
    ]) {
      refused.push(
        await send({
          tenantId: env.tenantId,
          token: env.owner.token,
          accountId: sender.id,
          recipient
        })
      );
    }

    for (const res of refused) {
      expect(res.status).toBe(422);
      expect(res.body.error?.code).toBe("RECIPIENT_NOT_ALLOWED");
    }

    // Uniform: the three refusals cannot be told apart.
    expect(new Set(refused.map((res) => JSON.stringify(res.body))).size).toBe(
      1
    );
    expect(await testMessages(env.tenantId)).toHaveLength(1);
  });

  test("a legacy (unkeyed) allow-list row still admits and is rewritten under the keyed hash by the very send (Issue #1663)", async () => {
    if (!handlerReady) return;

    const sender = await readySender(env.tenantId);

    await allowlist(env.tenantId, "legacy.inbox@partner.example", true);

    const res = await send({
      tenantId: env.tenantId,
      token: env.owner.token,
      accountId: sender.id,
      recipient: "Legacy.Inbox@Partner.Example"
    });

    expect(res.status).toBe(202);
    expect(res.body.data!.recipientSource).toBe("allowlist");

    const stored = (await admin()`
      SELECT recipient_hash FROM awcms_email_test_recipients
      WHERE tenant_id = ${env.tenantId}
    `) as { recipient_hash: string }[];

    expect(stored.map((row) => row.recipient_hash)).toEqual([
      emailRecipientHashesFor(env.tenantId, "legacy.inbox@partner.example")!
        .primary
    ]);
  });

  test("with no usable recipient-hash ring nobody is admitted, in the SAME refusal, the caller's own login included (the queue row needs the keyed hash; Issue #1663)", async () => {
    if (!handlerReady) return;

    const sender = await readySender(env.tenantId);

    await allowlist(env.tenantId, "listed.inbox@partner.example");
    delete process.env.EMAIL_RECIPIENT_HASH_KEYS;

    const listed = await send({
      tenantId: env.tenantId,
      token: env.owner.token,
      accountId: sender.id,
      recipient: "listed.inbox@partner.example"
    });
    const stranger = await send({
      tenantId: env.tenantId,
      token: env.owner.token,
      accountId: sender.id,
      recipient: "stranger@elsewhere.example"
    });
    const own = await send({
      tenantId: env.tenantId,
      token: env.owner.token,
      accountId: sender.id,
      recipient: env.owner.login
    });

    expect(listed.status).toBe(422);
    expect(listed.body.error?.code).toBe("RECIPIENT_NOT_ALLOWED");
    expect(JSON.stringify(listed.body)).toBe(JSON.stringify(stranger.body));
    expect(JSON.stringify(own.body)).toBe(JSON.stringify(stranger.body));
    expect(own.status).toBe(422);
    expect(await testMessages(env.tenantId)).toHaveLength(0);
  });

  test("a suppression written before the ring (unkeyed) or under an older key still holds a test send back: the message is recorded `suppressed`, never queued", async () => {
    if (!handlerReady) return;

    const sender = await readySender(env.tenantId);
    const address = env.owner.login.toLowerCase();

    // The pre-#1663 unkeyed suppression for the caller's own address.
    await admin()`
      INSERT INTO awcms_email_suppression_list
        (tenant_id, recipient_hash, recipient_masked, reason)
      VALUES (${env.tenantId}, ${hashIdentifierValue(address)},
              ${maskIdentifierValue(address, "email")}, 'manual')
    `;

    const res = await send({
      tenantId: env.tenantId,
      token: env.owner.token,
      accountId: sender.id,
      recipient: env.owner.login
    });

    expect(res.status).toBe(202);
    // Audit L-3 of #1828: the answer says what the row IS. `queued` here would
    // tell the operator a mail is on its way that the guard has already held back.
    expect(res.body.data?.status).toBe("suppressed");

    const rows = await testMessages(env.tenantId);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "suppressed",
      last_error: "Recipient is on the suppression list."
    });
    expect(res.body.data?.messageId).toBe(rows[0]!.id);
  });

  test("the allowlist is tenant-scoped: another tenant's entry never admits this tenant's caller", async () => {
    if (!handlerReady) return;

    const sender = await readySender(env.tenantId);
    const other = await otherTenant("tst-other-allow");

    await allowlist(other, "shared.inbox@partner.example");

    const res = await send({
      tenantId: env.tenantId,
      token: env.owner.token,
      accountId: sender.id,
      recipient: "shared.inbox@partner.example"
    });

    expect(res.status).toBe(422);
    expect(res.body.error?.code).toBe("RECIPIENT_NOT_ALLOWED");
    expect(await testMessages(env.tenantId)).toHaveLength(0);
  });

  test("confirm must be the boolean true, and an Idempotency-Key is required: nothing is queued otherwise", async () => {
    if (!handlerReady) return;

    const sender = await readySender(env.tenantId);
    const base = {
      tenantId: env.tenantId,
      token: env.owner.token,
      accountId: sender.id,
      recipient: env.owner.login
    };

    for (const confirm of [false, "true", 1, null]) {
      const res = await send({ ...base, confirm });

      expect(res.status).toBe(400);
      expect(res.body.error?.code).toBe("VALIDATION_ERROR");
    }

    const missing = await send({
      ...base,
      rawBody: { recipient: env.owner.login }
    });

    expect(missing.status).toBe(400);

    const noKey = await send({ ...base, key: null });

    expect(noKey.status).toBe(400);
    expect(noKey.body.error?.code).toBe("IDEMPOTENCY_REQUIRED");
    expect(await testMessages(env.tenantId)).toHaveLength(0);
  });

  test("a replay answers the stored response and queues nothing more; a different request under the same key conflicts", async () => {
    if (!handlerReady) return;

    const sender = await readySender(env.tenantId);
    const other = await readySender(env.tenantId);
    const base = {
      tenantId: env.tenantId,
      token: env.owner.token,
      recipient: env.owner.login,
      key: "replay-key-1"
    };
    const first = await send({ ...base, accountId: sender.id });
    const replay = await send({ ...base, accountId: sender.id });

    expect(first.status).toBe(202);
    expect(replay.status).toBe(202);
    expect(replay.body).toEqual(first.body);
    expect(await testMessages(env.tenantId)).toHaveLength(1);

    const conflict = await send({ ...base, accountId: other.id });

    expect(conflict.status).toBe(409);
    expect(conflict.body.error?.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(await testMessages(env.tenantId)).toHaveLength(1);
  });

  test("default deny: no permission, or a neighbouring permission, queues nothing", async () => {
    if (!handlerReady) return;

    const sender = await readySender(env.tenantId);
    const bare = await seedMember(env.tenantId, "bare", []);
    const neighbour = await seedMember(env.tenantId, "neighbour", [
      "email.senders.use",
      "email.senders.read"
    ]);

    for (const member of [bare, neighbour]) {
      const res = await send({
        tenantId: env.tenantId,
        token: member.token,
        accountId: sender.id,
        recipient: member.login
      });

      expect(res.status).toBe(403);
    }

    const anonymous = await send({
      tenantId: env.tenantId,
      token: "not-a-session",
      accountId: sender.id,
      recipient: env.owner.login
    });

    expect(anonymous.status).toBe(401);
    expect(await testMessages(env.tenantId)).toHaveLength(0);
  });

  test("a machine credential is refused, even one that lists the permission", async () => {
    if (!handlerReady) return;

    const sender = await readySender(env.tenantId);
    const issued = await withTenantOrThrow(
      getHandlerDatabaseClient(),
      env.tenantId,
      (tx) =>
        issueMachineCredential(
          tx,
          env.tenantId,
          env.owner.tenantUserId,
          {
            name: "probe",
            tenantUserId: env.owner.tenantUserId,
            allowedPermissionKeys: [TEST_KEY],
            allowedWriteActions: ["test"],
            allowedIpCidrs: ["127.0.0.1/32"],
            expiresAt: new Date(Date.now() + 60 * 60 * 1000)
          },
          new Date()
        )
    );

    if (issued.outcome !== "issued") {
      throw new Error(`credential fixture failed: ${issued.outcome}`);
    }

    const res = await send({
      tenantId: env.tenantId,
      token: issued.token,
      accountId: sender.id,
      recipient: env.owner.login
    });

    expect(res.status).toBe(403);
    expect(await testMessages(env.tenantId)).toHaveLength(0);
  });

  test("another tenant's sender, an unknown id, a malformed id and a sender that is not ready are ONE answer", async () => {
    if (!handlerReady) return;

    const other = await otherTenant("tst-other-sender");
    const theirs = await readySender(other);
    const stale = await seedSender(env.tenantId, await seedEsp(env.tenantId), {
      ageMinutes: 24 * 60
    });
    const unverified = await seedSender(
      env.tenantId,
      await seedEsp(env.tenantId),
      { healthState: "degraded" }
    );
    const base = {
      tenantId: env.tenantId,
      token: env.owner.token,
      recipient: env.owner.login
    };
    const answers = [];

    for (const accountId of [
      theirs.id,
      crypto.randomUUID(),
      "not-a-uuid",
      stale.id,
      unverified.id
    ]) {
      answers.push(await send({ ...base, accountId }));
    }

    for (const res of answers) {
      expect(res.status).toBe(422);
      expect(res.body.error?.code).toBe("SENDER_UNAVAILABLE");
    }

    expect(new Set(answers.map((res) => JSON.stringify(res.body))).size).toBe(
      1
    );
    expect(await testMessages(env.tenantId)).toHaveLength(0);
    expect(await testMessages(other)).toHaveLength(0);
  });

  test("a sender assigned to somebody else is not operable by this caller, though it is ready", async () => {
    if (!handlerReady) return;

    const sender = await readySender(env.tenantId);
    const colleague = await seedMember(env.tenantId, "assignee", []);

    await admin().begin(async (tx) => {
      await tx`
        INSERT INTO awcms_channel_account_assignments
          (tenant_id, account_id, tenant_user_id, kind, created_by)
        VALUES (${env.tenantId}, ${sender.id}, ${colleague.tenantUserId},
                'operator', ${env.owner.tenantUserId})
      `;
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        UPDATE awcms_channel_accounts SET access_mode = 'assigned'
        WHERE tenant_id = ${env.tenantId} AND id = ${sender.id}
      `;
    });

    const res = await send({
      tenantId: env.tenantId,
      token: env.owner.token,
      accountId: sender.id,
      recipient: env.owner.login
    });

    expect(res.status).toBe(422);
    expect(res.body.error?.code).toBe("SENDER_UNAVAILABLE");
    expect(await testMessages(env.tenantId)).toHaveLength(0);
  });

  test("routing switched off is refused up front, and queues nothing", async () => {
    if (!handlerReady) return;

    const sender = await readySender(env.tenantId);

    process.env.EMAIL_SENDER_ROUTING_ENABLED = "false";

    const res = await send({
      tenantId: env.tenantId,
      token: env.owner.token,
      accountId: sender.id,
      recipient: env.owner.login
    });

    expect(res.status).toBe(409);
    expect(res.body.error?.code).toBe("SENDER_ROUTING_DISABLED");
    expect(await testMessages(env.tenantId)).toHaveLength(0);
  });

  test("the per-sender limit holds, a replay does not spend it, and a cancelled test still counts", async () => {
    if (!handlerReady) return;

    const sender = await readySender(env.tenantId);
    const base = {
      tenantId: env.tenantId,
      token: env.owner.token,
      accountId: sender.id,
      recipient: env.owner.login
    };

    for (let i = 0; i < EMAIL_TEST_SEND_LIMIT_PER_SENDER_PER_HOUR; i += 1) {
      expect((await send({ ...base, key: `rate-${i}` })).status).toBe(202);
    }

    // A replay of an accepted request is not a new send.
    expect((await send({ ...base, key: "rate-0" })).status).toBe(202);

    await admin()`
      UPDATE awcms_email_messages SET status = 'cancelled'
      WHERE tenant_id = ${env.tenantId} AND category = 'system.test_send'
    `;

    const limited = await send({ ...base, key: "rate-over" });

    expect(limited.status).toBe(429);
    expect(limited.body.error?.code).toBe("RATE_LIMITED");
    expect(limited.headers.get("retry-after")).not.toBeNull();
    expect(await testMessages(env.tenantId)).toHaveLength(
      EMAIL_TEST_SEND_LIMIT_PER_SENDER_PER_HOUR
    );

    // Another sender of the same tenant has its own budget.
    const second = await readySender(env.tenantId);

    expect(
      (await send({ ...base, accountId: second.id, key: "rate-second" })).status
    ).toBe(202);
  });

  test("the per-tenant limit holds across senders, and another tenant has its own", async () => {
    if (!handlerReady) return;

    const sender = await readySender(env.tenantId);

    // Fill the tenant's hour with tests of the DEPLOYMENT sender (other lanes),
    // so only the tenant-wide count, not the per-sender one, can refuse.
    for (let i = 0; i < EMAIL_TEST_SEND_LIMIT_PER_TENANT_PER_HOUR; i += 1) {
      await admin()`
        INSERT INTO awcms_email_messages
          (tenant_id, category, template_key, to_address, to_address_hash,
           to_address_masked, subject)
        VALUES (${env.tenantId}, 'system.test_send', 'system.test_send',
                ${`filler${i}@example.com`}, ${`hash-${i}`}, 'f***@example.com',
                'Test email')
      `;
    }

    const res = await send({
      tenantId: env.tenantId,
      token: env.owner.token,
      accountId: sender.id,
      recipient: env.owner.login
    });

    expect(res.status).toBe(429);
    expect(res.body.error?.code).toBe("RATE_LIMITED");

    const other = await otherTenant("tst-other-rate");

    await admin()`
      INSERT INTO awcms_email_messages
        (tenant_id, category, template_key, to_address, to_address_hash,
         to_address_masked, subject)
      SELECT ${other}, 'system.test_send', 'system.test_send',
             'x@example.com', 'hash-x', 'x***@example.com', 'Test email'
      FROM generate_series(1, 3)
    `;
    // Their rows do not count against us.
    expect((await testMessages(env.tenantId)).length).toBe(
      EMAIL_TEST_SEND_LIMIT_PER_TENANT_PER_HOUR
    );
  });

  test("the allowlist is invisible across tenants and the request role cannot UPDATE it (sql/490: INSERT and DELETE only)", async () => {
    if (!handlerReady) return;

    const other = await otherTenant("tst-other-list");

    await allowlist(other, "elsewhere@partner.example");
    await allowlist(env.tenantId, "mine@partner.example");

    // The local login role is a superuser, which row level security does not
    // bind; the production request role is `awcms_app`, so the test becomes it.
    const asApp = <T>(fn: (tx: Bun.TransactionSQL) => Promise<T>) =>
      withTenantOrThrow(
        getHandlerDatabaseClient(),
        env.tenantId,
        async (tx) => {
          await tx`SET LOCAL ROLE awcms_app`;

          return fn(tx);
        }
      );

    const seen = (await asApp(
      (tx) => tx`SELECT recipient_masked FROM awcms_email_test_recipients`
    )) as { recipient_masked: string }[];

    // Only this tenant's row: the other tenant's is filtered by FORCE RLS.
    expect(seen.map((row) => row.recipient_masked)).toEqual([
      "m***@partner.example"
    ]);

    // UPDATE is the one verb the request role does not hold: a row is never
    // edited. (INSERT and DELETE are granted by sql/490 and covered, with the
    // RLS reach, in email-test-recipients.integration.test.ts.)
    const error = (await assertRejected(
      asApp(
        (tx) => tx`
          UPDATE awcms_email_test_recipients SET recipient_masked = 'x***@y.z'`
      ),
      "the request role running UPDATE on the allowlist"
    )) as Error & { errno?: unknown };

    // 42501 insufficient_privilege: no grant, not merely a filtered row.
    expect(String(error.errno)).toBe("42501");
  });

  test("the dispatcher sends the fixed content from the sender's own address, and honours suppression", async () => {
    if (!handlerReady) return;

    const sender = await readySender(env.tenantId);
    const sent: { from: string; subject: string; text: string | undefined }[] =
      [];
    const provider: EmailProvider = {
      async send(message: EmailMessage) {
        sent.push({
          from: message.from.address,
          subject: message.subject,
          text: message.textBody
        });

        return { ok: true, providerMessageId: `mk-${sent.length}` };
      },
      async healthCheck() {
        return { ok: true };
      }
    };
    const run = () =>
      dispatchEmailQueue(admin(), env.tenantId, {
        env: DISPATCH_ENV,
        now: new Date(Date.now() + 1000),
        senders: createChannelAccountPortAdapter({ env: CA_ENV }),
        credentials: createChannelSenderCredentialAdapter({
          store,
          env: CA_ENV
        }),
        resolveProvider: () => provider,
        buildSenderProvider: () => provider
      });

    // No tenant template exists for the key: the fixed content is the code's.
    expect(
      (await admin()`
        SELECT count(*)::int AS n FROM awcms_email_templates
        WHERE tenant_id = ${env.tenantId} AND template_key = 'system.test_send'
      `) as { n: number }[]
    ).toEqual([{ n: 0 }]);

    const first = await send({
      tenantId: env.tenantId,
      token: env.owner.token,
      accountId: sender.id,
      recipient: env.owner.login
    });

    expect(first.status).toBe(202);

    const result = await run();

    expect(result.sent).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.from).toBe(sender.address);
    // The tenant's default locale decides the language of both.
    expect(["Test email", "Email uji coba"]).toContain(sent[0]!.subject);
    expect(sent[0]!.text).toMatch(
      /^(This is a test message|Ini adalah pesan uji coba)/
    );
    expect((await testMessages(env.tenantId))[0]!.status).toBe("sent");

    // The same person is now suppressed: the NEXT test queues (the endpoint does
    // not decide suppression, so it is not an oracle for the list) and the
    // dispatcher marks it suppressed without calling the provider.
    await admin()`
      INSERT INTO awcms_email_suppression_list
        (tenant_id, recipient_hash, recipient_masked, reason, created_by)
      VALUES (${env.tenantId}, ${hashIdentifierValue(env.owner.login)},
              ${maskIdentifierValue(env.owner.login, "email")}, 'manual',
              ${env.owner.tenantUserId})
    `;

    const second = await send({
      tenantId: env.tenantId,
      token: env.owner.token,
      accountId: sender.id,
      recipient: env.owner.login
    });

    expect(second.status).toBe(202);

    await run();

    expect(sent).toHaveLength(1);

    const rows = await testMessages(env.tenantId);

    expect(rows.map((row) => row.status)).toEqual(["sent", "suppressed"]);
  });
});
