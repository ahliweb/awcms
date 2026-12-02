/**
 * The `/admin/social-publishing` screens' loaders against a real PostgreSQL with
 * real sessions (Issue #1634, ADR-0157, ADR-0149).
 *
 * The loaders are run through the REAL `loadAdminScreen` chokepoint, the way the
 * pages run them, so the properties pinned here are the ones a source-text match
 * cannot see:
 *
 * - tenant isolation: a viewer of tenant A never gets tenant B's publication,
 *   and a foreign id is the SAME "not found" as an unknown id;
 * - default-deny: a viewer with no permission is "denied" BEFORE the deployment
 *   switch is read (no oracle), with the switch on and off;
 * - the deployment switch off: every loader answers `enabled: false`, never an
 *   error, and the entry links still follow the viewer's own permissions;
 * - each control flag follows the permission of the endpoint behind that
 *   control, and only that one;
 * - an account is NAMED only to a viewer `channel_accounts` lets see it: an
 *   assigned account the viewer is not assigned to is absent from the labels
 *   and from the compose form, while an administrator sees it;
 * - the state filter is pushed to SQL.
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
import { loadAdminScreen } from "../../src/lib/auth/admin-screen";
import type { SsrContext } from "../../src/lib/auth/ssr-session";
import { hashSessionToken } from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import {
  loadCompose,
  loadPublicationDetail,
  loadPublications,
  loadRules,
  type PublishingCan,
  type PublishingGuard,
  type PublishingScreenContext
} from "../../src/modules/social-publishing/application/screen-loaders";
import {
  registerSocialPublishAdapter,
  resetSocialPublishAdaptersForTests
} from "../../src/modules/social-publishing/infrastructure/social-adapter-registry";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import {
  FULL_CAPABILITIES,
  createFakeSocialAdapter
} from "../support/fake-social-publish-adapter";

setDefaultTimeout(60_000);

const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const G = (
  activityCode: string,
  action: PublishingGuard["action"]
): PublishingGuard => ({
  moduleKey: "social_publishing",
  activityCode,
  action
});
const GUARD = {
  read: G("publications", "read"),
  publish: G("publications", "publish"),
  approve: G("publications", "approve"),
  cancel: G("publications", "cancel"),
  schedule: G("publications", "schedule"),
  retry: G("jobs", "retry"),
  rulesRead: G("rules", "read"),
  rulesConfigure: G("rules", "configure"),
  settingsConfigure: G("settings", "configure")
};
const KEY = (guard: PublishingGuard) =>
  `social_publishing.${guard.activityCode}.${guard.action}`;
const READ = KEY(GUARD.read);
const RULES_READ = KEY(GUARD.rulesRead);

let tenantId = "";
let tenantB = "";
let counter = 0;
let externalSeq = 9_000_000;
let savedEnv: Record<string, string | undefined> = {};
const admin = () => getHandlerAdminSql();
const fb = createFakeSocialAdapter("facebook", FULL_CAPABILITIES);

async function bootstrap(): Promise<{ ownerToken: string }> {
  const loginIdentifier = "sp-screen-owner@example.com";
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "SP Screens Co",
      tenantCode: "sp-screens",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: loginIdentifier,
      ownerPassword: OWNER_PASSWORD,
      ownerDisplayName: "Owner"
    }
  });

  expect(setup.status).toBe(200);
  tenantId = setup.body.data.tenantId;

  const login = await invoke<{ data: { token: string } }>(authLogin, {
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

  return { ownerToken: login.body.data.token };
}

async function seedUser(
  tenant: string,
  label: string,
  permissionKeys: readonly string[]
): Promise<{ token: string; tenantUserId: string }> {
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
  const token = `sps-${tag}-${Math.random().toString(36).slice(2)}`;

  await sql`
    INSERT INTO awcms_sessions
      (tenant_id, identity_id, token_hash, expires_at, assurance_level,
       last_authenticated_at)
    VALUES (${tenant}, ${identity[0]!.id}, ${hashSessionToken(token)},
            now() + interval '8 hours', 'aal1', now())
  `;

  if (permissionKeys.length > 0) {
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
        reason: "social publishing screens fixture"
      })
    );
  }

  return { token, tenantUserId: tenantUser[0]!.id };
}

/** A connected account; `assigned` makes it invisible to anyone not assigned (and not an administrator). */
async function seedAccount(
  tenant: string,
  name: string,
  mode: "tenant_wide" | "assigned" = "tenant_wide",
  provider = "facebook"
): Promise<string> {
  const externalId = String((externalSeq += 1));
  const account = (await admin()`
    INSERT INTO awcms_channel_accounts
      (tenant_id, provider, account_kind, external_id, display_name,
       auth_mode, status, access_mode)
    VALUES (${tenant}, ${provider}, 'page', ${externalId}, ${name},
            'oauth2', 'connected', ${mode})
    RETURNING id
  `) as { id: string }[];

  return account[0]!.id;
}

