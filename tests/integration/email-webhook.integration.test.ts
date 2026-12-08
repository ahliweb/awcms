/**
 * Mailketing webhook intake in ADR-0151 `strict` mode, against a real
 * PostgreSQL through the REAL route handlers (Issue #1161) — WORLD 2 of the
 * harness.
 *
 * Mailketing documents no way to authenticate a callback. What this proves:
 *
 *   * the public route is reachable WITHOUT a session through the real
 *     middleware boundary, is a 404 while switched off, and refuses a malformed,
 *     unknown, forged, revoked or disconnected-account token with one 401, and
 *     repeated failures from one address with a 429;
 *   * a spoofed or forged event changes NO state: no message status, no
 *     suppression, no newsletter subscriber; it lands in the quarantine only
 *     when it binds to a message THIS account of THIS tenant sent to THAT
 *     recipient (cross-tenant and cross-account provider message ids are
 *     discarded);
 *   * replay collapses on the dedupe key; out-of-order `delivered` after a
 *     `bounce` cannot move the provider-reported projection backwards;
 *   * only an operator review creates a suppression (`provider_report`), a soft
 *     bounce needs the threshold, a review is final, a bounce and an
 *     unsubscribe for the same person leave ONE suppression;
 *   * a `provider_report` or `unsubscribed` suppression never blocks security
 *     mail, and still blocks transactional mail, at enqueue;
 *   * the callback token is shown once, never stored or audited; the ledger is
 *     immutable except its review and its retention floor holds for the worker.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test
} from "bun:test";
import { randomBytes } from "node:crypto";
import type { APIContext, APIRoute } from "astro";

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
import { resetRateLimitForTests } from "../../src/lib/security/rate-limit";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { enqueueAnnouncement } from "../../src/modules/email/application/announcement-directory";
import { enqueueDirectAddressEmail } from "../../src/modules/email/application/direct-address-notification";
import { hashIdentifierValue } from "../../src/modules/profile-identity/domain/identifier";
import { emailRecipientHashesFor } from "../../src/modules/email/domain/email-recipient-hash";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as webhook } from "../../src/pages/api/v1/email/webhooks/mailketing/[token]";
import {
  GET as listCallbacks,
  POST as issueCallback
} from "../../src/pages/api/v1/email/webhook-callbacks/index";
import { POST as revokeCallback } from "../../src/pages/api/v1/email/webhook-callbacks/[id]/revoke";
import { GET as listEvents } from "../../src/pages/api/v1/email/provider-events/index";
import { DELETE as suppressionDelete } from "../../src/pages/api/v1/email/suppressions/[id]";
import { POST as reviewEvent } from "../../src/pages/api/v1/email/provider-events/[id]/review";
import { POST as announceRoute } from "../../src/pages/api/v1/email/announcements/index";
import { POST as previewRoute } from "../../src/pages/api/v1/email/announcements/preview";
import {
  SECURITY_MAIL_GRANT,
  SecurityMailNotPermittedError
} from "../../src/modules/email/application/security-mail-grant";
import { EVENT_QUEUE_SCAN_LIMIT } from "../../src/modules/email/application/provider-event-directory";
import { dispatchEmailQueue } from "../../src/modules/email/application/email-dispatch";
import { purgeEmailQueue } from "../../src/modules/email/application/email-queue-purge";
import {
  recordMailketingEvents,
  verifyMailketingCallback
} from "../../src/modules/email/application/email-webhook-intake";
import { parseMailketingWebhookBody } from "../../src/modules/email/domain/mailketing-webhook";
import { parseCallbackToken } from "../../src/modules/email/domain/mailketing-webhook";
import * as subscriptionDirectory from "../../src/modules/channel-accounts/application/webhook-subscription-directory";
import {
  EMAIL_PROVIDER_EVENT_RETENTION_FLOOR_POLICY,
  EMAIL_PROVIDER_EVENT_TRIGGERS,
  pinPolicyExpression,
  pinTriggerFunction,
  probeEmailProviderEventRetentionFloor
} from "../../scripts/security-readiness";

const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const RECIPIENT = "reader.one@recipient.example";
const OTHER_RECIPIENT = "reader.two@recipient.example";

type Envelope<T = any> = {
  success: boolean;
  data?: T;
  error?: { code: string; message: string; details?: unknown };
};

type World = {
  tenantId: string;
  token: string;
  ownerUserId: string;
  espAccountId: string;
  otherEspAccountId: string;
  senderId: string;
  otherSenderId: string;
};

let world: World;
let other: World;
let keyCounter = 0;
let userCounter = 0;
const savedEnv: Record<string, string | undefined> = {};
const admin = () => getHandlerAdminSql();
const nextKey = () => `idem-1161-${(keyCounter += 1)}-${crypto.randomUUID()}`;

/** The vendor's documented zone-less form, `minutesAgo` before now (UTC). */
function vendorNow(minutesAgo = 60, daysAgo = 0): string {
  return new Date(Date.now() - minutesAgo * 60_000 - daysAgo * 86_400_000)
    .toISOString()
    .slice(0, 19)
    .replace("T", " ");
}

/**
 * Where a flood of `count` reports, one minute apart, starts: `vendorNow(start
 * + i)` for every `i < count` falls on ONE UTC calendar day (Issue #1322).
 * Recipient-keyed events are deduplicated per UTC day, so a fixed 60–84
 * minute window straddled midnight for runs between 01:00 and 01:24 UTC and
 * legitimately split into two rows. Decided once per test, with a five-minute
 * margin on both ends so the clock cannot cross midnight while it posts.
 */
function sameUtcDayStart(count: number): number {
  const day = (minutesAgo: number) =>
    new Date(Date.now() - minutesAgo * 60_000).toISOString().slice(0, 10);

  return day(60 - 5) === day(60 + count + 5) ? 60 : 60 + count + 120;
}

async function bootstrap(code: string): Promise<World> {
  const loginIdentifier = `${code}-owner@example.com`;
  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: `${code} Co`,
      tenantCode: code,
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: loginIdentifier,
      ownerPassword: OWNER_PASSWORD,
      ownerDisplayName: "Owner"
    }
  });

  let tenantId: string;

  if (setup.status === 200) {
    tenantId = setup.body.data.tenantId;
  } else {
    // The platform is initialised once; a second tenant is seeded directly.
    tenantId = crypto.randomUUID();
    await admin()`
      INSERT INTO awcms_tenants
        (id, tenant_code, tenant_name, legal_name, status, default_locale, default_theme)
      VALUES (${tenantId}, ${code}, ${code}, ${code}, 'active', 'en', 'light')
    `;
  }

  let token = "";
  let ownerUserId = "";

  if (setup.status === 200) {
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
    token = login.body.data.token;
    const owner = (await admin()`
      SELECT tu.id FROM awcms_tenant_users tu
      JOIN awcms_identities i ON i.id = tu.identity_id
      WHERE tu.tenant_id = ${tenantId} AND i.login_identifier = ${loginIdentifier}
    `) as { id: string }[];
    ownerUserId = owner[0]!.id;
  }

  const accounts: string[] = [];
  const senders: string[] = [];

  for (const index of [1, 2]) {
    const esp = (await admin()`
      INSERT INTO awcms_channel_accounts
        (tenant_id, provider, account_kind, external_id, display_name,
         auth_mode, status)
      VALUES (${tenantId}, 'mailketing', 'esp_account', ${`mk-${code}-${index}`},
              ${`Account ${index}`}, 'api_token', 'connected')
      RETURNING id
    `) as { id: string }[];
    const sender = (await admin()`
      INSERT INTO awcms_channel_accounts
        (tenant_id, provider, account_kind, external_id, display_name,
         auth_mode, status, parent_account_id)
      VALUES (${tenantId}, 'mailketing', 'sender_identity',
              ${`news${index}@${code}.example`}, ${`Brand ${index}`},
              'api_token', 'connected', ${esp[0]!.id})
      RETURNING id
    `) as { id: string }[];

    accounts.push(esp[0]!.id);
    senders.push(sender[0]!.id);
  }

  const actor = crypto.randomUUID();

  for (const key of ["system.announcement", "auth.password_reset"]) {
    await admin()`
      INSERT INTO awcms_email_templates
        (tenant_id, template_key, name, subject_template, text_body_template,
         created_by, updated_by)
      VALUES (${tenantId}, ${key}, ${key}, ${{ en: "Hello" }}::jsonb,
              ${{ en: "Body" }}::jsonb, ${actor}, ${actor})
      ON CONFLICT DO NOTHING
    `;
  }

  return {
    tenantId,
    token,
    ownerUserId,
    espAccountId: accounts[0]!,
    otherEspAccountId: accounts[1]!,
    senderId: senders[0]!,
    otherSenderId: senders[1]!
  };
}

/** A `sent` tenant-sender message with a provider message id, as dispatch leaves it. */
async function sentMessage(
  w: World,
  providerMessageId: string,
  recipient = RECIPIENT,
  senderId = w.senderId
): Promise<string> {
  const address = (await admin()`
    SELECT external_id FROM awcms_channel_accounts WHERE id = ${senderId}
  `) as { external_id: string }[];
  const rows = (await admin()`
    INSERT INTO awcms_email_messages
      (tenant_id, category, template_key, to_address, to_address_hash,
       to_address_masked, subject, status, provider_name, provider_message_id,
       sent_at, sender_account_id, sender_selection, sender_address, purpose)
    VALUES
      (${w.tenantId}, 'system.announcement', 'system.announcement',
       ${recipient}, ${hashIdentifierValue(recipient)}, 'r***@recipient.example',
       'Hello', 'sent', 'mailketing-v2', ${providerMessageId}, now(),
       ${senderId}, 'explicit', ${address[0]!.external_id}, 'transactional')
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function issue(w: World, espAccountId = w.espAccountId, key = nextKey()) {
  return invoke<Envelope>(issueCallback, {
    method: "POST",
    path: "/api/v1/email/webhook-callbacks",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": w.tenantId,
      authorization: `Bearer ${w.token}`,
      "idempotency-key": key
    },
    body: { espAccountId },
    locals: { correlationId: "corr-1161" }
  });
}

function tokenFromPath(path: string): string {
  return path.split("/").pop()!;
}

let ipCounter = 0;

async function post(
  token: string,
  body: unknown,
  options: { ip?: string } = {}
): Promise<{ status: number; body: any }> {
  const path = `/api/v1/email/webhooks/mailketing/${token}`;
  const request = new Request(`http://integration.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  const context = {
    request,
    url: new URL(request.url),
    params: { token },
    locals: {},
    cookies: createCookieJar(),
    clientAddress: options.ip ?? `198.51.100.${(ipCounter += 1) % 250}`
  } as unknown as APIContext;
  const response = await webhook(context);
  const text = await response.text();

  return {
    status: response.status,
    body: text.length > 0 ? JSON.parse(text) : undefined
  };
}

