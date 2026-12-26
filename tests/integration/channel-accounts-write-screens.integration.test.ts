/**
 * What the channel-account WRITE forms of the detail screen offer a caller,
 * against a real PostgreSQL and the real `loadAdminScreen` chokepoint
 * (Issue #1154, ADR-0148 UP-08): `resolveAccountWriteAccess`.
 *
 *   * the people panel is loaded ONLY for a holder of `assignments.assign` who
 *     can see the account (the people list carries names); a plain reader gets
 *     `null`, and so does a revoked account;
 *   * the capability form is offered only to an `owner` of THIS account who
 *     holds `capabilities.configure`: the permission alone, or a `viewer`
 *     assignment, is not enough (the endpoint's own rule);
 *   * the picker offers the shared eligibility rule: an active person holding
 *     `accounts.read` tenant-wide; a person without it, and a person already
 *     assigned, are absent; for a scope-confined account a person who does not
 *     cover the scope is absent;
 *   * an assigned person with no profile still shows (so the row can be
 *     removed), with no name.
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
import { loadAdminScreen } from "../../src/lib/auth/admin-screen";
import type { SsrContext } from "../../src/lib/auth/ssr-session";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { linkIdentityToPrincipal } from "../../src/modules/identity-access/application/principal-store";
import { resolveAccountDetailAccess } from "../../src/modules/channel-accounts/application/account-screen-access";
import {
  resolveAccountWriteAccess,
  type AccountWriteAccess
} from "../../src/modules/channel-accounts/application/account-write-screen";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";

const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const RING = `k1:${Buffer.from(
  Array.from({ length: 32 }, (_, i) => (i * 11 + 9) % 251)
).toString("base64")}`;

/** Stored where a login credential would be: not a hash anything verifies, so the fixture person can never log in. */
const UNUSABLE_LOGIN_MARKER = "fixture-no-login";

const READ = "channel_accounts.accounts.read";
const ASSIGN = "channel_accounts.assignments.assign";
const CONFIGURE = "channel_accounts.capabilities.configure";

type Env = {
  tenantId: string;
  ownerSessionHash: string;
  ownerTenantUserId: string;
};

let env: Env;
let userCounter = 0;
let accountCounter = 0;
let handlerReady = false;
const savedEnv: Record<string, string | undefined> = {};
const admin = () => getHandlerAdminSql();

async function bootstrap(): Promise<Env> {
  const loginIdentifier = "scr-owner@example.com";
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "Screen Co",
      tenantCode: "scr-co",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: loginIdentifier,
      ownerPassword: OWNER_PASSWORD,
      ownerDisplayName: "Owner"
    }
  });

  expect(setup.status).toBe(200);

  const tenantId = setup.body.data.tenantId;
  const owner = (await admin()`
    SELECT tu.id, tu.identity_id
    FROM awcms_tenant_users tu
    WHERE tu.tenant_id = ${tenantId} LIMIT 1
  `) as { id: string; identity_id: string }[];

  return {
    tenantId,
    ownerSessionHash: await insertSession(tenantId, owner[0]!.identity_id),
    ownerTenantUserId: owner[0]!.id
  };
}

/**
 * Opens a live session for an identity and returns ONLY its stored hash, which
 * is all the screen under test needs (`ssr.tokenHash`). The opaque value that
 * hashes to it is generated, used and dropped in here: it is never returned, so
 * nothing a fixture hands back can flow into the hash function.
 */
async function insertSession(
  tenantId: string,
  identityId: string
): Promise<string> {
  const opaque = generateSessionToken();
  const stored = hashSessionToken(opaque);

  await admin()`
    INSERT INTO awcms_sessions
      (tenant_id, identity_id, token_hash, expires_at, assurance_level,
       last_authenticated_at)
    VALUES (${tenantId}, ${identityId}, ${stored},
            now() + interval '8 hours', 'aal1', now())
  `;

  return stored;
}