async function seedPublication(
  tenant: string,
  title: string,
  options: { state?: string; accounts?: string[]; createdBy?: string } = {}
): Promise<string> {
  const state = options.state ?? "pending_approval";
  // A job may only be added to a LIVE publication, so a cancelled one is
  // created waiting, given its jobs, and cancelled afterwards.
  const cancelled = state === "cancelled";
  const rows = (await admin()`
    INSERT INTO awcms_social_publications
      (tenant_id, source_kind, trigger_event, state, title, caption,
       content_hash, approval_required, created_by, cancelled_at,
       media_object_id, media_snapshot)
    VALUES (${tenant}, 'manual', 'manual_editor_action',
            ${cancelled ? "pending_approval" : state}, ${title},
            ${`Caption of ${title}`}, ${"a".repeat(64)}, true,
            ${options.createdBy ?? null}, NULL, NULL, NULL)
    RETURNING id
  `) as { id: string }[];
  const id = rows[0]!.id;

  for (const account of options.accounts ?? []) {
    counter += 1;
    await admin()`
      INSERT INTO awcms_social_publish_jobs
        (tenant_id, publication_id, channel_account_id, provider, account_kind,
         variant, idempotency_key)
      VALUES (${tenant}, ${id}, ${account}, 'facebook', 'page', 'text',
              ${counter.toString(16).padStart(64, "0")})
    `;
  }

  if (cancelled) {
    await admin()`
      UPDATE awcms_social_publications
      SET state = 'cancelled', cancelled_at = now()
      WHERE id = ${id}
    `;
  }

  return id;
}

/** Runs one loader the way a page does: the real chokepoint, one transaction, the viewer's real session. */
async function screen<T>(
  token: string,
  entry: PublishingGuard,
  run: (input: {
    context: PublishingScreenContext;
    can: PublishingCan;
  }) => Promise<T>,
  tenant = tenantId
): Promise<T | "denied" | "error"> {
  const tokenHash = hashSessionToken(token);
  const outcome = await loadAdminScreen({
    ssr: { tenantId: tenant, tokenHash } as unknown as SsrContext,
    sql: getHandlerDatabaseClient(),
    workClass: "interactive",
    authorize: entry,
    load: ({ tx, auth, can }) =>
      run({
        context: {
          tx,
          tenantId: tenant,
          tokenHash,
          auth,
          now: new Date(),
          request: new Request("http://localhost/admin/social-publishing"),
          clientAddress: "127.0.0.1"
        },
        can
      }),
    onError: () => {}
  });

  return outcome.state === "allowed" ? outcome.data : outcome.state;
}

const list = (
  token: string,
  state: Parameters<typeof loadPublications>[0]["state"] = null,
  tenant = tenantId
) =>
  screen(
    token,
    GUARD.read,
    ({ context, can }) =>
      loadPublications({
        context,
        state,
        publishGuard: GUARD.publish,
        rulesReadGuard: GUARD.rulesRead,
        can
      }),
    tenant
  );