async function authed<T = any>(
  handler: APIRoute,
  w: World,
  options: {
    method?: string;
    path: string;
    body?: unknown;
    params?: Record<string, string>;
    token?: string;
    query?: string;
  }
) {
  const mutating = (options.method ?? "GET") !== "GET";
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-awcms-tenant-id": w.tenantId,
    authorization: `Bearer ${options.token ?? w.token}`
  };

  if (mutating) headers["idempotency-key"] = nextKey();

  return invoke<Envelope<T>>(handler, {
    method: options.method,
    path: options.query ? `${options.path}?${options.query}` : options.path,
    headers,
    body: options.body,
    params: options.params,
    locals: { correlationId: "corr-1161" }
  });
}

async function events(tenantId: string) {
  return (await admin()`
    SELECT * FROM awcms_email_provider_events WHERE tenant_id = ${tenantId}
    ORDER BY received_at, id
  `) as Record<string, any>[];
}

async function seedUser(
  tenantId: string,
  permissionKeys: readonly string[]
): Promise<string> {
  userCounter += 1;
  const sql = admin();
  const tag = `u1161-${userCounter}`;
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${tag}) RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`${tag}@example.com`}, 'x') RETURNING id
  `) as { id: string }[];
  const tenantUser = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];
  const token = `t1161-${tag}-${Math.random().toString(36).slice(2)}`;

  await sql`
    INSERT INTO awcms_sessions
      (tenant_id, identity_id, token_hash, expires_at, assurance_level, last_authenticated_at)
    VALUES (${tenantId}, ${identity[0]!.id}, ${hashSessionToken(token)},
            now() + interval '8 hours', 'aal1', now())
  `;

  if (permissionKeys.length > 0) {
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

      if (!permission[0]) throw new Error(`fixture: ${key} not seeded`);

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
        reason: "email webhook fixture"
      })
    );
  }

  return token;
}

/** A tenant user whose login (and so mail) address is `address`. */
async function seedRecipientUser(
  tenantId: string,
  address: string
): Promise<string> {
  const sql = admin();
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', 'Recipient') RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${address}, 'x') RETURNING id
  `) as { id: string }[];
  const user = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];

  return user[0]!.id;
}

/** Inserts quarantine rows with a back-dated `received_at` (the guard trigger would stamp now()). */
async function seedAgedEvent(
  w: World,
  reviewStatus: "pending" | "dismissed",
  ageDays: number
): Promise<string> {
  const subscription = (await admin()`
    SELECT id FROM awcms_channel_webhook_subscriptions
    WHERE tenant_id = ${w.tenantId} LIMIT 1
  `) as { id: string }[];

  return admin().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    const rows = (await tx`
      INSERT INTO awcms_email_provider_events
        (tenant_id, subscription_id, esp_account_id, email_message_id,
         event_type, correlation, recipient_hash, recipient_masked,
         dedupe_key, review_status, reviewed_at, received_at)
      VALUES
        (${w.tenantId}, ${subscription[0]!.id}, ${w.espAccountId},
         ${crypto.randomUUID()}, 'unsubscribe', 'recipient_only',
         ${crypto.randomUUID().replaceAll("-", "").repeat(2)}, 'p***',
         ${crypto.randomUUID().replaceAll("-", "").repeat(2)}, ${reviewStatus},
         ${reviewStatus === "pending" ? null : new Date()},
         now() - make_interval(days => ${ageDays}))
      RETURNING id
    `) as { id: string }[];

    return rows[0]!.id;
  });
}

const DISPATCH_ENV = {
  EMAIL_ENABLED: "true",
  EMAIL_PROVIDER: "log",
  EMAIL_FROM_ADDRESS: "noreply@deployment.test",
  EMAIL_FROM_NAME: "Deployment"
} as unknown as NodeJS.ProcessEnv;

const suite = integrationEnabled ? describe : describe.skip;
let handlerReady = false;

