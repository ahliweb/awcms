/**
 * Issue #2449: `DELETE /api/v1/newsletter/subscribers/{id}` removes an address.
 * A suppressed one stays refused through a keyed hash, and the public form
 * answers the same as before. Through the real handlers and PostgreSQL. Gated on
 * `DATABASE_URL` (harness section Gating).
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

import { countEmailRecipientHashesByKeyId } from "../../scripts/lib/email-recipient-hash-readiness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { resetRateLimitForTests } from "../../src/lib/security/rate-limit";
import { legalHoldGuardPortAdapter } from "../../src/lib/retention/manual-erasure-legal-hold";
import { emailRecipientHashesFor } from "../../src/modules/email/domain/email-recipient-hash";
import {
  removeSubscriber,
  subscribe,
  unsubscribeByToken
} from "../../src/modules/newsletter/application/subscriber-directory";
import { NEWSLETTER_CONFIRMATION_TEMPLATE_KEY } from "../../src/modules/newsletter/domain/newsletter-mail";
import { hashSubscriptionToken } from "../../src/modules/newsletter/domain/subscription-token";
import { POST as login } from "../../src/pages/api/v1/auth/login";
import { POST as subscribeRoute } from "../../src/pages/api/v1/newsletter/subscribe";
import { DELETE as removeRoute } from "../../src/pages/api/v1/newsletter/subscribers/[id]/index";
import { POST as suppressRoute } from "../../src/pages/api/v1/newsletter/subscribers/[id]/suppress";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import {
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  getHandlerDatabaseClient,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";

const OWNER = "owner-2449@example.test";
const PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const READER = "reader-2449@example.test";
const key = (id: string) => `${id}:${randomBytes(32).toString("base64")}`;
const OLD_KEY = key("k1");
const NEW_RING = `${key("k2")},${OLD_KEY}`;

type Row = Record<string, unknown> & { id: string; status: string };

let tenantId = "";
let ownerId = "";
let headers: Record<string, string>;
let savedRing: string | undefined;

const admin = () => getHandlerAdminSql();
const asApp = <T>(run: (tx: Bun.SQL) => Promise<T>) =>
  withTenantOrThrow(getHandlerDatabaseClient(), tenantId, run);

async function rows(): Promise<Row[]> {
  return (await admin()`
    SELECT * FROM awcms_newsletter_subscribers
    WHERE tenant_id = ${tenantId} ORDER BY created_at, id
  `) as Row[];
}

async function mails(): Promise<{ status: string; to_address: string }[]> {
  return (await admin()`
    SELECT status, to_address FROM awcms_email_messages
    WHERE tenant_id = ${tenantId} ORDER BY created_at, id
  `) as { status: string; to_address: string }[];
}

async function signUp(email = READER) {
  resetRateLimitForTests();

  return invoke<unknown>(subscribeRoute, {
    method: "POST",
    path: "/api/v1/newsletter/subscribe",
    headers: { "content-type": "application/json" },
    body: { email },
    locals: { correlationId: crypto.randomUUID() }
  });
}

/** One row in the wanted state, written beside the public path. */
async function reader(
  status: string,
  email = READER,
  tokenHash = "unused"
): Promise<string> {
  const past = new Date(Date.now() - 86_400_000).toISOString();
  const done = status === "pending" ? null : past;
  const [row] = (await admin()`
    INSERT INTO awcms_newsletter_subscribers
      (tenant_id, email, email_normalized, status, source, locale,
       confirmation_sent_at, confirmed_at, consent_at, consent_ip_hash,
       unsubscribe_token_hash, unsubscribed_at, suppressed_at,
       suppression_reason)
    VALUES (${tenantId}, ${email}, ${email}, ${status}, 'import of a list', 'id',
            ${past}, ${done}, ${done}, ${done ? "ip" : null}, ${tokenHash},
            ${status === "unsubscribed" ? past : null},
            ${status === "suppressed" ? past : null},
            ${status === "suppressed" ? `asked by ${email}` : null})
    RETURNING id
  `) as { id: string }[];

  return row!.id;
}