const detailOf = (token: string, id: string | null, tenant = tenantId) =>
  screen(
    token,
    GUARD.read,
    ({ context, can }) =>
      loadPublicationDetail({
        context,
        publicationId: id,
        readGuard: GUARD.read,
        approveGuard: GUARD.approve,
        cancelGuard: GUARD.cancel,
        scheduleGuard: GUARD.schedule,
        retryGuard: GUARD.retry,
        can
      }),
    tenant
  );

const composeOf = (token: string, tenant = tenantId) =>
  screen(
    token,
    GUARD.publish,
    ({ context }) => loadCompose({ context, publishGuard: GUARD.publish }),
    tenant
  );

const rulesOf = (token: string, tenant = tenantId) =>
  screen(
    token,
    GUARD.rulesRead,
    ({ context, can }) =>
      loadRules({
        context,
        readGuard: GUARD.rulesRead,
        configureRulesGuard: GUARD.rulesConfigure,
        configureSettingsGuard: GUARD.settingsConfigure,
        can
      }),
    tenant
  );

const ids = (data: unknown) =>
  (data as { publications: { id: string }[] }).publications.map((p) => p.id);

const suite = integrationEnabled ? describe : describe.skip;
let handlerReady = false;

suite("social_publishing screens (#1634, ADR-0157)", () => {
  let ownerToken = "";

  beforeAll(async () => {
    savedEnv = {
      SOCIAL_PUBLISHING_ENABLED: process.env.SOCIAL_PUBLISHING_ENABLED,
      CHANNEL_ACCOUNTS_ENABLED: process.env.CHANNEL_ACCOUNTS_ENABLED
    };
    handlerReady = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    resetSocialPublishAdaptersForTests();

    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    expect(handlerReady, "the handler database must be available").toBe(true);
    process.env.SOCIAL_PUBLISHING_ENABLED = "true";
    process.env.CHANNEL_ACCOUNTS_ENABLED = "true";
    resetSocialPublishAdaptersForTests();
    registerSocialPublishAdapter(fb);
    await resetHandlerDatabase();
    ({ ownerToken } = await bootstrap());
    tenantB = crypto.randomUUID();
    await admin()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${tenantB}, 'sp-screens-b', 'SP Screens B')
    `;
  });

  test("default-deny comes BEFORE the deployment switch, with it on and off", async () => {
    const nobody = await seedUser(tenantId, "nobody", []);

    for (const enabled of ["true", "false"]) {
      process.env.SOCIAL_PUBLISHING_ENABLED = enabled;

      expect(await list(nobody.token)).toBe("denied");
      expect(await detailOf(nobody.token, crypto.randomUUID())).toBe("denied");
      expect(await composeOf(nobody.token)).toBe("denied");
      expect(await rulesOf(nobody.token)).toBe("denied");
    }

    // Holding one key opens exactly that screen, not its neighbours.
    const reader = await seedUser(tenantId, "reader", [READ]);

    expect(await list(reader.token)).not.toBe("denied");
    expect(await composeOf(reader.token)).toBe("denied");
    expect(await rulesOf(reader.token)).toBe("denied");
  });

  test("with the deployment switch off every loader says so and lists nothing, and the entry links still follow the viewer's own permissions", async () => {
    const reader = await seedUser(tenantId, "reader", [READ, RULES_READ]);
    const publisher = await seedUser(tenantId, "publisher", [
      READ,
      KEY(GUARD.publish)
    ]);

    await seedPublication(tenantId, "Hidden while off");
    process.env.SOCIAL_PUBLISHING_ENABLED = "false";

    expect(await list(reader.token)).toEqual({
      enabled: false,
      canPublish: false,
      canSeeRules: true
    });
    expect(await list(publisher.token)).toEqual({
      enabled: false,
      canPublish: true,
      canSeeRules: false
    });
    expect(await detailOf(reader.token, crypto.randomUUID())).toEqual({
      enabled: false
    });
    expect(await composeOf(publisher.token)).toEqual({ enabled: false });
    expect(await rulesOf(reader.token)).toEqual({ enabled: false });
  });

  test("the list is the viewer's tenant only, and the approval filter is pushed to SQL", async () => {
    const reader = await seedUser(tenantId, "reader", [READ]);
    const account = await seedAccount(tenantId, "Page A");
    const accountB = await seedAccount(tenantB, "Page B");
    const waiting = await seedPublication(tenantId, "Waiting", {
      accounts: [account]
    });
    const cancelled = await seedPublication(tenantId, "Cancelled", {
      state: "cancelled",
      accounts: [account]
    });
    const foreign = await seedPublication(tenantB, "Foreign", {
      accounts: [accountB]
    });

    const all = await list(reader.token);

    expect(new Set(ids(all))).toEqual(new Set([waiting, cancelled]));
    expect(ids(all)).not.toContain(foreign);
    expect(ids(await list(reader.token, "cancelled"))).toEqual([cancelled]);
    expect(ids(await list(reader.token, "pending_approval"))).toEqual([
      waiting
    ]);
    expect(ids(await list(reader.token, "ready"))).toEqual([]);

    // The derived status and the per-status counts come from the jobs.
    const row = (
      all as {
        publications: {
          id: string;
          status: string;
          jobCounts: Record<string, number>;
        }[];
      }
    ).publications.find((p) => p.id === waiting)!;

    expect(row.status).toBe("pending_approval");
    expect(row.jobCounts.queued).toBe(1);
  });

  test("a foreign id and an unknown id are the same 'not found'", async () => {
    const reader = await seedUser(tenantId, "reader", [READ]);
    const accountB = await seedAccount(tenantB, "Page B");
    const foreign = await seedPublication(tenantB, "Foreign", {
      accounts: [accountB]
    });

    const viaForeign = await detailOf(reader.token, foreign);
    const viaUnknown = await detailOf(reader.token, crypto.randomUUID());
    const viaNull = await detailOf(reader.token, null);

    expect(viaForeign).toEqual({ enabled: true, found: false });
    expect(viaUnknown).toEqual({ enabled: true, found: false });
    expect(viaNull).toEqual({ enabled: true, found: false });
  });

  test("each control flag follows the permission of the endpoint behind it, and only that one", async () => {
    const account = await seedAccount(tenantId, "Page A");
    const publication = await seedPublication(tenantId, "Review me", {
      accounts: [account]
    });
    const flags = async (keys: string[]) => {
      const viewer = await seedUser(tenantId, "viewer", [READ, ...keys]);
      const data = (await detailOf(viewer.token, publication)) as {
        canApprove: boolean;
        canCancel: boolean;
        canSchedule: boolean;
        canRetry: boolean;
      };

      return [data.canApprove, data.canCancel, data.canSchedule, data.canRetry];
    };

    expect(await flags([])).toEqual([false, false, false, false]);
    expect(await flags([KEY(GUARD.approve)])).toEqual([
      true,
      false,
      false,
      false
    ]);
    expect(await flags([KEY(GUARD.cancel)])).toEqual([
      false,
      true,
      false,
      false
    ]);
    expect(await flags([KEY(GUARD.schedule)])).toEqual([
      false,
      false,
      true,
      false
    ]);
    expect(await flags([KEY(GUARD.retry)])).toEqual([
      false,
      false,
      false,
      true
    ]);

    // The viewer's own id is reported so the maker/checker control can be disabled.
    const maker = await seedUser(tenantId, "maker", [READ]);
    const mine = await seedPublication(tenantId, "Mine", {
      accounts: [account],
      createdBy: maker.tenantUserId
    });
    const data = (await detailOf(maker.token, mine)) as {
      me: string;
      publication: { createdBy: string };
    };

    expect(data.me).toBe(maker.tenantUserId);
    expect(data.publication.createdBy).toBe(maker.tenantUserId);
  });

  test("an account is NAMED only to a viewer channel_accounts lets see it", async () => {
    const open = await seedAccount(tenantId, "Open page", "tenant_wide");
    const closed = await seedAccount(tenantId, "Closed page", "assigned");
    const publication = await seedPublication(tenantId, "Two accounts", {
      accounts: [open, closed]
    });
    const reader = await seedUser(tenantId, "reader", [READ]);

    const asReader = (await detailOf(reader.token, publication)) as {
      labels: Map<string, { name: string }>;
      jobs: { accountId: string }[];
    };

    // Both jobs are listed (the API lists them), but only the visible account has a name.
    expect(asReader.jobs).toHaveLength(2);
    expect(asReader.labels.get(open)?.name).toBe("Open page");
    expect(asReader.labels.has(closed)).toBe(false);

    // An administrator (the owner holds `assignments.assign`) sees both.
    const asOwner = (await detailOf(ownerToken, publication)) as {
      labels: Map<string, { name: string }>;
    };

    expect(asOwner.labels.get(open)?.name).toBe("Open page");
    expect(asOwner.labels.get(closed)?.name).toBe("Closed page");

    // Another tenant's account never appears in this tenant's labels.
    const foreignAccount = await seedAccount(tenantB, "Foreign page");

    expect(asOwner.labels.has(foreignAccount)).toBe(false);

    // What a label carries is a name and a provider: nothing else.
    expect(Object.keys(asOwner.labels.get(open)!).sort()).toEqual([
      "name",
      "provider"
    ]);
  });

  test("the compose form offers only visible accounts and the providers that have a connector", async () => {
    const open = await seedAccount(tenantId, "Open page", "tenant_wide");
    const closed = await seedAccount(tenantId, "Closed page", "assigned");
    const publisher = await seedUser(tenantId, "publisher", [
      KEY(GUARD.publish)
    ]);
    const asPublisher = (await composeOf(publisher.token)) as {
      accounts: { id: string }[];
      providers: Set<string>;
      settings: { approvalRequired: boolean };
    };

    expect(asPublisher.accounts.map((a) => a.id)).toEqual([open]);
    expect(asPublisher.providers.has("facebook")).toBe(true);
    expect(asPublisher.providers.has("linkedin")).toBe(false);
    // A tenant that never set the switches is the safe default.
    expect(asPublisher.settings.approvalRequired).toBe(true);

    const asOwner = (await composeOf(ownerToken)) as {
      accounts: { id: string; displayName: string }[];
    };

    expect(new Set(asOwner.accounts.map((a) => a.id))).toEqual(
      new Set([open, closed])
    );

    // What a row carries: no secret reference, no credential flag, no external id.
    expect(Object.keys(asOwner.accounts[0]!).sort()).toEqual([
      "accountKind",
      "displayName",
      "id",
      "provider",
      "status"
    ]);
  });

  test("the rules screen lists this tenant's rules and settings, with the two configure flags apart", async () => {
    const account = await seedAccount(tenantId, "Page A");
    const accountB = await seedAccount(tenantB, "Page B");

    await admin()`
      INSERT INTO awcms_social_publish_rules
        (tenant_id, trigger_event, channel_account_id)
      VALUES (${tenantId}, 'post_published', ${account}),
             (${tenantB}, 'post_published', ${accountB})
    `;

    const flagsOf = async (keys: string[]) => {
      const viewer = await seedUser(tenantId, "rules", [RULES_READ, ...keys]);
      const data = (await rulesOf(viewer.token)) as {
        rules: { accountId: string }[];
        canConfigureRules: boolean;
        canConfigureSettings: boolean;
        settings: { autoPublishEnabled: boolean; approvalRequired: boolean };
      };

      expect(data.rules.map((rule) => rule.accountId)).toEqual([account]);
      expect(data.settings.autoPublishEnabled).toBe(false);
      expect(data.settings.approvalRequired).toBe(true);

      return [data.canConfigureRules, data.canConfigureSettings];
    };

    expect(await flagsOf([])).toEqual([false, false]);
    expect(await flagsOf([KEY(GUARD.rulesConfigure)])).toEqual([true, false]);
    expect(await flagsOf([KEY(GUARD.settingsConfigure)])).toEqual([
      false,
      true
    ]);
  });
});