suite("Mailketing webhook quarantine (Issue #1161)", () => {
  beforeAll(async () => {
    for (const name of [
      "EMAIL_WEBHOOK_ENABLED",
      "CHANNEL_ACCOUNTS_ENABLED",
      "EMAIL_WEBHOOK_SOFT_BOUNCE_THRESHOLD",
      "EMAIL_WEBHOOK_MODE",
      "EMAIL_WEBHOOK_AUTO_SUPPRESS_PER_HOUR",
      "EMAIL_WEBHOOK_AUTO_UNSUBSCRIBE"
    ]) {
      savedEnv[name] = process.env[name];
    }

    process.env.CHANNEL_ACCOUNTS_ENABLED = "true";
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
    process.env.EMAIL_WEBHOOK_ENABLED = "true";
    delete process.env.EMAIL_WEBHOOK_SOFT_BOUNCE_THRESHOLD;
    delete process.env.EMAIL_WEBHOOK_MODE;
    delete process.env.EMAIL_WEBHOOK_AUTO_SUPPRESS_PER_HOUR;
    delete process.env.EMAIL_WEBHOOK_AUTO_UNSUBSCRIBE;
    await resetHandlerDatabase();
    resetRateLimitForTests();
    world = await bootstrap("mk1161-a");
    other = await bootstrap("mk1161-b");
  });

  test("the public route passes the session boundary in the REAL middleware, and is 404 while off", async () => {
    if (!handlerReady) return;

    mock.module("astro:middleware", () => ({
      defineMiddleware: (fn: unknown) => fn
    }));
    const { onRequest } = (await import("../../src/middleware")) as unknown as {
      onRequest: (
        context: APIContext,
        next: () => Promise<Response>
      ) => Promise<Response>;
    };
    const through = async (path: string) => {
      const request = new Request(`http://integration.test${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "bounce" })
      });
      let reached = false;
      const response = await onRequest(
        {
          request,
          url: new URL(request.url),
          params: { token: path.split("/").pop() },
          locals: {},
          cookies: createCookieJar(),
          clientAddress: "203.0.113.9",
          redirect: (to: string, status = 302) =>
            new Response(null, { status, headers: { location: to } })
        } as unknown as APIContext,
        async () => {
          reached = true;
          return new Response("{}", { status: 200 });
        }
      );

      return { reached, status: response.status };
    };

    // No session, no tenant header: the boundary lets it through to the route.
    const open = await through(
      "/api/v1/email/webhooks/mailketing/mkw1.not-a-real-token"
    );

    expect(open.reached).toBe(true);

    // A sibling path is NOT exempt: the boundary refuses it before the route.
    const sibling = await through("/api/v1/email/webhook-callbacks");

    expect(sibling.reached).toBe(false);
    expect([400, 401]).toContain(sibling.status);

    const nested = await through(
      "/api/v1/email/webhooks/mailketing/a/extra-segment"
    );

    expect(nested.reached).toBe(false);

    // Off means 404 before anything is read.
    delete process.env.EMAIL_WEBHOOK_ENABLED;
    const off = await post("anything", { type: "bounce" });

    expect(off.status).toBe(404);
  });

  test("the token is shown once: never listed, stored or audited; replay hides it", async () => {
    if (!handlerReady) return;

    const key = nextKey();
    const first = await issue(world, world.espAccountId, key);

    expect(first.status).toBe(201);
    expect(first.body.data.revealed).toBe(true);
    const token = tokenFromPath(first.body.data.callbackPath);

    expect(token.startsWith(`mkw1.${world.tenantId}.`)).toBe(true);

    const replay = await issue(world, world.espAccountId, key);

    expect(replay.status).toBe(201);
    expect(replay.body.data.revealed).toBe(false);
    expect(replay.body.data.callbackPath).toBeUndefined();

    const listed = await authed(listCallbacks, world, {
      path: "/api/v1/email/webhook-callbacks"
    });

    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.body)).not.toContain(token.split(".")[3]!);

    const secret = token.split(".")[3]!;
    const leaks = (await admin()`
      SELECT
        (SELECT count(*)::int FROM awcms_channel_webhook_subscriptions
           WHERE callback_token_hash LIKE ${"%" + secret + "%"}) AS subs,
        (SELECT count(*)::int FROM awcms_audit_events
           WHERE attributes::text LIKE ${"%" + secret + "%"}
              OR message LIKE ${"%" + secret + "%"}) AS audits,
        (SELECT count(*)::int FROM awcms_idempotency_keys
           WHERE response_body::text LIKE ${"%" + secret + "%"}) AS idem
    `) as { subs: number; audits: number; idem: number }[];

    expect(leaks[0]).toEqual({ subs: 0, audits: 0, idem: 0 });
  });

  test("default-deny: no permission is 403 on every admin verb", async () => {
    if (!handlerReady) return;

    const nobody = await seedUser(world.tenantId, []);
    const list = await authed(listEvents, world, {
      path: "/api/v1/email/provider-events",
      token: nobody
    });
    const issued = await invoke<Envelope>(issueCallback, {
      method: "POST",
      path: "/api/v1/email/webhook-callbacks",
      headers: {
        "content-type": "application/json",
        "x-awcms-tenant-id": world.tenantId,
        authorization: `Bearer ${nobody}`,
        "idempotency-key": nextKey()
      },
      body: { espAccountId: world.espAccountId }
    });

    expect(list.status).toBe(403);
    expect(issued.status).toBe(403);

    // Read-only may list but not review.
    const reader = await seedUser(world.tenantId, ["email.webhook.read"]);
    const review = await authed(reviewEvent, world, {
      method: "POST",
      path: `/api/v1/email/provider-events/${crypto.randomUUID()}/review`,
      params: { id: crypto.randomUUID() },
      body: { decision: "confirm" },
      token: reader
    });

    expect(review.status).toBe(403);
  });

  test("forged tokens are one 401, repeated failures 429; a valid token records a quarantined bounce and changes nothing else", async () => {
    if (!handlerReady) return;

    const token = tokenFromPath(
      (await issue(world)).body.data.callbackPath as string
    );
    const [, tenant, sub, secret] = token.split(".");
    const forged = `mkw1.${tenant}.${sub}.${secret!.slice(0, -1)}${secret!.endsWith("A") ? "B" : "A"}`;
    const crossTenant = `mkw1.${other.tenantId}.${sub}.${secret}`;

    for (const bad of ["garbage", forged, crossTenant]) {
      const response = await post(bad, { type: "bounce" });

      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe("UNAUTHORIZED");
    }

    const messageId = await sentMessage(world, "mk-msg-1");
    const ok = await post(token, {
      type: "bounce",
      email: RECIPIENT,
      reason: "550 5.1.1 user unknown",
      date: vendorNow(),
      message_id: "mk-msg-1"
    });

    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ received: true });

    const rows = await events(world.tenantId);

    expect(rows).toHaveLength(1);
    expect(rows[0]!.event_type).toBe("bounce");
    expect(rows[0]!.bounce_class).toBe("hard");
    expect(rows[0]!.status_code).toBe("5.1.1");
    expect(rows[0]!.review_status).toBe("pending");
    expect(rows[0]!.authenticity).toBe("unauthenticated");
    expect(rows[0]!.email_message_id).toBe(messageId);
    expect(JSON.stringify(rows[0])).not.toContain(RECIPIENT);
    expect(JSON.stringify(rows[0])).not.toContain("user unknown");

    const message = (await admin()`
      SELECT status FROM awcms_email_messages WHERE id = ${messageId}
    `) as { status: string }[];
    const suppressions = (await admin()`
      SELECT count(*)::int AS n FROM awcms_email_suppression_list
    `) as { n: number }[];

    expect(message[0]!.status).toBe("sent");
    expect(suppressions[0]!.n).toBe(0);

    // Repeated failures from one address are throttled.
    let last = 0;

    for (let i = 0; i < 32; i += 1) {
      last = (await post(forged, { type: "bounce" }, { ip: "192.0.2.77" }))
        .status;
    }

    expect(last).toBe(429);
  });

  test("binding: another tenant's or another account's message id, or another recipient, is discarded; replay collapses", async () => {
    if (!handlerReady) return;

    const token = tokenFromPath(
      (await issue(world)).body.data.callbackPath as string
    );

    await sentMessage(other, "mk-foreign-tenant");
    await sentMessage(
      world,
      "mk-other-account",
      RECIPIENT,
      world.otherSenderId
    );
    await sentMessage(world, "mk-own");

    const bounce = (id: string, email = RECIPIENT) => ({
      type: "bounce",
      email,
      reason: "550 5.1.1",
      date: vendorNow(),
      message_id: id
    });

    for (const payload of [
      bounce("mk-foreign-tenant"),
      bounce("mk-other-account"),
      bounce("mk-own", OTHER_RECIPIENT),
      bounce("never-issued")
    ]) {
      expect((await post(token, payload)).status).toBe(200);
    }

    expect(await events(world.tenantId)).toHaveLength(0);
    expect(await events(other.tenantId)).toHaveLength(0);

    // Replay of the same report, single and inside an array: one row.
    await post(token, bounce("mk-own"));
    await post(token, [bounce("mk-own"), bounce("mk-own")]);

    expect(await events(world.tenantId)).toHaveLength(1);
  });

  test("newsubscriber creates nothing; unsubscribe binds by recipient; projection only moves forward", async () => {
    if (!handlerReady) return;

    const token = tokenFromPath(
      (await issue(world)).body.data.callbackPath as string
    );
    const messageId = await sentMessage(world, "mk-proj");

    await post(token, {
      type: "newsubscriber",
      email: "new@recipient.example",
      first_name: "A",
      list_id: 1,
      date: vendorNow()
    });

    const subscribers = (await admin()`
      SELECT count(*)::int AS n FROM awcms_newsletter_subscribers
    `) as { n: number }[];

    expect(subscribers[0]!.n).toBe(0);
    expect(await events(world.tenantId)).toHaveLength(0);

    await post(token, {
      type: "unsubscribe",
      email: RECIPIENT,
      date: vendorNow()
    });
    // Unsubscribe for someone this account never mailed: discarded.
    await post(token, {
      type: "unsubscribe",
      email: "stranger@recipient.example",
      date: vendorNow()
    });

    const afterUnsub = await events(world.tenantId);

    expect(afterUnsub).toHaveLength(1);
    expect(afterUnsub[0]!.correlation).toBe("recipient_only");
    expect(afterUnsub[0]!.review_status).toBe("pending");

    // A bounce, then a LATE delivered for the same message.
    await post(token, {
      type: "bounce",
      email: RECIPIENT,
      reason: "550 5.1.1",
      date: vendorNow(),
      message_id: "mk-proj"
    });
    await post(token, {
      type: "delivered",
      rcpt: RECIPIENT,
      jobid: "mk-proj",
      send_time: vendorNow()
    });

    const listed = await authed(listEvents, world, {
      path: "/api/v1/email/provider-events",
      query: `emailMessageId=${messageId}`
    });

    expect(listed.status).toBe(200);
    expect(listed.body.data.projection.providerReportedStatus).toBe("bounced");
    expect(listed.body.data.projection.authenticity).toBe("unauthenticated");
    expect(JSON.stringify(listed.body)).not.toContain(RECIPIENT);
  });

  test("only an operator review suppresses; soft bounces need the threshold; a review is final; security mail is never blocked by a provider report", async () => {
    if (!handlerReady) return;

    const token = tokenFromPath(
      (await issue(world)).body.data.callbackPath as string
    );

    await sentMessage(world, "mk-soft");
    await post(token, {
      type: "bounce",
      email: RECIPIENT,
      reason: "452 4.2.2 mailbox full",
      date: vendorNow(),
      message_id: "mk-soft"
    });

    const soft = (await events(world.tenantId))[0]!;
    const review = (id: string, decision: string) =>
      authed(reviewEvent, world, {
        method: "POST",
        path: `/api/v1/email/provider-events/${id}/review`,
        params: { id },
        body: { decision }
      });

    const below = await review(soft.id, "confirm");

    expect(below.status).toBe(409);
    expect(below.body.error?.code).toBe("BELOW_SOFT_BOUNCE_THRESHOLD");

    // Unsubscribe and a hard bounce for the SAME person: one suppression.
    await post(token, {
      type: "unsubscribe",
      email: RECIPIENT,
      date: vendorNow()
    });
    await sentMessage(world, "mk-hard");
    await post(token, {
      type: "bounce",
      email: RECIPIENT,
      reason: "550 5.1.1",
      date: vendorNow(),
      message_id: "mk-hard"
    });

    const pending = (await events(world.tenantId)).filter(
      (row) => row.id !== soft.id
    );

    for (const row of pending) {
      const confirmed = await review(row.id, "confirm");

      expect(confirmed.status).toBe(200);
    }

    const list = (await admin()`
      SELECT reason, source, provider_event_id FROM awcms_email_suppression_list
      WHERE tenant_id = ${world.tenantId}
    `) as { reason: string; source: string; provider_event_id: string }[];

    expect(list).toHaveLength(1);
    expect(list[0]!.source).toBe("provider_report");

    const again = await review(pending[0]!.id, "dismiss");

    expect(again.status).toBe(409);
    expect(again.body.error?.code).toBe("ALREADY_REVIEWED");

    // Enqueue: transactional is blocked, security still goes out.
    const outcomes = await withTenantOrThrow(
      getHandlerDatabaseClient(),
      world.tenantId,
      async (tx) => ({
        transactional: await enqueueDirectAddressEmail(
          tx,
          world.tenantId,
          "system.announcement",
          RECIPIENT,
          {},
          "corr-1"
        ),
        security: await enqueueDirectAddressEmail(
          tx,
          world.tenantId,
          "auth.password_reset",
          RECIPIENT,
          {},
          "corr-2",
          "en",
          SECURITY_MAIL_GRANT
        )
      })
    );

    expect(outcomes.transactional.enqueued).toBe(false);
    expect(outcomes.security.enqueued).toBe(true);
  });

  test("an operator 'unsubscribed' entry never blocks security mail; a manual one does", async () => {
    if (!handlerReady) return;

    const enqueue = (templateKey: string, address: string) =>
      withTenantOrThrow(getHandlerDatabaseClient(), world.tenantId, (tx) =>
        enqueueDirectAddressEmail(
          tx,
          world.tenantId,
          templateKey,
          address,
          {},
          crypto.randomUUID(),
          "en",
          templateKey.startsWith("auth.") ? SECURITY_MAIL_GRANT : undefined
        )
      );
    const unsubscribedUser = await seedRecipientUser(world.tenantId, RECIPIENT);

    await admin()`
      INSERT INTO awcms_email_suppression_list
        (tenant_id, recipient_hash, recipient_masked, reason)
      VALUES (${world.tenantId}, ${hashIdentifierValue(RECIPIENT)}, 'r***', 'unsubscribed'),
             (${world.tenantId}, ${hashIdentifierValue(OTHER_RECIPIENT)}, 'r***', 'manual')
    `;

    expect((await enqueue("auth.password_reset", RECIPIENT)).enqueued).toBe(
      true
    );
    expect((await enqueue("system.announcement", RECIPIENT)).enqueued).toBe(
      false
    );
    expect(
      (await enqueue("auth.password_reset", OTHER_RECIPIENT)).enqueued
    ).toBe(false);

    // Announcement path (audit M-4, mutation M12): the enqueue resolves the
    // recipients under the message's purpose.
    const announce = (templateKey: string) =>
      withTenantOrThrow(getHandlerDatabaseClient(), world.tenantId, (tx) =>
        enqueueAnnouncement(
          tx,
          world.tenantId,
          templateKey,
          {},
          { type: "users", userIds: [unsubscribedUser] },
          crypto.randomUUID(),
          "en",
          undefined,
          templateKey.startsWith("auth.") ? SECURITY_MAIL_GRANT : undefined
        )
      );

    expect((await announce("system.announcement"))?.recipientCount).toBe(0);
    expect((await announce("auth.password_reset"))?.recipientCount).toBe(1);

    // Defence in depth (audit H-1): without the internal grant, security mail
    // is refused at enqueue whatever the caller is.
    let refused: unknown = null;

    try {
      await withTenantOrThrow(
        getHandlerDatabaseClient(),
        world.tenantId,
        (tx) =>
          enqueueAnnouncement(
            tx,
            world.tenantId,
            "auth.password_reset",
            {},
            { type: "users", userIds: [unsubscribedUser] },
            crypto.randomUUID()
          )
      );
    } catch (error) {
      refused = error;
    }

    expect(refused).toBeInstanceOf(SecurityMailNotPermittedError);
  });

  test("revoked, rotated and disconnected callbacks stop verifying", async () => {
    if (!handlerReady) return;

    const first = await issue(world);
    const firstToken = tokenFromPath(first.body.data.callbackPath as string);
    const second = await issue(world);
    const secondToken = tokenFromPath(second.body.data.callbackPath as string);

    expect(second.body.data.rotatedCallbackIds).toEqual([
      first.body.data.callback.id
    ]);
    expect((await post(firstToken, { type: "bounce" })).status).toBe(401);
    // A body that binds nothing still proves the URL.
    expect((await post(secondToken, { type: "unknown_kind" })).status).toBe(
      200
    );

    const revoked = await authed(revokeCallback, world, {
      method: "POST",
      path: `/api/v1/email/webhook-callbacks/${second.body.data.callback.id}/revoke`,
      params: { id: second.body.data.callback.id }
    });

    expect(revoked.status).toBe(200);
    expect(revoked.body.data.changed).toBe(true);
    expect((await post(secondToken, { type: "bounce" })).status).toBe(401);

    const third = tokenFromPath(
      (await issue(world)).body.data.callbackPath as string
    );

    await admin()`
      UPDATE awcms_channel_accounts SET status = 'revoked'
      WHERE id = ${world.espAccountId}
    `;

    expect((await post(third, { type: "bounce" })).status).toBe(401);

    // Another tenant's account id: one 422, nothing issued.
    const foreign = await issue(world, other.espAccountId);

    expect(foreign.status).toBe(422);
  });

  test("the ledger is immutable except its review, and the worker's retention floor holds", async () => {
    if (!handlerReady) return;

    const token = tokenFromPath(
      (await issue(world)).body.data.callbackPath as string
    );

    await sentMessage(world, "mk-imm");
    await post(token, {
      type: "emailopen",
      email: RECIPIENT,
      date: vendorNow(),
      message_id: "mk-imm"
    });

    const row = (await events(world.tenantId))[0]!;

    expect(row.review_status).toBe("informational");

    for (const statement of [
      admin()`UPDATE awcms_email_provider_events SET received_at = now() - interval '400 days' WHERE id = ${row.id}`,
      admin()`UPDATE awcms_email_provider_events SET recipient_hash = ${"0".repeat(64)} WHERE id = ${row.id}`,
      admin()`UPDATE awcms_email_provider_events SET review_status = 'confirmed' WHERE id = ${row.id}`
    ]) {
      let failed = false;

      try {
        await statement;
      } catch {
        failed = true;
      }

      expect(failed).toBe(true);
    }

    const deleted = (await admin().begin(async (tx) => {
      await tx`SELECT set_config('app.current_tenant_id', ${world.tenantId}, true)`;
      await tx`SET LOCAL ROLE awcms_worker`;

      return tx`
        DELETE FROM awcms_email_provider_events WHERE id = ${row.id} RETURNING id
      `;
    })) as unknown[];

    expect(deleted).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // Issue #1478 / K19.3: `restrictive-only`
  // ---------------------------------------------------------------------------

  const suppressions = async (tenantId: string) =>
    (await admin()`
      SELECT id, recipient_hash, reason, source, provider_event_id, created_by
      FROM awcms_email_suppression_list WHERE tenant_id = ${tenantId}
      ORDER BY created_at, id
    `) as Record<string, any>[];

  test("#1478: the mode is strict unless EXACTLY restrictive-only; `authenticated` and garbage stay strict", async () => {
    if (!handlerReady) return;

    const token = tokenFromPath(
      (await issue(world)).body.data.callbackPath as string
    );

    await sentMessage(world, "mk-s1");

    for (const value of ["authenticated", "Restrictive-Only", "true", ""]) {
      process.env.EMAIL_WEBHOOK_MODE = value;
      await post(token, {
        type: "bounce",
        email: RECIPIENT,
        reason: "550 5.1.1",
        date: vendorNow(),
        message_id: "mk-s1"
      });
      expect(await suppressions(world.tenantId)).toHaveLength(0);
    }

    const rows = await events(world.tenantId);

    expect(rows).toHaveLength(1);
    expect(rows[0]!.review_status).toBe("pending");
  });

  test("#1478: restrictive-only adds an audited, reversible suppression for a message-bound hard bounce and, behind its own flag, an unsubscribe, and nothing else", async () => {
    if (!handlerReady) return;

    process.env.EMAIL_WEBHOOK_MODE = "restrictive-only";
    const token = tokenFromPath(
      (await issue(world)).body.data.callbackPath as string
    );
    const messageId = await sentMessage(world, "mk-r1");
    const unsubMessage = await sentMessage(world, "mk-r2", OTHER_RECIPIENT);

    const bounce = {
      type: "bounce",
      email: RECIPIENT,
      reason: "550 5.1.1 user unknown",
      date: vendorNow(),
      message_id: "mk-r1"
    };

    expect((await post(token, bounce)).status).toBe(200);

    // Owner decision 1 Dec 2026: WITHOUT the flag (unset, or anything but the
    // exact string "true") an unsubscribe stays pending, as in `strict`.
    for (const value of [undefined, "", "TRUE", "1", "yes", "false"]) {
      if (value === undefined)
        delete process.env.EMAIL_WEBHOOK_AUTO_UNSUBSCRIBE;
      else process.env.EMAIL_WEBHOOK_AUTO_UNSUBSCRIBE = value;

      expect(
        (
          await post(token, {
            type: "unsubscribe",
            email: OTHER_RECIPIENT,
            date: vendorNow()
          })
        ).status
      ).toBe(200);
    }

    let held = await events(world.tenantId);

    expect(held).toHaveLength(2);
    expect(
      held.find((row) => row.event_type === "unsubscribe")!.review_status
    ).toBe("pending");
    expect(await suppressions(world.tenantId)).toHaveLength(1);

    // With the flag, a fresh recipient is auto-confirmed (the pending one for
    // OTHER_RECIPIENT is a duplicate key and is left for an operator).
    process.env.EMAIL_WEBHOOK_AUTO_UNSUBSCRIBE = "true";
    await sentMessage(world, "mk-r3", "reader.three@recipient.example");
    expect(
      (
        await post(token, {
          type: "unsubscribe",
          email: "reader.three@recipient.example",
          date: vendorNow()
        })
      ).status
    ).toBe(200);
    held = await events(world.tenantId);
    expect(
      held.filter((row) => row.review_status === "confirmed")
    ).toHaveLength(2);

    // Replay of the same bounce adds nothing.
    expect((await post(token, bounce)).status).toBe(200);

    const allRows = await events(world.tenantId);

    // bounce + the flag-on unsubscribe confirmed; the flag-off one still pending.
    expect(allRows).toHaveLength(3);
    expect(
      allRows.filter((row) => row.review_status === "pending")
    ).toHaveLength(1);

    const rows = allRows.filter((row) => row.review_status === "confirmed");

    expect(rows).toHaveLength(2);

    for (const row of rows) {
      expect(row.review_status).toBe("confirmed");
      expect(row.reviewed_by).toBeNull();
      expect(row.suppression_id).not.toBeNull();
    }

    const list = await suppressions(world.tenantId);

    expect(list).toHaveLength(2);
    expect(list.map((entry) => entry.source)).toEqual([
      "provider_report",
      "provider_report"
    ]);
    expect(list.map((entry) => entry.reason).sort()).toEqual([
      "bounced",
      "unsubscribed"
    ]);

    // Nothing else moved: the message, the subscriber list, the other tenant.
    const message = (await admin()`
      SELECT status FROM awcms_email_messages WHERE id IN (${messageId}, ${unsubMessage})
    `) as { status: string }[];
    const subscribers = (await admin()`
      SELECT count(*)::int AS n FROM awcms_newsletter_subscribers
    `) as { n: number }[];

    expect(message.every((row) => row.status === "sent")).toBe(true);
    expect(subscribers[0]!.n).toBe(0);
    expect(await suppressions(other.tenantId)).toHaveLength(0);

    // Audited with ids only: never an address.
    const audits = (await admin()`
      SELECT action, severity, message, attributes FROM awcms_audit_events
      WHERE tenant_id = ${world.tenantId}
        AND action = 'email_provider_event.auto_confirmed'
    `) as { severity: string; message: string; attributes: any }[];

    expect(audits).toHaveLength(2);
    expect(audits.every((row) => row.severity === "warning")).toBe(true);
    expect(JSON.stringify(audits)).not.toContain("recipient.example");

    // Security mail is never blocked by a provider report; transactional is.
    const outcomes = await withTenantOrThrow(
      getHandlerDatabaseClient(),
      world.tenantId,
      async (tx) => ({
        transactional: await enqueueDirectAddressEmail(
          tx,
          world.tenantId,
          "system.announcement",
          RECIPIENT,
          {},
          "corr-1"
        ),
        security: await enqueueDirectAddressEmail(
          tx,
          world.tenantId,
          "auth.password_reset",
          RECIPIENT,
          {},
          "corr-2",
          "en",
          SECURITY_MAIL_GRANT
        )
      })
    );

    expect(outcomes.transactional.enqueued).toBe(false);
    expect(outcomes.security.enqueued).toBe(true);

    // Reversible: an operator deletes the suppression and mail flows again.
    const removed = await authed(suppressionDelete, world, {
      method: "DELETE",
      path: `/api/v1/email/suppressions/${list[0]!.id}`,
      params: { id: list[0]!.id }
    });

    expect(removed.status).toBe(200);
    expect(await suppressions(world.tenantId)).toHaveLength(1);
  });

  test("#1478: restrictive-only never acts on an unbound event (stranger, foreign tenant, wrong recipient, unknown id)", async () => {
    if (!handlerReady) return;

    process.env.EMAIL_WEBHOOK_MODE = "restrictive-only";
    process.env.EMAIL_WEBHOOK_AUTO_UNSUBSCRIBE = "true";
    const token = tokenFromPath(
      (await issue(world)).body.data.callbackPath as string
    );

    await sentMessage(other, "mk-x-foreign");
    await sentMessage(world, "mk-x-own");

    for (const payload of [
      {
        type: "bounce",
        email: RECIPIENT,
        reason: "550 5.1.1",
        date: vendorNow(),
        message_id: "mk-x-foreign"
      },
      {
        type: "bounce",
        email: OTHER_RECIPIENT,
        reason: "550 5.1.1",
        date: vendorNow(),
        message_id: "mk-x-own"
      },
      {
        type: "bounce",
        email: RECIPIENT,
        reason: "550 5.1.1",
        date: vendorNow(),
        message_id: "never-issued"
      },
      {
        type: "unsubscribe",
        email: "stranger@recipient.example",
        date: vendorNow()
      },
      {
        type: "newsubscriber",
        email: "new@recipient.example",
        date: vendorNow()
      },
      {
        type: "emailopen",
        email: RECIPIENT,
        message_id: "mk-x-own",
        date: vendorNow()
      }
    ]) {
      expect((await post(token, payload)).status).toBe(200);
    }

    expect(await suppressions(world.tenantId)).toHaveLength(0);
    expect(await suppressions(other.tenantId)).toHaveLength(0);
    expect(
      (await events(world.tenantId)).every(
        (row) => row.review_status === "informational"
      )
    ).toBe(true);
  });

  test("#1478: restrictive-only keeps a soft bounce pending until the threshold, on DISTINCT messages", async () => {
    if (!handlerReady) return;

    process.env.EMAIL_WEBHOOK_MODE = "restrictive-only";
    const token = tokenFromPath(
      (await issue(world)).body.data.callbackPath as string
    );
    const soft = (id: string) => ({
      type: "bounce",
      email: RECIPIENT,
      reason: "452 4.2.2 mailbox full",
      date: vendorNow(),
      message_id: id
    });

    for (const id of ["mk-t1", "mk-t2", "mk-t3"]) {
      await sentMessage(world, id);
    }

    await post(token, soft("mk-t1"));
    await post(token, soft("mk-t1"));
    await post(token, soft("mk-t2"));

    expect(await suppressions(world.tenantId)).toHaveLength(0);
    expect(
      (await events(world.tenantId)).every(
        (row) => row.review_status === "pending"
      )
    ).toBe(true);

    await post(token, soft("mk-t3"));

    const list = await suppressions(world.tenantId);

    expect(list).toHaveLength(1);
    expect(list[0]!.reason).toBe("bounced");
    expect(
      (await events(world.tenantId)).filter(
        (row) => row.review_status === "confirmed"
      )
    ).toHaveLength(1);
  });

  test("#1478: the hourly cap leaves further events pending for an operator", async () => {
    if (!handlerReady) return;

    process.env.EMAIL_WEBHOOK_MODE = "restrictive-only";
    process.env.EMAIL_WEBHOOK_AUTO_SUPPRESS_PER_HOUR = "2";
    process.env.EMAIL_WEBHOOK_AUTO_UNSUBSCRIBE = "true";
    const token = tokenFromPath(
      (await issue(world)).body.data.callbackPath as string
    );
    const people = [0, 1, 2, 3].map((n) => `cap${n}@recipient.example`);

    for (const [n, person] of people.entries()) {
      await sentMessage(world, `mk-cap-${n}`, person);
    }

    for (const person of people) {
      await post(token, {
        type: "unsubscribe",
        email: person,
        date: vendorNow()
      });
    }

    const rows = await events(world.tenantId);

    expect(
      rows.filter((row) => row.review_status === "confirmed")
    ).toHaveLength(2);
    expect(rows.filter((row) => row.review_status === "pending")).toHaveLength(
      2
    );
    expect(await suppressions(world.tenantId)).toHaveLength(2);

    // An operator can still decide the deferred ones.
    const pending = rows.find((row) => row.review_status === "pending")!;
    const decided = await authed(reviewEvent, world, {
      method: "POST",
      path: `/api/v1/email/provider-events/${pending.id}/review`,
      params: { id: pending.id },
      body: { decision: "confirm" }
    });

    expect(decided.status).toBe(200);
    expect(await suppressions(world.tenantId)).toHaveLength(3);
  });

  test("#1478: an operator's confirmation never spends the automatic hourly quota", async () => {
    if (!handlerReady) return;

    process.env.EMAIL_WEBHOOK_MODE = "restrictive-only";
    process.env.EMAIL_WEBHOOK_AUTO_SUPPRESS_PER_HOUR = "1";
    process.env.EMAIL_WEBHOOK_AUTO_UNSUBSCRIBE = "true";
    const token = tokenFromPath(
      (await issue(world)).body.data.callbackPath as string
    );
    const people = [0, 1, 2].map((n) => `quota${n}@recipient.example`);

    for (const [n, person] of people.entries()) {
      await sentMessage(world, `mk-quota-${n}`, person);
    }

    // Strict-style: one pending event, confirmed by an operator.
    process.env.EMAIL_WEBHOOK_MODE = "strict";
    await post(token, {
      type: "unsubscribe",
      email: people[0],
      date: vendorNow()
    });

    const pending = (await events(world.tenantId)).find(
      (row) => row.review_status === "pending"
    )!;
    const decided = await authed(reviewEvent, world, {
      method: "POST",
      path: `/api/v1/email/provider-events/${pending.id}/review`,
      params: { id: pending.id },
      body: { decision: "confirm" }
    });

    expect(decided.status).toBe(200);

    // The operator's confirmation is reviewed_by NOT NULL: the quota of 1 is
    // still whole, so exactly one automatic suppression lands, then the cap.
    process.env.EMAIL_WEBHOOK_MODE = "restrictive-only";

    for (const person of people.slice(1)) {
      await post(token, {
        type: "unsubscribe",
        email: person,
        date: vendorNow()
      });
    }

    const rows = await events(world.tenantId);

    expect(
      rows.filter(
        (row) => row.review_status === "confirmed" && row.reviewed_by === null
      )
    ).toHaveLength(1);
    expect(rows.filter((row) => row.review_status === "pending")).toHaveLength(
      1
    );
  });

  test("#1478: parallel requests for one tenant cannot jointly pass the hourly cap", async () => {
    if (!handlerReady) return;

    process.env.EMAIL_WEBHOOK_MODE = "restrictive-only";
    process.env.EMAIL_WEBHOOK_AUTO_SUPPRESS_PER_HOUR = "3";
    process.env.EMAIL_WEBHOOK_AUTO_UNSUBSCRIBE = "true";
    const token = tokenFromPath(
      (await issue(world)).body.data.callbackPath as string
    );
    const people = Array.from(
      { length: 8 },
      (_, n) => `par${n}@recipient.example`
    );

    for (const [n, person] of people.entries()) {
      await sentMessage(world, `mk-par-${n}`, person);
    }

    const responses = await Promise.all(
      people.map((person) =>
        post(token, { type: "unsubscribe", email: person, date: vendorNow() })
      )
    );

    expect(responses.every((response) => response.status === 200)).toBe(true);

    const rows = await events(world.tenantId);

    expect(
      rows.filter((row) => row.review_status === "confirmed")
    ).toHaveLength(3);
    expect(await suppressions(world.tenantId)).toHaveLength(3);
  });

  // ---------------------------------------------------------------------------
  // Audit of PR #1272
  // ---------------------------------------------------------------------------

  test("H-1: announcement routes no longer accept auth/security templates (all three shapes), and nothing is queued", async () => {
    if (!handlerReady) return;

    await seedRecipientUser(world.tenantId, RECIPIENT);
    await admin()`
      INSERT INTO awcms_email_templates
        (tenant_id, template_key, name, subject_template, text_body_template,
         created_by, updated_by)
      VALUES (${world.tenantId}, 'system.security_notice', 'notice',
              ${{ en: "Notice" }}::jsonb, ${{ en: "Body" }}::jsonb,
              ${world.ownerUserId}, ${world.ownerUserId})
      ON CONFLICT DO NOTHING
    `;
    await admin()`
      INSERT INTO awcms_email_suppression_list
        (tenant_id, recipient_hash, recipient_masked, reason)
      VALUES (${world.tenantId}, ${hashIdentifierValue(RECIPIENT)}, 'r***', 'unsubscribed')
    `;

    const cases: [APIRoute, string, unknown][] = [
      [
        announceRoute,
        "/api/v1/email/announcements",
        {
          templateKey: "system.security_notice",
          variables: { userName: "Buy now" },
          target: { type: "tenant" }
        }
      ],
      [
        announceRoute,
        "/api/v1/email/announcements",
        {
          templateKey: "auth.password_reset",
          variables: { resetUrl: "https://elsewhere.example/r" },
          target: { type: "tenant" }
        }
      ],
      [
        previewRoute,
        "/api/v1/email/announcements/preview",
        { templateKey: "auth.password_reset", target: { type: "tenant" } }
      ]
    ];

    for (const [route, path, body] of cases) {
      const response = await authed(route, world, {
        method: "POST",
        path,
        body
      });

      expect(response.status).toBe(422);
      expect(response.body.error?.code).toBe("TEMPLATE_CATEGORY_RESERVED");
    }

    const queued = (await admin()`
      SELECT count(*)::int AS n FROM awcms_email_messages
      WHERE tenant_id = ${world.tenantId}
    `) as { n: number }[];

    expect(queued[0]!.n).toBe(0);

    // An ordinary announcement still goes out (and still honours the opt-out).
    const ordinary = await authed(announceRoute, world, {
      method: "POST",
      path: "/api/v1/email/announcements",
      body: { templateKey: "system.announcement", target: { type: "tenant" } }
    });

    expect(ordinary.status).toBe(200);
  });

  test("M-4 (M1/M2): the dispatcher re-checks suppression added AFTER enqueue, per purpose", async () => {
    if (!handlerReady) return;

    const user = await seedRecipientUser(world.tenantId, RECIPIENT);
    const enqueue = (templateKey: string) =>
      withTenantOrThrow(getHandlerDatabaseClient(), world.tenantId, (tx) =>
        enqueueAnnouncement(
          tx,
          world.tenantId,
          templateKey,
          {},
          { type: "users", userIds: [user] },
          crypto.randomUUID(),
          "en",
          undefined,
          templateKey.startsWith("auth.") ? SECURITY_MAIL_GRANT : undefined
        )
      );

    expect((await enqueue("system.announcement"))?.recipientCount).toBe(1);
    expect((await enqueue("auth.password_reset"))?.recipientCount).toBe(1);

    // Suppressed only now, after both rows are queued. Written the way the
    // application writes it since ADR-0179 (the KEYED hash): the queued rows
    // carry the keyed hash too, which is what the dispatcher's equality re-check
    // compares. (A suppression written by hand under the unkeyed value would not
    // be caught here; the application never writes one, and the cancel-on-suppress
    // guard covers the old form: tests/integration/email-recipient-hash-keyed.)
    await admin()`
      INSERT INTO awcms_email_suppression_list
        (tenant_id, recipient_hash, recipient_masked, reason)
      VALUES (${world.tenantId}, ${emailRecipientHashesFor(world.tenantId, RECIPIENT)!.primary}, 'r***', 'unsubscribed')
    `;

    const result = await dispatchEmailQueue(
      getHandlerDatabaseClient(),
      world.tenantId,
      { env: DISPATCH_ENV }
    );

    expect(result.suppressed).toBe(1);
    expect(result.sent).toBe(1);

    const rows = (await admin()`
      SELECT category, status FROM awcms_email_messages
      WHERE tenant_id = ${world.tenantId} ORDER BY category
    `) as { category: string; status: string }[];

    expect(rows).toEqual([
      { category: "auth.password_reset", status: "sent" },
      { category: "system.announcement", status: "suppressed" }
    ]);
  });

  test("M-1: legitimate traffic from a shared address is never throttled by the failure bucket", async () => {
    if (!handlerReady) return;

    const token = tokenFromPath(
      (await issue(world)).body.data.callbackPath as string
    );
    const statuses: number[] = [];

    for (let i = 0; i < 40; i += 1) {
      statuses.push(
        (await post(token, { type: "unknown_kind" }, { ip: "192.0.2.200" }))
          .status
      );
    }

    expect(statuses.every((status) => status === 200)).toBe(true);

    // ...while failures from that same address still are.
    let last = 0;

    for (let i = 0; i < 31; i += 1) {
      last = (await post("garbage", { type: "x" }, { ip: "192.0.2.200" }))
        .status;
    }

    expect(last).toBe(429);
  });

  test("M-2: one URL and one recipient cannot flood the quarantine; repeats of one message are one bounce", async () => {
    if (!handlerReady) return;

    const token = tokenFromPath(
      (await issue(world)).body.data.callbackPath as string
    );

    await sentMessage(world, "mk-flood");

    // One window for all three floods below, never straddling UTC midnight.
    const start = sameUtcDayStart(25);

    // 25 unsubscribes, each with a different time, same person, same day.
    await post(
      token,
      Array.from({ length: 25 }, (_, i) => ({
        type: "unsubscribe",
        email: RECIPIENT,
        date: vendorNow(start + i)
      }))
    );
    // The same person on other days: still ONE pending unsubscribe.
    await post(token, [
      { type: "unsubscribe", email: RECIPIENT, date: vendorNow(60, 2) },
      { type: "unsubscribe", email: RECIPIENT, date: vendorNow(60, 3) }
    ]);
    // 25 soft bounces of ONE message with different times: one row.
    await post(
      token,
      Array.from({ length: 25 }, (_, i) => ({
        type: "bounce",
        email: RECIPIENT,
        reason: "452 4.2.2 mailbox full",
        date: vendorNow(start + i),
        message_id: "mk-flood"
      }))
    );
    // 25 clicks by the same person on the same day, different times: one row
    // (clicks have no pending-unique index, so this is the dedupe key alone).
    await post(
      token,
      Array.from({ length: 25 }, (_, i) => ({
        type: "emailclick",
        email: RECIPIENT,
        link_clicked: `https://shop.example/p/${i}`,
        date: vendorNow(start + i)
      }))
    );
    // Unreadable dates are stale, not "now".
    await post(token, [
      {
        type: "unsubscribe",
        email: RECIPIENT,
        date: "yesterday"
      },
      { type: "emailopen", email: RECIPIENT, message_id: "mk-flood" }
    ]);

    const rows = await events(world.tenantId);

    expect(rows.filter((row) => row.event_type === "unsubscribe")).toHaveLength(
      1
    );
    expect(rows.filter((row) => row.event_type === "bounce")).toHaveLength(1);
    expect(rows.filter((row) => row.event_type === "click")).toHaveLength(1);
    expect(rows.filter((row) => row.event_type === "open")).toHaveLength(0);

    // Repeats of one message never meet the soft-bounce threshold, even if
    // rows about it got in by another key (a rotated URL, an older build):
    // the threshold counts DISTINCT messages.
    const bounce = rows.find((row) => row.event_type === "bounce")!;

    for (let i = 0; i < 3; i += 1) {
      await admin()`
        INSERT INTO awcms_email_provider_events
          (tenant_id, subscription_id, esp_account_id, email_message_id,
           event_type, correlation, provider_message_id, recipient_hash,
           recipient_masked, bounce_class, dedupe_key, review_status)
        VALUES
          (${world.tenantId}, ${bounce.subscription_id}, ${world.espAccountId},
           ${bounce.email_message_id}, 'bounce', 'provider_message_id',
           'mk-flood', ${bounce.recipient_hash}, 'r***', 'soft',
           ${crypto.randomUUID().replaceAll("-", "").repeat(2)}, 'pending')
      `;
    }
    const review = await authed(reviewEvent, world, {
      method: "POST",
      path: `/api/v1/email/provider-events/${bounce.id}/review`,
      params: { id: bounce.id },
      body: { decision: "confirm" }
    });

    expect(review.status).toBe(409);
    expect(review.body.error?.code).toBe("BELOW_SOFT_BOUNCE_THRESHOLD");

    // Three soft bounces of three DIFFERENT messages do.
    for (const id of ["mk-s2", "mk-s3"]) {
      await sentMessage(world, id);
      await post(token, {
        type: "bounce",
        email: RECIPIENT,
        reason: "452 4.2.2 mailbox full",
        date: vendorNow(),
        message_id: id
      });
    }

    const third = await authed(reviewEvent, world, {
      method: "POST",
      path: `/api/v1/email/provider-events/${bounce.id}/review`,
      params: { id: bounce.id },
      body: { decision: "confirm" }
    });

    expect(third.status).toBe(200);
  });

  test("M-2: a full review queue refuses further reviewable events (fail closed, counted)", async () => {
    if (!handlerReady) return;

    const token = tokenFromPath(
      (await issue(world)).body.data.callbackPath as string
    );

    await sentMessage(world, "mk-q1");
    await sentMessage(world, "mk-q2", OTHER_RECIPIENT);

    const parsed = parseCallbackToken(token)!;
    const callback = await verifyMailketingCallback(
      getHandlerDatabaseClient(),
      parsed,
      subscriptionDirectory
    );

    expect(callback).not.toBeNull();

    const result = await recordMailketingEvents(
      getHandlerDatabaseClient(),
      callback!,
      parseMailketingWebhookBody([
        {
          type: "bounce",
          email: RECIPIENT,
          reason: "550 5.1.1",
          date: vendorNow(),
          message_id: "mk-q1"
        },
        {
          type: "bounce",
          email: OTHER_RECIPIENT,
          reason: "550 5.1.1",
          date: vendorNow(),
          message_id: "mk-q2"
        },
        {
          type: "emailopen",
          email: OTHER_RECIPIENT,
          date: vendorNow(),
          message_id: "mk-q2"
        }
      ])!,
      subscriptionDirectory,
      new Date(),
      1
    );

    expect(result.recorded).toBe(2);
    expect(result.quotaExceeded).toBe(1);
    expect(
      (await events(world.tenantId)).filter(
        (row) => row.review_status === "pending"
      )
    ).toHaveLength(1);
  });

  test("M-4 (M7): a reviewer the account is not assigned to gets the same 404", async () => {
    if (!handlerReady) return;

    const token = tokenFromPath(
      (await issue(world)).body.data.callbackPath as string
    );

    await sentMessage(world, "mk-assign");
    await post(token, {
      type: "bounce",
      email: RECIPIENT,
      reason: "550 5.1.1",
      date: vendorNow(),
      message_id: "mk-assign"
    });

    const event = (await events(world.tenantId))[0]!;

    // The account is now restricted to its assignee (the owner).
    await admin()`
      INSERT INTO awcms_channel_account_assignments
        (tenant_id, account_id, tenant_user_id, kind)
      VALUES (${world.tenantId}, ${world.espAccountId}, ${world.ownerUserId}, 'owner')
    `;

    const reviewer = await seedUser(world.tenantId, [
      "email.provider_events.approve",
      "email.webhook.read"
    ]);
    const refused = await authed(reviewEvent, world, {
      method: "POST",
      path: `/api/v1/email/provider-events/${event.id}/review`,
      params: { id: event.id },
      body: { decision: "confirm" },
      token: reviewer
    });

    expect(refused.status).toBe(404);

    const listed = await authed(listEvents, world, {
      path: "/api/v1/email/provider-events",
      token: reviewer
    });

    expect(listed.status).toBe(200);
    expect(listed.body.data.events).toHaveLength(0);
    expect((await events(world.tenantId))[0]!.review_status).toBe("pending");
  });

  test("M-4 (M10) / L-1: the purge removes only rows past their window; app cannot delete; the floor holds for every role", async () => {
    if (!handlerReady) return;

    await issue(world);

    const young = await seedAgedEvent(world, "dismissed", 10);
    const old = await seedAgedEvent(world, "dismissed", 100);
    const pendingYoung = await seedAgedEvent(world, "pending", 100);
    const pendingOld = await seedAgedEvent(world, "pending", 400);

    const result = await purgeEmailQueue(admin(), world.tenantId, {
      isDescriptorHeld: async () => false
    });

    expect(result.purgedProviderEvents).toBe(2);

    const left = (await events(world.tenantId)).map((row) => row.id).sort();

    expect(left).toEqual([young, pendingYoung].sort());
    expect(left).not.toContain(old);
    expect(left).not.toContain(pendingOld);

    const privilege = (await admin()`
      SELECT has_table_privilege('awcms_app', 'awcms_email_provider_events', 'DELETE') AS app,
             has_table_privilege('awcms_worker', 'awcms_email_provider_events', 'DELETE') AS worker
    `) as { app: boolean; worker: boolean }[];

    expect(privilege[0]).toEqual({ app: false, worker: true });

    // Even the owner/superuser cannot delete a row inside its window.
    let refused = false;

    try {
      await admin()`DELETE FROM awcms_email_provider_events WHERE id = ${pendingYoung}`;
    } catch {
      refused = true;
    }

    expect(refused).toBe(true);
  });

  test("M-3: security:readiness pins the floor and both triggers exactly, and its probe catches a widened floor", async () => {
    if (!handlerReady) return;

    const sql = admin();

    expect(
      await pinPolicyExpression(
        sql,
        EMAIL_PROVIDER_EVENT_RETENTION_FLOOR_POLICY
      )
    ).toBeNull();

    for (const pin of EMAIL_PROVIDER_EVENT_TRIGGERS) {
      expect(await pinTriggerFunction(sql, pin)).toBeNull();
    }

    expect(await probeEmailProviderEventRetentionFloor(sql)).toEqual({
      ran: true
    });

    const policy = EMAIL_PROVIDER_EVENT_RETENTION_FLOOR_POLICY;
    const restorePolicy = `CREATE POLICY ${policy.policy} ON ${policy.table} AS RESTRICTIVE FOR DELETE TO awcms_worker USING (received_at < now() - interval '30 days' AND (review_status <> 'pending' OR received_at < now() - interval '365 days'))`;
    const deleteFloor = EMAIL_PROVIDER_EVENT_TRIGGERS.find(
      (pin) => pin.events === "delete"
    )!;
    const original = (await sql`
      SELECT pg_get_functiondef(to_regproc(${deleteFloor.fn})) AS def
    `) as { def: string }[];

    try {
      // Widened: `true OR ...`.
      await sql.unsafe(`DROP POLICY ${policy.policy} ON ${policy.table}`);
      await sql.unsafe(
        `CREATE POLICY ${policy.policy} ON ${policy.table} AS RESTRICTIVE FOR DELETE TO awcms_worker USING (true OR received_at < now() - interval '30 days')`
      );
      expect(await pinPolicyExpression(sql, policy)).not.toBeNull();

      // Dropped entirely.
      await sql.unsafe(`DROP POLICY ${policy.policy} ON ${policy.table}`);
      expect(await pinPolicyExpression(sql, policy)).not.toBeNull();

      // And with the trigger floor ALSO neutralised, the probe sees it.
      await sql.unsafe(
        `CREATE OR REPLACE FUNCTION ${deleteFloor.fn}() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$ BEGIN RETURN OLD; END; $f$`
      );
      expect(await pinTriggerFunction(sql, deleteFloor)).not.toBeNull();
      expect(
        (await probeEmailProviderEventRetentionFloor(sql)).finding
      ).toBeDefined();
    } finally {
      await sql.unsafe(
        `DROP POLICY IF EXISTS ${policy.policy} ON ${policy.table}`
      );
      await sql.unsafe(restorePolicy);
      await sql.unsafe(original[0]!.def);
    }

    expect(await pinPolicyExpression(sql, policy)).toBeNull();
    expect(await pinTriggerFunction(sql, deleteFloor)).toBeNull();
  });
  // -------------------------------------------------------------------------
  // Issue #1663, ADR-0179 slice 2b: the recipient hash of an event is KEYED.
  // -------------------------------------------------------------------------

  /** A `sent` tenant-sender message carrying an explicit recipient hash, as an older release or ring key left it. */
  async function sentMessageWithHash(
    w: World,
    providerMessageId: string,
    recipient: string,
    hash: string
  ): Promise<string> {
    const address = (await admin()`
      SELECT external_id FROM awcms_channel_accounts WHERE id = ${w.senderId}
    `) as { external_id: string }[];
    const rows = (await admin()`
      INSERT INTO awcms_email_messages
        (tenant_id, category, template_key, to_address, to_address_hash,
         to_address_masked, subject, status, provider_name, provider_message_id,
         sent_at, sender_account_id, sender_selection, sender_address, purpose)
      VALUES
        (${w.tenantId}, 'system.announcement', 'system.announcement',
         ${recipient}, ${hash}, 'r***@recipient.example', 'Hello', 'sent',
         'mailketing-v2', ${providerMessageId}, now(), ${w.senderId},
         'explicit', ${address[0]!.external_id}, 'transactional')
      RETURNING id
    `) as { id: string }[];

    return rows[0]!.id;
  }

  const bounceBody = (messageId: string, email = RECIPIENT) => ({
    type: "bounce",
    email,
    reason: "550 5.1.1 user unknown",
    date: vendorNow(),
    message_id: messageId
  });

  /** Writes a pending bounce event straight into the ledger under an explicit hash (the intake always writes the active key's). */
  async function pendingEventWithHash(
    w: World,
    messageId: string,
    hash: string
  ): Promise<string> {
    const subscription = (await admin()`
      SELECT id FROM awcms_channel_webhook_subscriptions
      WHERE tenant_id = ${w.tenantId} LIMIT 1
    `) as { id: string }[];
    const rows = (await admin()`
      INSERT INTO awcms_email_provider_events
        (tenant_id, subscription_id, esp_account_id, email_message_id,
         event_type, correlation, provider_message_id, recipient_hash,
         recipient_masked, bounce_class, status_code, provider_reported_at,
         dedupe_key, review_status)
      VALUES
        (${w.tenantId}, ${subscription[0]!.id}, ${w.espAccountId}, ${messageId},
         'bounce', 'provider_message_id', 'mk-direct', ${hash}, 'r***',
         'hard', '5.1.1', now(),
         ${crypto.randomUUID().replaceAll("-", "").repeat(2)}, 'pending')
      RETURNING id
    `) as { id: string }[];

    return rows[0]!.id;
  }

  test("#1663: the event's recipient hash is the ACTIVE key's, and a message queued under the unkeyed value or an older key is still bound", async () => {
    if (!handlerReady) return;

    const token = tokenFromPath(
      (await issue(world)).body.data.callbackPath as string
    );
    const keyed = (address: string) =>
      emailRecipientHashesFor(world.tenantId, address)!;

    // One message under the unkeyed value (as before the ring), one under k1 ...
    await sentMessageWithHash(
      world,
      "mk-legacy",
      RECIPIENT,
      hashIdentifierValue(RECIPIENT)
    );
    await sentMessageWithHash(
      world,
      "mk-k1",
      OTHER_RECIPIENT,
      keyed(OTHER_RECIPIENT).primary
    );

    // ... and the ring rotates to k2 (k1 kept).
    const savedRing = process.env.EMAIL_RECIPIENT_HASH_KEYS;
    const ringKey2 = randomBytes(32).toString("base64");

    process.env.EMAIL_RECIPIENT_HASH_KEYS = `k2:${ringKey2},${savedRing}`;

    try {
      expect((await post(token, bounceBody("mk-legacy"))).status).toBe(200);
      expect(
        (await post(token, bounceBody("mk-k1", OTHER_RECIPIENT))).status
      ).toBe(200);

      const rows = await events(world.tenantId);

      expect(rows).toHaveLength(2);

      for (const row of rows) {
        expect(row.recipient_hash).toMatch(/^k2:[0-9a-f]{64}$/);
      }

      expect(rows.map((row) => row.recipient_hash).sort()).toEqual(
        [keyed(RECIPIENT).primary, keyed(OTHER_RECIPIENT).primary].sort()
      );
      // Never the plain SHA-256 of the address.
      expect(
        rows.some(
          (row) => row.recipient_hash === hashIdentifierValue(RECIPIENT)
        )
      ).toBe(false);

      // k1 DROPPED from the ring: the message under k1 can no longer be bound
      // (the control that proves the candidate list is what binds it).
      process.env.EMAIL_RECIPIENT_HASH_KEYS = `k2:${ringKey2}`;
      await post(token, bounceBody("mk-k1", OTHER_RECIPIENT));
      expect(await events(world.tenantId)).toHaveLength(2);
    } finally {
      process.env.EMAIL_RECIPIENT_HASH_KEYS = savedRing;
    }
  });

  test("#1829 L-2: a click reported twice in one UTC day across a ring rotation is ONE row, and the second does not spend quota", async () => {
    if (!handlerReady) return;

    const token = tokenFromPath(
      (await issue(world)).body.data.callbackPath as string
    );

    await sentMessage(world, "mk-rot-click");

    const start = sameUtcDayStart(5);
    const click = (offset: number) => ({
      type: "emailclick",
      email: RECIPIENT,
      link_clicked: "https://shop.example/p/1",
      date: vendorNow(start + offset)
    });

    expect((await post(token, click(0))).status).toBe(200);
    expect(
      (await events(world.tenantId)).filter((r) => r.event_type === "click")
    ).toHaveLength(1);

    const savedRing = process.env.EMAIL_RECIPIENT_HASH_KEYS;
    const ringKey2 = randomBytes(32).toString("base64");

    process.env.EMAIL_RECIPIENT_HASH_KEYS = `k2:${ringKey2},${savedRing}`;

    try {
      // Same person, same day, now under the active key k2: the dedupe key
      // differs (it carries the active hash), the event is still the same.
      expect((await post(token, click(1))).status).toBe(200);
      expect(
        (await events(world.tenantId)).filter((r) => r.event_type === "click")
      ).toHaveLength(1);

      // A different day is a different event, under the active key.
      await post(token, {
        type: "emailclick",
        email: RECIPIENT,
        link_clicked: "https://shop.example/p/1",
        date: vendorNow(60, 2)
      });
      expect(
        (await events(world.tenantId)).filter((r) => r.event_type === "click")
      ).toHaveLength(2);
    } finally {
      process.env.EMAIL_RECIPIENT_HASH_KEYS = savedRing;
    }
  });

  test("#1663: restrictive-only suppresses under the active key, UPGRADES an existing unkeyed entry instead of duplicating it, and cancels the address's queued mail", async () => {
    if (!handlerReady) return;

    process.env.EMAIL_WEBHOOK_MODE = "restrictive-only";
    const token = tokenFromPath(
      (await issue(world)).body.data.callbackPath as string
    );

    await sentMessageWithHash(
      world,
      "mk-up",
      RECIPIENT,
      hashIdentifierValue(RECIPIENT)
    );
    // An unkeyed operator suppression already exists for the address, and mail
    // to it is queued under the unkeyed value.
    const before = (await admin()`
      INSERT INTO awcms_email_suppression_list
        (tenant_id, recipient_hash, recipient_masked, reason)
      VALUES (${world.tenantId}, ${hashIdentifierValue(RECIPIENT)}, 'r***', 'manual')
      RETURNING id
    `) as { id: string }[];
    const queued = (await admin()`
      INSERT INTO awcms_email_messages
        (tenant_id, category, template_key, to_address, to_address_hash,
         to_address_masked, subject, purpose)
      VALUES (${world.tenantId}, 'system.announcement', 'system.announcement',
              ${RECIPIENT}, ${hashIdentifierValue(RECIPIENT)}, 'r***', 'Hi',
              'transactional')
      RETURNING id
    `) as { id: string }[];

    expect((await post(token, bounceBody("mk-up"))).status).toBe(200);

    const list = await suppressions(world.tenantId);

    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe(before[0]!.id);
    expect(list[0]!.recipient_hash).toBe(
      emailRecipientHashesFor(world.tenantId, RECIPIENT)!.primary
    );
    expect(list[0]!.reason).toBe("manual");

    const message = (await admin()`
      SELECT status FROM awcms_email_messages WHERE id = ${queued[0]!.id}
    `) as { status: string }[];

    expect(message[0]!.status).toBe("suppressed");
  });

  test("#1663: confirming an event whose hash is unkeyed and whose message is gone is refused (it would write a NEW unkeyed hash); with the message present, or a keyed hash, it is keyed", async () => {
    if (!handlerReady) return;

    await issue(world);
    const keyed = (address: string) =>
      emailRecipientHashesFor(world.tenantId, address)!.primary;
    const review = (id: string) =>
      authed(reviewEvent, world, {
        method: "POST",
        path: `/api/v1/email/provider-events/${id}/review`,
        params: { id },
        body: { decision: "confirm" }
      });

    // (i) legacy event, message still present: the address comes from the message.
    const present = await sentMessageWithHash(
      world,
      "mk-rev-1",
      RECIPIENT,
      hashIdentifierValue(RECIPIENT)
    );
    const eventPresent = await pendingEventWithHash(
      world,
      present,
      hashIdentifierValue(RECIPIENT)
    );
    const confirmed = await review(eventPresent);

    expect(confirmed.status).toBe(200);
    expect(
      (await suppressions(world.tenantId)).map((r) => r.recipient_hash)
    ).toEqual([keyed(RECIPIENT)]);

    // (ii) legacy event, message purged: refused, and nothing is written.
    const gone = await sentMessageWithHash(
      world,
      "mk-rev-2",
      OTHER_RECIPIENT,
      hashIdentifierValue(OTHER_RECIPIENT)
    );
    const eventGone = await pendingEventWithHash(
      world,
      gone,
      hashIdentifierValue(OTHER_RECIPIENT)
    );

    await admin()`DELETE FROM awcms_email_messages WHERE id = ${gone}`;

    const refused = await review(eventGone);

    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe("ADDRESS_UNAVAILABLE");
    expect(await suppressions(world.tenantId)).toHaveLength(1);

    const stillPending = (await admin()`
      SELECT review_status FROM awcms_email_provider_events WHERE id = ${eventGone}
    `) as { review_status: string }[];

    expect(stillPending[0]!.review_status).toBe("pending");

    // (iii) KEYED event (a key the ring holds), message purged: applied as keyed.
    const third = "reader.three@recipient.example";
    const keyedGone = await sentMessageWithHash(
      world,
      "mk-rev-3",
      third,
      keyed(third)
    );
    const eventKeyed = await pendingEventWithHash(
      world,
      keyedGone,
      keyed(third)
    );

    await admin()`DELETE FROM awcms_email_messages WHERE id = ${keyedGone}`;

    expect((await review(eventKeyed)).status).toBe(200);
    expect(
      (await suppressions(world.tenantId)).map((r) => r.recipient_hash).sort()
    ).toEqual([keyed(RECIPIENT), keyed(third)].sort());

    // (iv) keyed under an id the ring does NOT hold, message purged: refused
    // (the row it would write could never match).
    const fourth = "reader.four@recipient.example";
    const orphanMessage = await sentMessageWithHash(
      world,
      "mk-rev-4",
      fourth,
      keyed(fourth)
    );
    const eventOrphan = await pendingEventWithHash(
      world,
      orphanMessage,
      "k9:" + "b".repeat(64)
    );

    await admin()`DELETE FROM awcms_email_messages WHERE id = ${orphanMessage}`;

    const orphan = await review(eventOrphan);

    expect(orphan.status).toBe(409);
    expect(orphan.body.error?.code).toBe("ADDRESS_UNAVAILABLE");
    expect(await suppressions(world.tenantId)).toHaveLength(2);
  });

  test("#1663 audit M-1: after a rotation (ring k2,k1) an event keyed under the OLD key whose message is purged is refused, so no suppression lands under a form the queued mail does not carry; one under the ACTIVE key is applied", async () => {
    if (!handlerReady) return;

    await issue(world);
    const review = (id: string) =>
      authed(reviewEvent, world, {
        method: "POST",
        path: `/api/v1/email/provider-events/${id}/review`,
        params: { id },
        body: { decision: "confirm" }
      });
    const savedRing = process.env.EMAIL_RECIPIENT_HASH_KEYS;
    const ringKey2 = randomBytes(32).toString("base64");
    const address = "rotated.reader@recipient.example";
    // k1 as the ring held it before the rotation.
    const underK1 = emailRecipientHashesFor(world.tenantId, address)!.primary;

    expect(underK1).toMatch(/^k1:/);

    // The event was recorded under k1 and its message has since been purged.
    const purged = await sentMessageWithHash(
      world,
      "mk-rot-1",
      address,
      underK1
    );
    const staleEvent = await pendingEventWithHash(world, purged, underK1);

    await admin()`DELETE FROM awcms_email_messages WHERE id = ${purged}`;

    process.env.EMAIL_RECIPIENT_HASH_KEYS = `k2:${ringKey2},${savedRing}`;

    try {
      const underK2 = emailRecipientHashesFor(world.tenantId, address)!.primary;

      expect(underK2).toMatch(/^k2:/);

      // Mail to the same address queued AFTER the rotation carries the k2 form.
      const queued = (await admin()`
        INSERT INTO awcms_email_messages
          (tenant_id, category, template_key, to_address, to_address_hash,
           to_address_masked, subject, purpose)
        VALUES (${world.tenantId}, 'system.announcement', 'system.announcement',
                ${address}, ${underK2}, 'r***', 'Hi', 'transactional')
        RETURNING id
      `) as { id: string }[];

      const before = (await suppressions(world.tenantId)).length;
      const refused = await review(staleEvent);

      // Writing the k1 form alone would leave the k2 message to be sent to a
      // suppressed address (the dispatcher compares stored hashes by equality).
      expect(refused.status).toBe(409);
      expect(refused.body.error?.code).toBe("ADDRESS_UNAVAILABLE");
      expect(await suppressions(world.tenantId)).toHaveLength(before);

      const stillPending = (await admin()`
        SELECT review_status FROM awcms_email_provider_events WHERE id = ${staleEvent}
      `) as { review_status: string }[];

      expect(stillPending[0]!.review_status).toBe("pending");

      // The same event under the ACTIVE key (k2) is applied, as keyed.
      const activeMessage = await sentMessageWithHash(
        world,
        "mk-rot-2",
        address,
        underK2
      );
      const activeEvent = await pendingEventWithHash(
        world,
        activeMessage,
        underK2
      );

      await admin()`DELETE FROM awcms_email_messages WHERE id = ${activeMessage}`;

      expect((await review(activeEvent)).status).toBe(200);
      expect(
        (await suppressions(world.tenantId)).some(
          (row) => row.recipient_hash === underK2
        )
      ).toBe(true);

      // The queued k2 message was cancelled by the guard.
      const cancelled = (await admin()`
        SELECT status FROM awcms_email_messages WHERE id = ${queued[0]!.id}
      `) as { status: string }[];

      expect(cancelled[0]!.status).toBe("suppressed");
    } finally {
      process.env.EMAIL_RECIPIENT_HASH_KEYS = savedRing;
    }
  });

  test("#1829 M-1 residual: an event under the ACTIVE key (message purged) also cancels mail still queued under an OLDER form; a queue past the scan limit is refused", async () => {
    if (!handlerReady) return;

    await issue(world);
    const review = (id: string) =>
      authed(reviewEvent, world, {
        method: "POST",
        path: `/api/v1/email/provider-events/${id}/review`,
        params: { id },
        body: { decision: "confirm" }
      });
    const savedRing = process.env.EMAIL_RECIPIENT_HASH_KEYS;
    const ringKey2 = randomBytes(32).toString("base64");
    const address = "residual.reader@recipient.example";
    const stranger = "residual.stranger@recipient.example";
    const queueRow = async (to: string, hash: string) =>
      (
        (await admin()`
        INSERT INTO awcms_email_messages
          (tenant_id, category, template_key, to_address, to_address_hash,
           to_address_masked, subject, purpose)
        VALUES (${world.tenantId}, 'system.announcement', 'system.announcement',
                ${to}, ${hash}, 'r***', 'Hi', 'transactional')
        RETURNING id
      `) as { id: string }[]
      )[0]!.id;
    const statusOf = async (id: string) =>
      (
        (await admin()`SELECT status FROM awcms_email_messages WHERE id = ${id}`) as {
          status: string;
        }[]
      )[0]!.status;
    // Queued BEFORE the rotation: under k1, and under the legacy unkeyed value.
    const underK1 = emailRecipientHashesFor(world.tenantId, address)!.primary;
    const k1Queued = await queueRow(address, underK1);
    const legacyQueued = await queueRow(address, hashIdentifierValue(address));
    const strangerQueued = await queueRow(
      stranger,
      emailRecipientHashesFor(world.tenantId, stranger)!.primary
    );

    process.env.EMAIL_RECIPIENT_HASH_KEYS = `k2:${ringKey2},${savedRing}`;

    try {
      const underK2 = emailRecipientHashesFor(world.tenantId, address)!.primary;
      const message = await sentMessageWithHash(
        world,
        "mk-res-1",
        address,
        underK2
      );
      const event = await pendingEventWithHash(world, message, underK2);

      await admin()`DELETE FROM awcms_email_messages WHERE id = ${message}`;

      // Past the scan limit the answer is a refusal, not a guess.
      await admin()`
        INSERT INTO awcms_email_messages
          (tenant_id, category, template_key, to_address, to_address_hash,
           to_address_masked, subject, purpose)
        SELECT ${world.tenantId}, 'system.announcement', 'system.announcement',
               'bulk' || g || '@recipient.example', 'k2:' || md5(g::text) || md5(g::text),
               'b***', 'Hi', 'transactional'
        FROM generate_series(1, ${EVENT_QUEUE_SCAN_LIMIT}) AS g
      `;

      const refused = await review(event);

      expect(refused.status).toBe(409);
      expect(refused.body.error?.code).toBe("ADDRESS_UNAVAILABLE");
      expect(await statusOf(k1Queued)).toBe("queued");

      await admin()`
        DELETE FROM awcms_email_messages
        WHERE tenant_id = ${world.tenantId} AND to_address LIKE 'bulk%'
      `;

      expect((await review(event)).status).toBe(200);
      expect(await statusOf(k1Queued)).toBe("suppressed");
      expect(await statusOf(legacyQueued)).toBe("suppressed");
      expect(await statusOf(strangerQueued)).toBe("queued");
    } finally {
      process.env.EMAIL_RECIPIENT_HASH_KEYS = savedRing;
    }
  });

  test("#1663 (sql/840): the event's recipient hash admits the keyed and the unkeyed shapes and nothing else", async () => {
    if (!handlerReady) return;

    await issue(world);
    const message = await sentMessage(world, "mk-chk");
    const attempt = async (hash: string): Promise<string> => {
      try {
        await pendingEventWithHash(world, message, hash);

        return "inserted";
      } catch (error) {
        return String((error as { errno?: unknown }).errno ?? "error");
      }
    };

    expect(await attempt("k1:" + "a".repeat(64))).toBe("inserted");
    expect(await attempt("a".repeat(64))).toBe("inserted");
    expect(await attempt("abcdefgh:" + "c".repeat(64))).toBe("inserted");

    // Not a key id, not 64 hex, an uppercase key id, a bare prefix, a sentinel.
    for (const bad of [
      "K1:" + "a".repeat(64),
      "k1:" + "a".repeat(63),
      "abcdefghi:" + "a".repeat(64),
      "k1:",
      "[erased]-1",
      "x".repeat(64)
    ]) {
      expect(await attempt(bad)).toBe("23514");
    }
  });
});
