/**
 * One mail, one language (Issue #2315).
 *
 * The title of a mail is written when it is queued and the body when it is
 * sent. Each test here goes through the real route and then the real
 * dispatcher, and reads both from the message the provider was handed.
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
import { resetProviderCircuitBreakersForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { dispatchEmailQueue } from "../../src/modules/email/application/email-dispatch";
import { createEmailWorkflowNotificationAdapter } from "../../src/modules/email/application/workflow-notification-port-adapter";
import type {
  EmailMessage,
  EmailProvider
} from "../../src/modules/email/domain/email-provider-contract";
import { NEWSLETTER_CONFIRMATION_TEMPLATE_KEY } from "../../src/modules/newsletter/domain/newsletter-mail";
import { POST as login } from "../../src/pages/api/v1/auth/login";
import { POST as previewTemplate } from "../../src/pages/api/v1/email/templates/[id]/preview";
import { POST as announce } from "../../src/pages/api/v1/email/announcements/index";
import { POST as preview } from "../../src/pages/api/v1/email/announcements/preview";
import { POST as subscribe } from "../../src/pages/api/v1/newsletter/subscribe";
import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";

const OWNER = "mail-owner@example.test";
const OWNER_PASSWORD = randomBytes(12).toString("hex") + "-Aa1!";
const ENGLISH = { subject: "English title", text: "English body" };
const INDONESIAN = { subject: "Judul Indonesia", text: "Isi Indonesia" };
const DISPATCH_ENV = {
  EMAIL_ENABLED: "true",
  EMAIL_PROVIDER: "log",
  EMAIL_FROM_ADDRESS: "noreply@deployment.test",
  EMAIL_FROM_NAME: "Deployment"
} as unknown as NodeJS.ProcessEnv;

const admin = () => getHandlerAdminSql();
let handlerReady = false;
let savedRing: string | undefined;
let tenantId = "";
let token = "";
let ownerId = "";

async function setTenantLocale(locale: string): Promise<void> {
  await admin()`
    UPDATE awcms_tenants SET default_locale = ${locale} WHERE id = ${tenantId}
  `;
}

function post(
  route: typeof announce,
  path: string,
  body: Record<string, unknown>
) {
  return invoke<{
    data: {
      recipientCount: number;
      sample: { subject: string; textBody: string };
    };
  }>(route, {
    method: "POST",
    path,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      "x-awcms-tenant-id": tenantId,
      "idempotency-key": crypto.randomUUID()
    },
    body
  });
}

const announcement = (locale?: string) => ({
  templateKey: "system.announcement",
  variables: {},
  target: { type: "users", userIds: [ownerId] },
  ...(locale === undefined ? {} : { locale })
});

/** Both templates with the Indonesian body removed, or put back. */
async function setIndonesianBody(present: boolean): Promise<void> {
  await admin()`
    UPDATE awcms_email_templates
    SET text_body_template = ${
      present ? { en: ENGLISH.text, id: INDONESIAN.text } : { en: ENGLISH.text }
    }::jsonb
    WHERE tenant_id = ${tenantId}
      AND template_key IN ('system.announcement', ${NEWSLETTER_CONFIRMATION_TEMPLATE_KEY})
  `;
}

async function sendAnnouncement(locale?: string): Promise<void> {
  const result = await post(
    announce,
    "/api/v1/email/announcements",
    announcement(locale)
  );

  expect(result.status).toBe(200);
  expect(result.body.data.recipientCount).toBe(1);
}

async function previewed(locale?: string) {
  const result = await post(
    preview,
    "/api/v1/email/announcements/preview",
    announcement(locale)
  );

  expect(result.status).toBe(200);

  const { subject, textBody } = result.body.data.sample;

  return { subject, text: textBody };
}

async function subscribeReader(locale?: string): Promise<void> {
  const result = await invoke(subscribe, {
    method: "POST",
    path: "/api/v1/newsletter/subscribe",
    headers: { "content-type": "application/json" },
    body: {
      email: "reader@example.test",
      ...(locale === undefined ? {} : { locale })
    },
    locals: { correlationId: crypto.randomUUID() }
  });

  expect(result.status).toBe(200);
}

