/**
 * A mail's subject is rendered when the mail is queued and its body when the
 * mail is sent. Both have to be in the tenant's language (Issue #2255).
 *
 * The real senders, the real adapter, the default templates and the real
 * dispatcher run here, so the two halves meet the way they do in production.
 * Only the mail provider is a stand-in, which keeps what it is given.
 *
 * Gated on `DATABASE_URL` (harness §Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { createEmailAuthNotificationAdapter } from "../../src/modules/email/application/auth-notification-port-adapter";
import { dispatchEmailQueue } from "../../src/modules/email/application/email-dispatch";
import { seedDefaultEmailTemplates } from "../../src/modules/email/application/email-template-directory";
import { DEFAULT_EMAIL_TEMPLATES } from "../../src/modules/email/domain/email-default-templates";
import type {
  EmailMessage,
  EmailProvider
} from "../../src/modules/email/domain/email-provider-contract";
import { createInvitation } from "../../src/modules/identity-access/application/invitation-admin";
import { notifyMfaChange } from "../../src/modules/identity-access/application/mfa-security-notice";
import { requestPasswordReset } from "../../src/modules/identity-access/application/password-reset";

const suite = integrationEnabled ? describe : describe.skip;

const TENANT = "f2255000-0000-4000-8000-000000000001";
const MEMBER = "f2255000-0000-4000-8000-000000000002";
const LOGIN = "dana@example.test";
const DISPATCH_ENV = {
  EMAIL_ENABLED: "true",
  EMAIL_PROVIDER: "log",
  EMAIL_FROM_ADDRESS: "noreply@deployment.test",
  EMAIL_FROM_NAME: "Deployment"
} as unknown as NodeJS.ProcessEnv;

/** What a recipient reads first: the subject and the opening line of the body. */
type Opening = { subject: string; greeting: string };

const INDONESIAN: readonly Opening[] = [
  { subject: "Atur ulang kata sandi Anda", greeting: "Halo Dana Example," },
  {
    subject: "Dana Example mengundang Anda ke Example Shop",
    greeting: "Halo New Colleague,"
  },
  {
    subject: "Pemberitahuan keamanan akun Anda",
    greeting: "Halo Dana Example,"
  }
];
const ENGLISH: readonly Opening[] = [
  {
    subject: "Dana Example invited you to Example Shop",
    greeting: "Hi New Colleague,"
  },
  { subject: "Reset your password", greeting: "Hi Dana Example," },
  { subject: "Security notice for your account", greeting: "Hi Dana Example," }
];

/** One member who signs in with a password, and the default templates. */
async function seedTenant(defaultLocale: string): Promise<string> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, default_locale)
    VALUES (${TENANT}, 'mail-language', 'Example Shop', ${defaultLocale})
  `;
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', 'Dana Example')
    RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities
      (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile[0]!.id}, ${LOGIN}, 'x')
    RETURNING id
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
    VALUES (${MEMBER}, ${TENANT}, ${identity[0]!.id})
  `;
  await withTenantOrThrow(getRuntimeSql(), TENANT, (tx) =>
    seedDefaultEmailTemplates(tx, TENANT, MEMBER, DEFAULT_EMAIL_TEMPLATES)
  );

  return identity[0]!.id;
}

/** One mail to an address without an account, and two to the member's account. */
async function queueAuthMail(identityId: string): Promise<void> {
  const notifications = createEmailAuthNotificationAdapter();
  const now = new Date();

  await withTenantOrThrow(getRuntimeSql(), TENANT, async (tx) => {
    const reset = await requestPasswordReset(tx, TENANT, LOGIN, now, {
      tokenTtlMinutes: 30,
      resetUrlBase: "https://example.test/reset-password",
      notifications
    });
    const invitation = await createInvitation(
      tx,
      TENANT,
      MEMBER,
      {
        loginIdentifier: "colleague@example.test",
        displayName: "New Colleague",
        roleIds: [],
        skipEmailConfirmation: false
      },
      now,
      {
        tokenTtlHours: 168,
        invitationUrlBase: "https://example.test/accept-invitation",
        notifications
      }
    );
    const notice = await notifyMfaChange(tx, {
      tenantId: TENANT,
      identityId,
      kind: "enrolled",
      notifications,
      occurredAt: now,
      clientIp: "203.0.113.7"
    });

    expect(reset.outcome).toBe("enqueued");
    expect(invitation).toMatchObject({
      outcome: "created",
      delivery: "queued"
    });
    expect(notice).toEqual({ delivered: true });
  });
}

async function queuedSubjects(): Promise<string[]> {
  const rows = (await getAdminSql()`
    SELECT subject FROM awcms_email_messages WHERE tenant_id = ${TENANT}
  `) as { subject: string }[];

  return rows.map((row) => row.subject).sort();
}

/** Sends the queue and returns how each delivered mail opens. */
async function deliver(): Promise<Opening[]> {
  const received: EmailMessage[] = [];
  const provider: EmailProvider = {
    async send(message) {
      received.push(message);
      return { ok: true };
    },
    async healthCheck() {
      return { ok: true };
    }
  };

  await dispatchEmailQueue(getAdminSql(), TENANT, {
    env: DISPATCH_ENV,
    now: new Date(Date.now() + 1000),
    resolveProvider: () => provider
  });

  return received
    .map((message) => ({
      subject: message.subject,
      greeting: message.textBody!.split("\n")[0]!
    }))
    .sort((a, b) => (a.subject < b.subject ? -1 : 1));
}

suite("auth mail is written in one language (#2255)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
  });

  for (const { defaultLocale, expected } of [
    { defaultLocale: "id", expected: INDONESIAN },
    { defaultLocale: "en", expected: ENGLISH },
    // No default template is written in Malay: both halves fall back to English.
    { defaultLocale: "ms", expected: ENGLISH }
  ]) {
    test(`tenant language "${defaultLocale}"`, async () => {
      await queueAuthMail(await seedTenant(defaultLocale));

      expect(await queuedSubjects()).toEqual(
        expected.map((mail) => mail.subject)
      );
      expect(await deliver()).toEqual([...expected]);
    });
  }
});