function remove(
  id: string,
  idempotencyKey: string | null = crypto.randomUUID()
) {
  return invoke<{
    data?: Record<string, unknown>;
    error?: { code: string };
  }>(removeRoute, {
    method: "DELETE",
    path: `/api/v1/newsletter/subscribers/${id}`,
    params: { id },
    headers: {
      ...headers,
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {})
    },
    locals: { correlationId: crypto.randomUUID() }
  });
}

const audits = async () =>
  (await admin()`
    SELECT action, message, resource_id, attributes::text AS attributes
    FROM awcms_audit_events
    WHERE tenant_id = ${tenantId} AND module_key = 'newsletter'
    ORDER BY created_at, id
  `) as {
    action: string;
    message: string;
    resource_id: string;
    attributes: string;
  }[];

const suite = integrationEnabled ? describe : describe.skip;

suite("an operator removes a newsletter address (#2449)", () => {
  beforeAll(async () => {
    savedRing = process.env.EMAIL_RECIPIENT_HASH_KEYS;
    await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    if (savedRing === undefined) delete process.env.EMAIL_RECIPIENT_HASH_KEYS;
    else process.env.EMAIL_RECIPIENT_HASH_KEYS = savedRing;

    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    process.env.EMAIL_RECIPIENT_HASH_KEYS = OLD_KEY;
    await resetHandlerDatabase();
    const setup = await invoke<{ data: { tenantId: string } }>(
      setupInitialize,
      {
        method: "POST",
        path: "/api/v1/setup/initialize",
        headers: { "content-type": "application/json" },
        body: {
          tenantName: "News",
          tenantCode: "news-2449",
          officeCode: "hq",
          officeName: "HQ",
          ownerLoginIdentifier: OWNER,
          ownerPassword: PASSWORD,
          ownerDisplayName: "Owner"
        }
      }
    );
    tenantId = setup.body.data.tenantId;
    headers = {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId
    };
    const session = await invoke<{ data: { token: string } }>(login, {
      method: "POST",
      path: "/api/v1/auth/login",
      headers,
      body: { loginIdentifier: OWNER, password: PASSWORD }
    });
    headers.authorization = `Bearer ${session.body.data.token}`;
    ownerId = (
      (await admin()`
        SELECT id FROM awcms_tenant_users WHERE tenant_id = ${tenantId}
      `) as { id: string }[]
    )[0]!.id;
    await admin()`
      INSERT INTO awcms_email_templates
        (tenant_id, template_key, name, subject_template, text_body_template,
         created_by, updated_by)
      VALUES (${tenantId}, ${NEWSLETTER_CONFIRMATION_TEMPLATE_KEY}, 'n',
              ${{ en: "s", id: "s" }}::jsonb, ${{ en: "b", id: "b" }}::jsonb,
              ${ownerId}, ${ownerId})
      ON CONFLICT (tenant_id, template_key) WHERE deleted_at IS NULL DO NOTHING
    `;
  });

  for (const status of ["pending", "active", "unsubscribed"]) {
    test(`${status}: the row goes, and the person can subscribe again`, async () => {
      const id = await reader(status);
      const removed = await remove(id);

      expect(removed.status).toBe(200);
      expect(removed.body.data).toEqual({ id, stillRefused: false });
      expect(await rows()).toEqual([]);

      await signUp();
      expect((await rows()).map((row) => row.status)).toEqual(["pending"]);
      expect(await mails()).toEqual([{ status: "queued", to_address: READER }]);
    });
  }

  test("suppressed: only a keyed hash stays, and the address stays refused", async () => {
    const id = await reader("suppressed");
    const unknown = await signUp("somebody-else@example.test");
    const before = await signUp();
    const removed = await remove(id);
    const after = await signUp();

    expect(removed.body.data).toEqual({ id, stillRefused: true });
    // The same answer for an unknown, a suppressed and a removed address.
    expect({ status: after.status, body: after.body }).toEqual({
      status: before.status,
      body: before.body
    });
    expect({ status: after.status, body: after.body }).toEqual({
      status: unknown.status,
      body: unknown.body
    });

    const kept = (await rows()).find((row) => row.id === id)!;
    expect(kept).toMatchObject({
      status: "suppressed",
      email: null,
      email_normalized: null,
      email_hash: emailRecipientHashesFor(tenantId, READER)!.primary,
      source: "removed",
      suppression_reason: "removed",
      locale: null,
      confirmation_token_hash: null,
      confirmation_sent_at: null,
      confirmed_at: null,
      consent_at: null,
      consent_ip_hash: null,
      unsubscribed_at: null
    });
    expect(kept.unsubscribe_token_hash).not.toBe("unused");
    expect(JSON.stringify(kept)).not.toContain(READER);
    expect(await rows()).toHaveLength(2);
    expect((await mails()).map((mail) => mail.to_address)).toEqual([
      "somebody-else@example.test"
    ]);
  });

  test("the hash is found after the key was rotated, and counts as in use", async () => {
    await remove(await reader("suppressed"));
    process.env.EMAIL_RECIPIENT_HASH_KEYS = NEW_RING;
    await signUp();

    expect(await rows()).toHaveLength(1);
    expect(await mails()).toEqual([]);
    expect(
      await countEmailRecipientHashesByKeyId(
        getHandlerDatabaseClient(),
        tenantId
      )
    ).toEqual({ k1: 1 });
  });

  test("without a key a suppressed address is not removed, any other one is", async () => {
    const suppressed = await reader("suppressed");
    const active = await reader("active", "other-2449@example.test");
    delete process.env.EMAIL_RECIPIENT_HASH_KEYS;
    const refused = await remove(suppressed, "same-key");

    expect(refused.status).toBe(503);
    expect(refused.body.error!.code).toBe("KEY_RING_UNAVAILABLE");
    expect((await rows())[0]!.email).toBe(READER);
    expect((await remove(active)).status).toBe(200);

    // The refusal was not stored: the same key works once there is a ring.
    process.env.EMAIL_RECIPIENT_HASH_KEYS = OLD_KEY;
    expect((await remove(suppressed, "same-key")).status).toBe(200);
  });

  test("without a key no address is stored while a removed one cannot be recognized", async () => {
    delete process.env.EMAIL_RECIPIENT_HASH_KEYS;
    const before = await signUp("early-2449@example.test");
    expect(await rows()).toHaveLength(1);

    process.env.EMAIL_RECIPIENT_HASH_KEYS = OLD_KEY;
    await remove(await reader("suppressed"));
    const kept = await rows();
    delete process.env.EMAIL_RECIPIENT_HASH_KEYS;

    for (const email of [READER, "somebody-else@example.test"]) {
      const answer = await signUp(email);

      expect({ status: answer.status, body: answer.body }).toEqual({
        status: before.status,
        body: before.body
      });
    }
    expect(await rows()).toEqual(kept);
    expect(await mails()).toEqual([]);

    // With the key back, only the removed address is still refused.
    process.env.EMAIL_RECIPIENT_HASH_KEYS = OLD_KEY;
    await signUp();
    expect(await rows()).toEqual(kept);
    await signUp("somebody-else@example.test");
    expect(await rows()).toHaveLength(3);
  });

  for (const descriptor of [null, "newsletter.subscribers"]) {
    test(`a legal hold on ${descriptor ?? "the tenant"} stops it`, async () => {
      const id = await reader("active");
      await admin()`
        INSERT INTO awcms_data_lifecycle_legal_holds
          (tenant_id, descriptor_key, scope_description, reason,
           authority_reference, requested_by)
        VALUES (${tenantId}, ${descriptor}, 'scope', 'reason long enough',
                'ref-1', ${ownerId})
      `;
      const refused = await remove(id);

      expect(refused.status).toBe(409);
      expect(refused.body.error!.code).toBe("LEGAL_HOLD_ACTIVE");
      expect(await rows()).toHaveLength(1);
      expect((await audits()).map((entry) => entry.action)).toEqual([
        "newsletter.subscriber.removal_refused_legal_hold"
      ]);
    });
  }

  test("a confirmation mail that still waits is cancelled, other mail is not", async () => {
    await signUp();
    const [row] = await rows();
    await admin()`
      INSERT INTO awcms_email_messages
        (tenant_id, correlation_id, category, template_key, to_address,
         to_address_hash, to_address_masked, subject, variables, purpose)
      VALUES (${tenantId}, 'c', 'system.announcement', 'system.announcement',
              ${READER}, 'h', 'm', 's', '{}'::jsonb, 'transactional')
    `;
    await remove(row!.id);

    expect((await mails()).map((mail) => mail.status)).toEqual([
      "cancelled",
      "queued"
    ]);
  });

  test("the audit entry names no address, and a repeat changes nothing", async () => {
    const id = await reader("suppressed");
    const idempotencyKey = crypto.randomUUID();
    const first = await remove(id, idempotencyKey);
    const replay = await remove(id, idempotencyKey);

    expect(replay.body).toEqual(first.body);
    const entries = await audits();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      action: "newsletter.subscriber.removed",
      resource_id: id
    });
    expect(JSON.parse(entries[0]!.attributes)).toEqual({
      statusBefore: "suppressed",
      stillRefused: true,
      cancelledMails: 0
    });
    expect(JSON.stringify(entries)).not.toContain("@");

    const again = await remove(id);
    expect(again.status).toBe(409);
    expect(again.body.error!.code).toBe("SUBSCRIBER_ALREADY_REMOVED");
    // Suppressing it again would put a free text back into the emptied row.
    const suppressed = await invoke(suppressRoute, {
      method: "POST",
      path: `/api/v1/newsletter/subscribers/${id}/suppress`,
      params: { id },
      headers,
      body: { reason: READER },
      locals: { correlationId: crypto.randomUUID() }
    });
    expect(suppressed.status).toBe(404);
    expect((await rows())[0]!.suppression_reason).toBe("removed");
  });

  test("it needs its own permission, a known id and an Idempotency-Key", async () => {
    const id = await reader("active");

    expect((await remove(id, null)).body.error!.code).toBe(
      "IDEMPOTENCY_REQUIRED"
    );
    expect((await remove("not-an-id")).status).toBe(404);
    expect((await remove(crypto.randomUUID())).status).toBe(404);
    await admin()`
      DELETE FROM awcms_role_permissions rp USING awcms_permissions p
      WHERE p.id = rp.permission_id AND p.module_key = 'newsletter'
        AND p.activity_code = 'subscribers' AND p.action = 'delete'
    `;
    expect((await remove(id)).status).toBe(403);
    expect(await rows()).toHaveLength(1);
  });

  test("an address of another tenant is not found", async () => {
    const id = await reader("active");
    const other = crypto.randomUUID();
    await admin()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
      VALUES (${other}, 'other-2449', 'Other', 'active')
    `;
    const outcome = await withTenantOrThrow(
      getHandlerDatabaseClient(),
      other,
      (tx) =>
        removeSubscriber(tx, other, ownerId, id, legalHoldGuardPortAdapter)
    );

    expect(outcome).toEqual({ outcome: "not_found" });
    expect(await rows()).toHaveLength(1);
  });

  test("a sign-up at the same moment as the removal is refused too", async () => {
    const id = await reader("suppressed");
    let release = (): void => {};
    let removed = (): void => {};
    const mayCommit = new Promise<void>((resolve) => (release = resolve));
    const didRemove = new Promise<void>((resolve) => (removed = resolve));
    const removal = asApp(async (tx) => {
      await removeSubscriber(
        tx,
        tenantId,
        ownerId,
        id,
        legalHoldGuardPortAdapter
      );
      removed();
      await mayCommit;
    });
    await didRemove;
    const signUpNow = asApp((tx) =>
      subscribe(
        tx,
        tenantId,
        { email: READER, emailNormalized: READER, locale: null },
        "public_form",
        900
      )
    );
    await Bun.sleep(300);
    release();
    await removal;

    expect(await signUpNow).toEqual({ confirmationToken: null });
    expect(await rows()).toHaveLength(1);
  });

  test("using the unsubscribe link again does not start the year again", async () => {
    const link = "a-link-from-an-old-mail";
    await reader("active", READER, hashSubscriptionToken(link));
    const leave = () =>
      asApp((tx) =>
        unsubscribeByToken(tx, tenantId, hashSubscriptionToken(link))
      );

    expect(await leave()).toBe(true);
    await admin()`
      UPDATE awcms_newsletter_subscribers
      SET unsubscribed_at = now() - interval '300 days'
    `;
    const first = (await rows())[0]!.unsubscribed_at;
    expect(await leave()).toBe(false);
    expect((await rows())[0]!.unsubscribed_at).toEqual(first);
    expect(await audits()).toHaveLength(1);
  });
});