/** A person with exactly `permissionKeys` and, optionally, an enrolled TOTP factor. */
async function seedUser(
  tenantId: string,
  label: string,
  permissionKeys: readonly string[],
  options: { enrolled?: boolean } = {}
): Promise<{ sessionHash: string; tenantUserId: string }> {
  userCounter += 1;
  const sql = admin();
  const tag = `${label}-${userCounter}`;
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`User ${tag}`})
    RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`${tag}@example.com`}, ${UNUSABLE_LOGIN_MARKER})
    RETURNING id
  `) as { id: string }[];
  const tenantUser = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id})
    RETURNING id
  `) as { id: string }[];

  if (options.enrolled) {
    const principalId = await linkIdentityToPrincipal(
      sql,
      identity[0]!.id,
      `${tag}@example.com`
    );

    await sql`
      INSERT INTO awcms_principal_mfa_factors
        (principal_id, factor_type, secret_ciphertext, status, last_used_step,
         activated_at)
      VALUES (${principalId}, 'totp', 'ciphertext-not-read', 'active', -1, now())
    `;
  }

  const sessionHash = await insertSession(tenantId, identity[0]!.id);

  const role = (await sql`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${tenantId}, ${`role-${tag}`}, ${`Role ${tag}`})
    RETURNING id
  `) as { id: string }[];

  for (const key of permissionKeys) {
    const [moduleKey, activityCode, action] = key.split(".");
    const permission = (await sql`
      SELECT id FROM awcms_permissions
      WHERE module_key = ${moduleKey!} AND activity_code = ${activityCode!}
        AND action = ${action!}
    `) as { id: string }[];

    if (!permission[0])
      throw new Error(`fixture: ${key} is not in the catalogue`);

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
      reason: "screen access fixture"
    })
  );

  return { sessionHash, tenantUserId: tenantUser[0]!.id };
}