/** Runs the dispatcher once and returns the title and body of every mail it sent. */
async function delivered() {
  const sent: { subject: string; text: string | undefined }[] = [];
  const provider: EmailProvider = {
    async send(message: EmailMessage) {
      sent.push({ subject: message.subject, text: message.textBody });

      return { ok: true, providerMessageId: `m-${sent.length}` };
    },
    async healthCheck() {
      return { ok: true };
    }
  };

  await dispatchEmailQueue(admin(), tenantId, {
    env: DISPATCH_ENV,
    now: new Date(Date.now() + 1000),
    resolveProvider: () => provider
  });

  return sent;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("title and body of one mail (Issue #2315)", () => {
  beforeAll(async () => {
    savedRing = process.env.EMAIL_RECIPIENT_HASH_KEYS;
    process.env.EMAIL_RECIPIENT_HASH_KEYS = `k1:${randomBytes(32).toString("base64")}`;
    handlerReady = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    if (savedRing === undefined) delete process.env.EMAIL_RECIPIENT_HASH_KEYS;
    else process.env.EMAIL_RECIPIENT_HASH_KEYS = savedRing;

    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    if (!handlerReady) return;
    resetProviderCircuitBreakersForTests();
    await resetHandlerDatabase();

    const setup = await invoke<{ data: { tenantId: string } }>(
      setupInitialize,
      {
        method: "POST",
        path: "/api/v1/setup/initialize",
        headers: { "content-type": "application/json" },
        body: {
          tenantName: "Mail Co",
          tenantCode: "mail-co",
          officeCode: "hq",
          officeName: "HQ",
          ownerLoginIdentifier: OWNER,
          ownerPassword: OWNER_PASSWORD,
          ownerDisplayName: "Owner"
        }
      }
    );

    expect(setup.status).toBe(200);
    tenantId = setup.body.data.tenantId;

    const session = await invoke<{ data: { token: string } }>(login, {
      method: "POST",
      path: "/api/v1/auth/login",
      headers: {
        "content-type": "application/json",
        "x-awcms-tenant-id": tenantId
      },
      body: { loginIdentifier: OWNER, password: OWNER_PASSWORD }
    });

    token = session.body.data.token;
    ownerId = (
      (await admin()`
        SELECT id FROM awcms_tenant_users WHERE tenant_id = ${tenantId}
      `) as { id: string }[]
    )[0]!.id;

    for (const key of [
      "system.announcement",
      NEWSLETTER_CONFIRMATION_TEMPLATE_KEY
    ]) {
      await admin()`
        INSERT INTO awcms_email_templates
          (tenant_id, template_key, name, subject_template, text_body_template,
           created_by, updated_by)
        VALUES (${tenantId}, ${key}, ${key},
                ${{ en: ENGLISH.subject, id: INDONESIAN.subject }}::jsonb,
                ${{ en: ENGLISH.text, id: INDONESIAN.text }}::jsonb,
                ${ownerId}, ${ownerId})
        ON CONFLICT (tenant_id, template_key) WHERE deleted_at IS NULL
        DO UPDATE SET subject_template = EXCLUDED.subject_template,
                      text_body_template = EXCLUDED.text_body_template
      `;
    }

    await setTenantLocale("id");
  });

  test("an announcement without a locale, and its preview, are in the tenant's language", async () => {
    if (!handlerReady) return;

    expect(await previewed()).toEqual(INDONESIAN);
    await sendAnnouncement();
    expect(await delivered()).toEqual([INDONESIAN]);
  });

  test("an announcement that asks for English, and its preview, are in English", async () => {
    if (!handlerReady) return;

    expect(await previewed("en")).toEqual(ENGLISH);
    await sendAnnouncement("en");
    expect(await delivered()).toEqual([ENGLISH]);
  });

  test("a newsletter reader gets the confirmation in the language they asked for, or the tenant's", async () => {
    if (!handlerReady) return;

    await subscribeReader("en");
    expect(await delivered()).toEqual([ENGLISH]);

    await admin()`DELETE FROM awcms_newsletter_subscribers`;
    await subscribeReader();
    expect(await delivered()).toEqual([INDONESIAN]);

    // A region does not change the language of a template.
    await admin()`DELETE FROM awcms_newsletter_subscribers`;
    await setTenantLocale("en");
    await subscribeReader("id-ID");
    expect(await delivered()).toEqual([INDONESIAN]);
  });

  test("a queued mail keeps its language when the tenant changes its own", async () => {
    if (!handlerReady) return;

    await sendAnnouncement();
    await subscribeReader();
    await setTenantLocale("en");
    expect(await delivered()).toEqual([INDONESIAN, INDONESIAN]);
  });

  test("a template without the language in every field gives a mail in English, title and body", async () => {
    if (!handlerReady) return;

    await setIndonesianBody(false);
    expect(await previewed()).toEqual(ENGLISH);
    await sendAnnouncement();
    await sendAnnouncement("id");
    expect(await delivered()).toEqual([ENGLISH, ENGLISH]);
  });

  test("a template that gets the missing language while a mail waits does not split that mail", async () => {
    if (!handlerReady) return;

    await setIndonesianBody(false);
    await sendAnnouncement();
    await subscribeReader("id");
    await setIndonesianBody(true);
    expect(await delivered()).toEqual([ENGLISH, ENGLISH]);
  });

  test("the template preview shows the language a mail would have, and names it", async () => {
    if (!handlerReady) return;

    const id = (
      (await admin()`
        SELECT id FROM awcms_email_templates
        WHERE tenant_id = ${tenantId} AND template_key = 'system.announcement'
      `) as { id: string }[]
    )[0]!.id;
    const shown = async (locale?: string) => {
      const result = await invoke<{
        data: { locale: string; subject: string; textBody: string };
      }>(previewTemplate, {
        method: "POST",
        path: `/api/v1/email/templates/${id}/preview`,
        params: { id },
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          "x-awcms-tenant-id": tenantId
        },
        body: locale === undefined ? {} : { locale }
      });

      expect(result.status).toBe(200);

      const { subject, textBody } = result.body.data;

      return { locale: result.body.data.locale, subject, text: textBody };
    };

    expect(await shown()).toEqual({ locale: "en", ...ENGLISH });
    expect(await shown("id-ID")).toEqual({ locale: "id", ...INDONESIAN });
    await setIndonesianBody(false);
    expect(await shown("id")).toEqual({ locale: "en", ...ENGLISH });
  });

  test("the usual spellings of a language are understood", async () => {
    if (!handlerReady) return;

    await setTenantLocale("en");

    for (const value of ["ID", "id_ID", " id ", "ID-id"]) {
      expect(await previewed(value), value).toEqual(INDONESIAN);
      await sendAnnouncement(value);
      expect(await delivered(), value).toEqual([INDONESIAN]);
    }
  });

  test("a value that is no language is written in English, title and body", async () => {
    if (!handlerReady) return;

    for (const value of ["english", "fr", "i d", "i", "x".repeat(300)]) {
      expect(await previewed(value)).toEqual(ENGLISH);
      await sendAnnouncement(value);
      expect(await delivered()).toEqual([ENGLISH]);
    }
  });

  test("a row without a language is sent in the tenant's language, and a workflow notification still queues one", async () => {
    if (!handlerReady) return;

    const queued = await withTenantOrThrow(
      getHandlerDatabaseClient(),
      tenantId,
      (tx) =>
        createEmailWorkflowNotificationAdapter().enqueueNotification(
          tx as unknown as Bun.SQL,
          {
            tenantId,
            templateKey: "system.announcement",
            variables: {},
            recipientTenantUserIds: [ownerId]
          }
        )
    );

    expect(queued.queued).toBe(1);
    expect(
      (await admin()`
        SELECT locale FROM awcms_email_messages WHERE tenant_id = ${tenantId}
      `) as unknown[]
    ).toEqual([{ locale: null }]);
    expect(await delivered()).toEqual([INDONESIAN]);
  });

  test("the database takes a two-letter language or none", async () => {
    if (!handlerReady) return;

    await sendAnnouncement("en");

    for (const value of ["", "EN", "eng", "id-ID"]) {
      const error = await assertRejected(
        admin()`UPDATE awcms_email_messages SET locale = ${value}`,
        `locale ${value}`
      );

      expect(String(error.message)).toContain("check constraint");
    }
  });
});