async function seedOffice(code: string): Promise<string> {
  const rows = (await admin()`
    INSERT INTO awcms_offices (tenant_id, office_code, office_name)
    VALUES (${env.tenantId}, ${code}, ${`Office ${code}`})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function holdScope(tenantUserId: string, officeId: string) {
  await admin()`
    INSERT INTO awcms_business_scope_assignments
      (tenant_id, tenant_user_id, scope_type, scope_id, granted_by_tenant_user_id)
    VALUES (${env.tenantId}, ${tenantUserId}, 'office', ${officeId},
            ${env.ownerTenantUserId})
  `;
}

async function seedDevice(
  options: {
    status?: string;
    officeId?: string;
    accessMode?: "assigned" | "tenant_wide";
  } = {}
): Promise<string> {
  accountCounter += 1;
  const rows = (await admin()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name, auth_mode,
       status, business_scope_type, business_scope_id, access_mode)
    VALUES (${env.tenantId}, 'starsender', 'device', ${`DEV-${accountCounter}`},
            ${`Device ${accountCounter}`}, 'device_key',
            ${options.status ?? "pending"},
            ${options.officeId ? "office" : null}, ${options.officeId ?? null},
            ${options.accessMode ?? "tenant_wide"})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function assign(accountId: string, tenantUserId: string, kind: string) {
  await admin()`
    INSERT INTO awcms_channel_account_assignments
      (tenant_id, account_id, tenant_user_id, kind, created_by)
    VALUES (${env.tenantId}, ${accountId}, ${tenantUserId}, ${kind},
            ${env.ownerTenantUserId})
  `;
}

/** Runs ONE screen the way `[id].astro` does: the real chokepoint, one transaction. */
async function screenFor<T>(
  sessionHash: string,
  decide: (input: {
    context: Parameters<typeof resolveAccountWriteAccess>[0];
    can: Parameters<typeof resolveAccountWriteAccess>[2];
  }) => Promise<T>
): Promise<T | "denied" | "error"> {
  const tenantId = env.tenantId;
  const outcome = await loadAdminScreen({
    ssr: { tenantId, tokenHash: sessionHash } as unknown as SsrContext,
    sql: getHandlerDatabaseClient(),
    workClass: "interactive",
    authorize: {
      moduleKey: "channel_accounts",
      activityCode: "accounts",
      action: "read"
    },
    load: async ({ tx, auth, can }) =>
      decide({
        context: {
          tx,
          tenantId,
          tokenHash: sessionHash,
          auth,
          now: new Date(),
          request: new Request("http://localhost/admin/channel-accounts"),
          clientAddress: "127.0.0.1"
        },
        can
      }),
    onError: () => {}
  });

  return outcome.state === "allowed" ? outcome.data : outcome.state;
}

async function writeFor(sessionHash: string, accountId: string) {
  return screenFor<AccountWriteAccess | "invisible">(
    sessionHash,
    async ({ context, can }) => {
      const detail = await resolveAccountDetailAccess(
        context,
        accountId,
        can,
        {}
      );

      if (!detail.visible) return "invisible";

      return resolveAccountWriteAccess(context, detail.account, can, {});
    }
  );
}

const suite = integrationEnabled ? describe : describe.skip;

suite("channel-account write-form access (Issue #1154)", () => {
  beforeAll(async () => {
    for (const name of [
      "CHANNEL_ACCOUNTS_ENABLED",
      "CHANNEL_SECRETS_ENCRYPTION_KEYS"
    ]) {
      savedEnv[name] = process.env[name];
    }

    process.env.CHANNEL_ACCOUNTS_ENABLED = "true";
    process.env.CHANNEL_SECRETS_ENCRYPTION_KEYS = RING;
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
    await resetHandlerDatabase();
    env = await bootstrap();
  });

  test("the people panel is only for a holder of assignments.assign; a plain reader gets none", async () => {
    if (!handlerReady) return;

    const id = await seedDevice({ accessMode: "tenant_wide" });
    const assigner = await seedUser(env.tenantId, "assigner", [READ, ASSIGN]);
    const reader = await seedUser(env.tenantId, "reader", [READ]);

    const forAssigner = await writeFor(assigner.sessionHash, id);
    const forReader = await writeFor(reader.sessionHash, id);

    expect(forAssigner).toMatchObject({
      assignment: { accessMode: "tenant_wide" },
      canConfigureCapabilities: false
    });
    expect(forReader).toEqual({
      assignment: null,
      canConfigureCapabilities: false
    });
  });

  test("a revoked account takes no new people and no new evidence", async () => {
    if (!handlerReady) return;

    const id = await seedDevice({
      status: "revoked",
      accessMode: "tenant_wide"
    });
    const person = await seedUser(env.tenantId, "both", [
      READ,
      ASSIGN,
      CONFIGURE
    ]);

    await assign(id, person.tenantUserId, "owner");

    expect(await writeFor(person.sessionHash, id)).toEqual({
      assignment: null,
      canConfigureCapabilities: false
    });
  });

  test("the capability form needs owner of THIS account, not the permission alone", async () => {
    if (!handlerReady) return;

    // `assigned`: the mode in which the per-account kind is consulted at all.
    // On a `tenant_wide` account "the permission alone decides" (README,
    // "Access mode"), for the endpoint and therefore for the screen too: see
    // the next test.
    const id = await seedDevice({ accessMode: "assigned" });
    const owner = await seedUser(env.tenantId, "cap-owner", [READ, CONFIGURE]);
    const viewer = await seedUser(env.tenantId, "cap-viewer", [
      READ,
      CONFIGURE
    ]);
    const bystander = await seedUser(env.tenantId, "cap-by", [READ, CONFIGURE]);
    const keyless = await seedUser(env.tenantId, "cap-keyless", [READ]);

    await assign(id, owner.tenantUserId, "owner");
    await assign(id, viewer.tenantUserId, "viewer");
    await assign(id, keyless.tenantUserId, "owner");

    expect(await writeFor(owner.sessionHash, id)).toMatchObject({
      canConfigureCapabilities: true
    });
    expect(await writeFor(viewer.sessionHash, id)).toMatchObject({
      canConfigureCapabilities: false
    });
    // Holds the permission but is no assignee of an `assigned` account: the
    // account itself is invisible to them, so no write form is reached at all.
    expect(await writeFor(bystander.sessionHash, id)).toBe("invisible");
    // Owner of the account without the permission: no form either.
    expect(await writeFor(keyless.sessionHash, id)).toMatchObject({
      canConfigureCapabilities: false
    });
  });

  test("on a tenant_wide account the permission alone decides: the screen is exactly as generous as the endpoint, no more", async () => {
    if (!handlerReady) return;

    const id = await seedDevice({ accessMode: "tenant_wide" });
    const viewer = await seedUser(env.tenantId, "wide-viewer", [
      READ,
      CONFIGURE
    ]);
    const keyless = await seedUser(env.tenantId, "wide-keyless", [READ]);

    await assign(id, viewer.tenantUserId, "viewer");
    await assign(id, keyless.tenantUserId, "owner");

    // `loadAuthorizedAccount` (the endpoint's own gate) lets a tenant_wide
    // account through whatever the assignment kind; the form follows it.
    expect(await writeFor(viewer.sessionHash, id)).toMatchObject({
      canConfigureCapabilities: true
    });
    // Still never without the permission, owner of the account or not.
    expect(await writeFor(keyless.sessionHash, id)).toMatchObject({
      canConfigureCapabilities: false
    });
  });

  test("the picker is the eligibility rule: readers only, minus the people already assigned", async () => {
    if (!handlerReady) return;

    const id = await seedDevice({ accessMode: "assigned" });
    const assigner = await seedUser(env.tenantId, "pick-assigner", [
      READ,
      ASSIGN
    ]);
    const eligible = await seedUser(env.tenantId, "pick-eligible", [READ]);
    const assignedAlready = await seedUser(env.tenantId, "pick-assigned", [
      READ
    ]);
    const cannotRead = await seedUser(env.tenantId, "pick-noread", [ASSIGN]);

    await assign(id, assigner.tenantUserId, "owner");
    await assign(id, assignedAlready.tenantUserId, "operator");

    const result = await writeFor(assigner.sessionHash, id);

    expect(result).not.toBe("invisible");

    const panel = (result as AccountWriteAccess).assignment!;
    const candidateIds = panel.candidates.map((person) => person.tenantUserId);

    expect(candidateIds).toContain(eligible.tenantUserId);
    expect(candidateIds).not.toContain(assignedAlready.tenantUserId);
    expect(candidateIds).not.toContain(cannotRead.tenantUserId);
    expect(panel.assignees.map((row) => row.tenantUserId).sort()).toEqual(
      [assigner.tenantUserId, assignedAlready.tenantUserId].sort()
    );
    expect(panel.assignees.every((row) => row.displayName !== null)).toBe(true);
    expect(panel.accessMode).toBe("assigned");
  });

  test("a scope-confined account offers only people who cover its scope", async () => {
    if (!handlerReady) return;

    const office = await seedOffice("write-a");
    const other = await seedOffice("write-b");
    const id = await seedDevice({ officeId: office, accessMode: "assigned" });
    const assigner = await seedUser(env.tenantId, "scope-assigner", [
      READ,
      ASSIGN
    ]);
    const inScope = await seedUser(env.tenantId, "scope-in", [READ]);
    const elsewhere = await seedUser(env.tenantId, "scope-else", [READ]);
    const tenantWide = await seedUser(env.tenantId, "scope-wide", [READ]);

    await assign(id, assigner.tenantUserId, "owner");
    // The assigner must cover the scope too: a scope-confined account is
    // invisible (404) to anyone who does not, assignment or not.
    await holdScope(assigner.tenantUserId, office);
    await holdScope(inScope.tenantUserId, office);
    await holdScope(elsewhere.tenantUserId, other);

    const result = await writeFor(assigner.sessionHash, id);
    const panel = (result as AccountWriteAccess).assignment!;
    const candidateIds = panel.candidates.map((person) => person.tenantUserId);

    expect(candidateIds).toContain(inScope.tenantUserId);
    expect(candidateIds).toContain(tenantWide.tenantUserId);
    expect(candidateIds).not.toContain(elsewhere.tenantUserId);
  });

  test("an assignee whose profile is gone still shows, with no name, so the row can be removed", async () => {
    if (!handlerReady) return;

    const id = await seedDevice({ accessMode: "assigned" });
    const assigner = await seedUser(env.tenantId, "ghost-assigner", [
      READ,
      ASSIGN
    ]);
    const ghost = await seedUser(env.tenantId, "ghost", [READ]);

    await assign(id, assigner.tenantUserId, "owner");
    await assign(id, ghost.tenantUserId, "viewer");
    await admin()`
      UPDATE awcms_profiles SET deleted_at = now()
      WHERE tenant_id = ${env.tenantId}
        AND id = (SELECT i.profile_id FROM awcms_tenant_users u
                  JOIN awcms_identities i ON i.id = u.identity_id
                  WHERE u.id = ${ghost.tenantUserId})
    `;

    const panel = (
      (await writeFor(assigner.sessionHash, id)) as AccountWriteAccess
    ).assignment!;
    const row = panel.assignees.find(
      (item) => item.tenantUserId === ghost.tenantUserId
    );

    expect(row).toBeDefined();
    expect(row!.displayName).toBeNull();
  });
});
