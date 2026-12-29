/**
 * The notice before and after the erasure of an account 90 days after it was
 * deactivated (Issue #2405, `sql/1192` and `sql/1193`), against a real PostgreSQL. The
 * jobs run as `awcms_worker` and the approval goes through the decide route as
 * `awcms_app`, as in production.
 *
 * MUTATION PROOFS: every safeguard named here was taken out once and a test of this
 * file failed; the list is in the pull request.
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
  appRoleUrlForDatabase,
  createCookieJar,
  EPHEMERAL_DATABASE_NAME,
  getAdminSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  invoke,
  grantOutboundHoldToOwner,
  ownerDatabaseUrl,
  resetDatabase,
  setOutboundHold,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { closeDatabaseClients } from "../../src/lib/database/client";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { replayErasures } from "../../src/lib/retention/erasure-replay";
import {
  createLegalHold,
  releaseLegalHold
} from "../../src/modules/data-lifecycle/application/legal-hold-service";
import {
  listAccountErasureNoticeCandidates,
  readAccountErasureApprovals,
  runAccountErasureNotices
} from "../../src/modules/data-lifecycle/application/account-erasure-notices";
import type { ErasureNoticeDependencies } from "../../src/modules/data-lifecycle/application/erasure-notices";
import {
  isStillDueForRetentionAnonymization,
  proposeRetentionAnonymizations
} from "../../src/modules/data-lifecycle/application/retention-anonymization";
import {
  claimPendingErasure,
  createErasureRequest
} from "../../src/modules/data-lifecycle/application/subject-request-service";
import { dispatchEmailQueue } from "../../src/modules/email/application/email-dispatch";
import { cancelEmailMessage } from "../../src/modules/email/application/email-message-directory";
import { createErasureNoticeMailAdapter } from "../../src/modules/email/application/erasure-notice-mail-adapter";
import {
  erasureNoticeTemplate,
  erasureNoticeVariables
} from "../../src/modules/email/domain/email-erasure-notice";
import type {
  EmailMessage,
  EmailProvider
} from "../../src/modules/email/domain/email-provider-contract";
import {
  buildEmailRecipientHashes,
  requireEmailRecipientRing
} from "../../src/modules/email/domain/email-recipient-hash";
import { renderEmailTemplate } from "../../src/modules/email/domain/email-template-render";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import {
  ACCOUNT_ERASURE_NOTICE_FUNCTIONS,
  ACCOUNT_ERASURE_NOTIFIER_FLOOR_POLICIES
} from "../../scripts/lib/account-erasure-notice-readiness";
import { readErasureNoticeState } from "../../scripts/lib/erasure-notice-readiness";
import { findProfileErasureNoticeFindings } from "../../scripts/security-readiness";
import { maskIdentifierValue } from "../../src/modules/profile-identity/domain/identifier";
import { POST as decideRoute } from "../../src/pages/api/v1/data-lifecycle/subject-requests/[id]/decide";

const T1 = "e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1";
const T2 = "e2e2e2e2-e2e2-4e2e-8e2e-e2e2e2e2e2e2";
const DAY = 24;
const BEFORE = "system.account_erasure_notice_before";
const AFTER = "system.account_erasure_notice_after";

const MAIL_ON: ErasureNoticeDependencies = {
  mail: createErasureNoticeMailAdapter(true)
};
const MAIL_OFF: ErasureNoticeDependencies = {
  mail: createErasureNoticeMailAdapter(false)
};
/** The form of a keyed hash; the database cannot compute the real one. */
const HASH = `k1:${"0".repeat(64)}`;

type Account = { id: string; identityId: string; profileId: string };
type Checker = Account & { tenant: string; token: string };

let counter = 0;
const checkers = new Map<string, Checker>();

const context = (dryRun = false) => ({
  runId: crypto.randomUUID(),
  correlationId: "account-erasure-notices-test",
  signal: new AbortController().signal,
  dryRun
});

/** The SQLSTATE of the refusal, or "accepted". */
async function outcomeOf(
  sql: Bun.SQL,
  tenant: string,
  work: (tx: Bun.SQL) => Promise<unknown>
): Promise<string> {
  try {
    await withTenantOrThrow(sql, tenant, work, { workClass: "maintenance" });
  } catch (error) {
    return String((error as { errno?: string }).errno);
  }

  return "accepted";
}

async function setInactive(id: string, hours: number): Promise<void> {
  // The trigger stamps "now"; only a superuser can date the clock back.
  await getAdminSql().begin(async (tx) => {
    await tx.unsafe("SET LOCAL session_replication_role = replica");
    await tx`
      UPDATE awcms_tenant_users
      SET status = 'inactive',
          deactivated_at = now() - make_interval(hours => ${hours}::int)
      WHERE id = ${id}
    `;
  });
}

async function account(
  tenant: string,
  label: string,
  inactiveHours: number | null,
  options: { login?: string; locale?: "en" | "id" } = {}
): Promise<Account> {
  const admin = getAdminSql();
  counter += 1;
  const [profile] = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name, legal_name)
    VALUES (${tenant}, 'person', ${`Person ${label}`}, ${`Legal ${label}`})
    RETURNING id
  `) as { id: string }[];
  let principal: string | null = null;

  if (options.locale) {
    const [row] = (await admin`
      INSERT INTO awcms_principals (email_normalized)
      VALUES (${`principal-${counter}@example.test`}) RETURNING id
    `) as { id: string }[];
    principal = row!.id;
    await admin`
      INSERT INTO awcms_principal_preferences (principal_id, locale)
      VALUES (${principal}, ${options.locale})
    `;
  }

  const [identity] = (await admin`
    INSERT INTO awcms_identities
      (tenant_id, profile_id, login_identifier, password_hash, principal_id)
    VALUES (${tenant}, ${profile!.id},
            ${options.login ?? `${label.replaceAll(" ", "-")}@example.test`}, 'x',
            ${principal})
    RETURNING id
  `) as { id: string }[];
  const [user] = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenant}, ${identity!.id}) RETURNING id
  `) as { id: string }[];

  if (inactiveHours !== null) await setInactive(user!.id, inactiveHours);

  return { id: user!.id, identityId: identity!.id, profileId: profile!.id };
}

async function profileAddress(
  tenant: string,
  profileId: string,
  value: string
): Promise<void> {
  counter += 1;
  await getAdminSql()`
    INSERT INTO awcms_profile_identifiers
      (tenant_id, profile_id, identifier_type, normalized_value, value_hash, masked_value)
    VALUES (${tenant}, ${profileId}, 'email', ${value}, ${`hash-${counter}`}, 'x***')
  `;
}

/** Somebody who may approve an erasure and nothing else, with a session. */
async function checkerOf(tenant: string): Promise<Checker> {
  const known = checkers.get(tenant);

  if (known) return known;

  const admin = getAdminSql();
  const user = await account(tenant, `checker ${tenant[1]}`, null);
  const token = generateSessionToken();

  await admin`
    INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
    VALUES (${tenant}, ${user.identityId}, ${hashSessionToken(token)}, now() + interval '1 hour')
  `;
  const [role] = (await admin`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${tenant}, 'erasure-checker', 'Erasure checker') RETURNING id
  `) as { id: string }[];
  await admin`
    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    SELECT ${tenant}, ${role!.id}, id FROM awcms_permissions
    WHERE module_key = 'data_lifecycle' AND activity_code = 'subject_erasure'
      AND action = 'approve'
  `;
  await withTenantOrThrow(getRuntimeSql(), tenant, (tx) =>
    grantRolePolicy(tx, tenant, {
      tenantUserId: user.id,
      roleId: role!.id,
      grantedByTenantUserId: null,
      reason: "erasure checker fixture"
    })
  );

  const checker = { ...user, tenant, token };
  checkers.set(tenant, checker);

  return checker;
}

/** What the nightly proposer does, as the worker. */
async function propose(tenant: string, id: string): Promise<string> {
  await withTenantOrThrow(
    getWorkerRoleSql(),
    tenant,
    (tx) => proposeRetentionAnonymizations(tx, tenant, 100),
    { workClass: "maintenance" }
  );
  const rows = (await getAdminSql()`
    SELECT id FROM awcms_subject_requests
    WHERE subject_tenant_user_id = ${id} AND origin = 'retention_sweep'
    ORDER BY requested_at DESC LIMIT 1
  `) as { id: string }[];

  return rows[0]!.id;
}

async function decide(
  tenant: string,
  requestId: string,
  decision: "approve" | "reject" = "approve"
) {
  const checker = await checkerOf(tenant);

  return invoke<{
    error?: { code: string; message: string; details?: unknown };
  }>(decideRoute, {
    method: "POST",
    path: `/api/v1/data-lifecycle/subject-requests/${requestId}/decide`,
    params: { id: requestId },
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${checker.token}`,
      "x-awcms-tenant-id": tenant,
      "idempotency-key": crypto.randomUUID()
    },
    cookies: createCookieJar(),
    body: { decision, reason: "verified the proposal" }
  });
}

/** `[200]`, or the status with the code and the details of the refusal. */
async function answer(
  tenant: string,
  requestId: string
): Promise<readonly unknown[]> {
  const { status, body } = await decide(tenant, requestId);

  return status === 200
    ? [status]
    : [status, body.error?.code, body.error?.details];
}

const notify = (
  dependencies = MAIL_ON,
  options: { dryRun?: boolean; batchLimit?: number; maxPasses?: number } = {}
) =>
  runAccountErasureNotices(
    getWorkerRoleSql(),
    context(options.dryRun),
    dependencies,
    options
  );

type Notice = {
  before_outcome: string;
  before_message_id: string | null;
  after_outcome: string | null;
  after_message_id: string | null;
};

async function notices(id: string): Promise<Notice[]> {
  const rows = (await getAdminSql()`
    SELECT before_outcome, before_message_id, after_outcome, after_message_id
    FROM awcms_data_lifecycle_erasure_notices
    WHERE tenant_user_id = ${id} ORDER BY episode_started_at
  `) as Notice[];

  return [...rows];
}

type Mail = {
  id: string;
  category: string;
  status: string;
  template_key: string;
  to_address: string;
  to_address_hash: string;
  to_address_masked: string;
  subject: string;
  variables: Record<string, string>;
  purpose: string;
  locale: string;
};

async function mails(category?: string): Promise<Mail[]> {
  const rows = (await getAdminSql()`
    SELECT id, category, status, template_key, to_address, to_address_hash, to_address_masked,
           subject, variables, purpose, locale
    FROM awcms_email_messages ORDER BY created_at, id
  `) as Mail[];

  return [...rows].filter((row) => !category || row.category === category);
}

/** Moves the notice before back in time, as if it had been recorded `hours` ago. */
async function toldHoursAgo(id: string, hours: number): Promise<void> {
  await getAdminSql()`
    UPDATE awcms_data_lifecycle_erasure_notices
    SET before_recorded_at = now() - make_interval(hours => ${hours}::int)
    WHERE tenant_user_id = ${id}
  `;
}

async function isErased(person: Account): Promise<boolean> {
  const [row] = (await getAdminSql()`
    SELECT p.display_name, i.login_identifier
    FROM awcms_identities i JOIN awcms_profiles p ON p.id = i.profile_id
    WHERE i.id = ${person.identityId}
  `) as { display_name: string; login_identifier: string }[];
  const erased = row!.display_name === "[erased]";

  expect(row!.login_identifier.startsWith("[erased]")).toBe(erased);

  return erased;
}

async function requestStatus(requestId: string): Promise<string> {
  const [row] = (await getAdminSql()`
    SELECT status FROM awcms_subject_requests WHERE id = ${requestId}
  `) as { status: string }[];

  return row!.status;
}

const placeHold = (tenant: string, by: string, key: string | null) =>
  withTenantOrThrow(getRuntimeSql(), tenant, async (tx) => {
    const result = await createLegalHold(tx, tenant, by, {
      descriptorKey: key,
      scopeDescription: "records asked for in an open dispute",
      reason: "open dispute, keep the records",
      authorityReference: "CASE-2026-001",
      endsAt: null
    });

    if (!result.ok) throw new Error(JSON.stringify(result.errors));

    return result.hold.id;
  });

const endHold = (tenant: string, by: string, holdId: string) =>
  withTenantOrThrow(getRuntimeSql(), tenant, (tx) =>
    releaseLegalHold(tx, tenant, by, holdId, {
      releaseReason: "the dispute is closed and the data may go"
    })
  );

async function siteProfile(tenant: string): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_site_profile (tenant_id, contact_email, contact_phone)
    VALUES (${tenant}, 'privacy@example.test', '+62 21 555 0100')
  `;
}

async function deliver(tenant: string): Promise<EmailMessage[]> {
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

  await dispatchEmailQueue(getWorkerRoleSql(), tenant, {
    env: {
      EMAIL_ENABLED: "true",
      EMAIL_PROVIDER: "log",
      EMAIL_FROM_ADDRESS: "noreply@example.test"
    } as unknown as NodeJS.ProcessEnv,
    now: new Date(Date.now() + 1000),
    resolveProvider: () => provider
  });

  return received;
}

const SWITCHES = [
  "DATABASE_URL",
  "SETUP_DATABASE_URL",
  "EMAIL_ENABLED"
] as const;
const saved = Object.fromEntries(
  SWITCHES.map((name) => [name, process.env[name]])
);

const suite = integrationEnabled ? describe : describe.skip;

suite("notices about the erasure of an account (#2405)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
    if (!workerRoleActivated) {
      throw new Error("awcms_worker is not activated, so nothing is tested.");
    }
    // The route runs as the runtime role too, not as the handler superuser.
    await closeDatabaseClients();
    process.env.DATABASE_URL = appRoleUrlForDatabase(EPHEMERAL_DATABASE_NAME);
    process.env.SETUP_DATABASE_URL = process.env.DATABASE_URL;
  }, 120_000);

  afterAll(async () => {
    await closeDatabaseClients();
    for (const name of SWITCHES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    process.env.EMAIL_ENABLED = "true";
    checkers.clear();
    await resetDatabase();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status, default_locale)
      VALUES (${T1}, 'acc-one', 'Example One', 'active', 'en'),
             (${T2}, 'acc-two', 'Contoh  Dua', 'active', 'id')
    `;
  });

  describe("the notice before", () => {
    test("goes out from 7 days before the 90 days, once, to the login", async () => {
      const early = await account(T1, "early", 83 * DAY - 2);
      const due = await account(T1, "due", 83 * DAY + 2);
      const active = await account(T1, "active", null);
      await profileAddress(T1, due.profileId, "other@example.test");

      expect((await notify()).notices).toEqual({ queued: 1 });
      expect(await notices(early.id)).toEqual([]);
      expect(await notices(active.id)).toEqual([]);

      const [mail, ...others] = await mails();

      expect(others).toEqual([]);
      expect(mail).toMatchObject({
        id: (await notices(due.id))[0]!.before_message_id!,
        category: BEFORE,
        template_key: BEFORE,
        to_address: "due@example.test",
        to_address_hash: buildEmailRecipientHashes(
          T1,
          "due@example.test",
          requireEmailRecipientRing()
        ).primary,
        to_address_masked: maskIdentifierValue("due@example.test"),
        purpose: "security",
        locale: "en"
      });

      // A second run sends nothing, and neither do two at the same moment.
      await Promise.all([notify(), notify()]);
      expect(await mails()).toHaveLength(1);
    });

    test("a login that is no address: the address of the profile, else 'no address'", async () => {
      const other = await account(T1, "other", 84 * DAY, {
        login: "worker-17"
      });
      const none = await account(T1, "none", 84 * DAY, { login: "worker-18" });
      const mixed = await account(T1, "mixed", 84 * DAY, {
        login: " Mixed.Case@Example.test"
      });
      await profileAddress(T1, other.profileId, "profile@example.test");

      expect((await notify()).notices).toEqual({ queued: 2, no_address: 1 });
      expect((await mails()).map((mail) => mail.to_address).sort()).toEqual([
        "mixed.case@example.test",
        "profile@example.test"
      ]);
      expect(await notices(none.id)).toMatchObject([
        { before_outcome: "no_address" }
      ]);
      expect(await notices(mixed.id)).toMatchObject([
        { before_outcome: "queued" }
      ]);
    });

    test("somebody not told is asked again after 12 hours, and told when an address is there", async () => {
      const due = await account(T1, "late", 84 * DAY, { login: "worker-19" });

      await notify();
      await profileAddress(T1, due.profileId, "late@example.test");
      expect((await notify()).notices).toEqual({});
      await toldHoursAgo(due.id, 13);
      expect((await notify()).notices).toEqual({ queued: 1 });
    });

    test("a block by an administrator, e-mail off and a suspended organization are recorded as such", async () => {
      const blocked = await account(T1, "blocked", 84 * DAY);
      await getAdminSql()`
        INSERT INTO awcms_email_suppression_list
          (tenant_id, recipient_hash, recipient_masked, reason)
        VALUES (${T1}, ${
          buildEmailRecipientHashes(
            T1,
            "blocked@example.test",
            requireEmailRecipientRing()
          ).primary
        }, 'x***', 'manual')
      `;
      expect((await notify()).notices).toEqual({ suppressed: 1 });

      await toldHoursAgo(blocked.id, 13);
      expect((await notify(MAIL_OFF)).notices).toEqual({ email_off: 1 });
      await toldHoursAgo(blocked.id, 13);
      await getAdminSql()`
        UPDATE awcms_tenants SET status = 'suspended' WHERE id = ${T1}
      `;
      expect((await notify()).notices).toEqual({ tenant_inactive: 1 });
      expect(await mails()).toEqual([]);
    });

    test("nobody is told whose erasure would not happen: a legal hold, the last administrator, already erased, a rejected proposal", async () => {
      const staff = await account(T1, "staff", null);
      const owner = await account(T1, "owner", 91 * DAY);
      const erased = await account(T1, "gone", 91 * DAY);
      const rejected = await account(T1, "rejected", 91 * DAY);
      const plain = await account(T1, "plain", 91 * DAY);
      const [role] = (await getAdminSql()`
        INSERT INTO awcms_roles (tenant_id, role_code, role_name, is_system)
        VALUES (${T1}, 'owner', 'Owner', true) RETURNING id
      `) as { id: string }[];
      await getAdminSql()`
        INSERT INTO awcms_access_policies
          (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id)
        VALUES (${T1}, 'tenant_user', ${owner.id}, ${role!.id}, 'tenant', ${T1})
      `;
      await getAdminSql()`
        INSERT INTO awcms_subject_requests
          (tenant_id, subject_tenant_user_id, request_type, status, reason,
           requested_by, decided_by, decided_at)
        VALUES (${T1}, ${erased.id}, 'erasure', 'completed', 'asked for it',
                ${staff.id}, ${plain.id}, now())
      `;
      const proposal = await propose(T1, rejected.id);
      expect((await decide(T1, proposal, "reject")).status).toBe(200);

      const holdId = await placeHold(T1, staff.id, "identity_access.sessions");
      expect((await notify()).notices).toEqual({});
      await endHold(T1, staff.id, holdId);

      expect((await notify()).notices).toEqual({ queued: 1 });
      expect((await mails()).map((mail) => mail.to_address)).toEqual([
        "plain@example.test"
      ]);
    });

    test("a dry run counts and writes nothing; a page smaller than the backlog reaches everybody", async () => {
      for (let i = 0; i < 5; i += 1) {
        await account(T1, `page${i}`, (84 + i) * DAY, {
          login: i === 0 ? "worker-20" : undefined
        });
      }

      expect(await notify(MAIL_ON, { dryRun: true })).toMatchObject({
        due: 5,
        withoutAddress: 1,
        notices: {}
      });
      expect(await mails()).toEqual([]);
      expect(await notify(MAIL_ON, { batchLimit: 2 })).toMatchObject({
        notices: { queued: 4, no_address: 1 },
        tenantsHitPassLimit: []
      });
    });
  });

  describe("the approval waits", () => {
    test("without a notice, and 71 hours after it, it is refused; 73 hours after it, it erases and sends one notice after", async () => {
      const due = await account(T1, "wait", 91 * DAY);
      const requestId = await propose(T1, due.id);

      expect(await answer(T1, requestId)).toEqual([
        409,
        "ERASURE_NOTICE_PENDING",
        { approvableFrom: null }
      ]);

      await notify();
      await toldHoursAgo(due.id, 71);
      const [status, code, details] = await answer(T1, requestId);
      const from = Date.parse(
        (details as { approvableFrom: string }).approvableFrom
      );

      expect([status, code]).toEqual([409, "ERASURE_NOTICE_PENDING"]);
      expect(Math.abs(from - Date.now() - 3_600_000)).toBeLessThan(60_000);
      expect(await isErased(due)).toBe(false);
      expect(await requestStatus(requestId)).toBe("pending_approval");
      expect(await notices(due.id)).toMatchObject([{ after_outcome: null }]);

      await toldHoursAgo(due.id, 73);
      expect(await answer(T1, requestId)).toEqual([200]);
      expect(await isErased(due)).toBe(true);
      expect(await requestStatus(requestId)).toBe("completed");

      const after = await mails(AFTER);

      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({
        id: (await notices(due.id))[0]!.after_message_id!,
        to_address: "wait@example.test",
        purpose: "security"
      });

      await answer(T1, requestId);
      await notify();
      expect(await mails()).toHaveLength(2);
    });

    test("a rejection needs no notice", async () => {
      const due = await account(T1, "kept", 91 * DAY);
      const requestId = await propose(T1, due.id);

      expect((await decide(T1, requestId, "reject")).status).toBe(200);
      expect(await mails()).toEqual([]);
    });

    test("a request of a person needs no notice and sends none", async () => {
      const subject = await account(T1, "asked", 91 * DAY);
      const maker = await account(T1, "maker", null);
      const request = await withTenantOrThrow(getRuntimeSql(), T1, (tx) =>
        createErasureRequest(tx, T1, {
          subjectTenantUserId: subject.id,
          requestedBy: maker.id,
          reason: "the person asked for erasure",
          correlationId: null
        })
      );

      expect(await answer(T1, request.id)).toEqual([200]);
      expect(await isErased(subject)).toBe(true);
      expect(await mails()).toEqual([]);
    });

    test("somebody who could not be told is asked again at the approval: still not, so erased; now reachable, so not", async () => {
      const none = await account(T1, "nomail", 91 * DAY, {
        login: "worker-21"
      });
      const later = await account(T1, "nowmail", 91 * DAY, {
        login: "worker-22"
      });
      const first = await propose(T1, none.id);
      const second = await propose(T1, later.id);

      await notify();
      await profileAddress(T1, later.profileId, "now@example.test");

      expect(await answer(T1, first)).toEqual([200]);
      expect(await notices(none.id)).toMatchObject([
        { before_outcome: "no_address", after_outcome: "no_address" }
      ]);
      expect(await answer(T1, second)).toEqual([
        409,
        "ERASURE_NOTICE_PENDING",
        { approvableFrom: null }
      ]);
      expect(await isErased(later)).toBe(false);
    });

    test("e-mail that is off does not stop the erasure, once the job recorded it", async () => {
      const off = await account(T1, "mailoff", 91 * DAY);
      const requestId = await propose(T1, off.id);

      process.env.EMAIL_ENABLED = "false";
      expect((await answer(T1, requestId))[1]).toBe("ERASURE_NOTICE_PENDING");
      await notify(MAIL_OFF);
      expect(await answer(T1, requestId)).toEqual([200]);
      expect(await notices(off.id)).toMatchObject([
        { before_outcome: "email_off", after_outcome: "email_off" }
      ]);
      expect(await mails()).toEqual([]);
    });

    test("without the keys for the address hash the approval answers 503 and erases nothing", async () => {
      const due = await account(T1, "keyless", 91 * DAY);
      const requestId = await propose(T1, due.id);
      await notify();
      await toldHoursAgo(due.id, 80);
      const ring = process.env.EMAIL_RECIPIENT_HASH_KEYS;

      delete process.env.EMAIL_RECIPIENT_HASH_KEYS;

      try {
        expect((await answer(T1, requestId)).slice(0, 2)).toEqual([
          503,
          "KEY_RING_UNAVAILABLE"
        ]);
      } finally {
        process.env.EMAIL_RECIPIENT_HASH_KEYS = ring;
      }

      expect(await isErased(due)).toBe(false);
      expect(await requestStatus(requestId)).toBe("pending_approval");
      expect(await answer(T1, requestId)).toEqual([200]);
    });

    test("an address blocked after the notice before does not stop the erasure", async () => {
      const due = await account(T1, "bounced", 91 * DAY);
      const requestId = await propose(T1, due.id);
      await notify();
      await toldHoursAgo(due.id, 80);
      await getAdminSql()`
        INSERT INTO awcms_email_suppression_list
          (tenant_id, recipient_hash, recipient_masked, reason)
        VALUES (${T1}, ${(await mails())[0]!.to_address_hash}, 'x***', 'manual')
      `;

      expect(await answer(T1, requestId)).toEqual([200]);
      expect(await notices(due.id)).toMatchObject([
        { before_outcome: "queued", after_outcome: "suppressed" }
      ]);
      expect(await mails(AFTER)).toEqual([]);
    });

    test("reactivated in between: nothing is erased, and a new deactivation starts over", async () => {
      const due = await account(T1, "back", 91 * DAY);
      const requestId = await propose(T1, due.id);
      await notify();
      await toldHoursAgo(due.id, 80);

      await getAdminSql()`
        UPDATE awcms_tenant_users SET status = 'active' WHERE id = ${due.id}
      `;
      expect((await answer(T1, requestId))[1]).toBe("SUBJECT_NOT_DUE");

      await setInactive(due.id, 90 * DAY + 1);
      expect((await answer(T1, requestId))[1]).toBe("ERASURE_NOTICE_PENDING");
      expect((await notify()).notices).toEqual({ queued: 1 });
      expect(await notices(due.id)).toHaveLength(2);
      expect(await isErased(due)).toBe(false);
      expect(await mails(AFTER)).toEqual([]);
    });

    test("a legal hold that starts after the notice stops the approval, and the notice still counts when it ends", async () => {
      const staff = await account(T1, "staff", null);
      const due = await account(T1, "held", 91 * DAY);
      const requestId = await propose(T1, due.id);
      await notify();
      await toldHoursAgo(due.id, 80);
      const holdId = await placeHold(T1, staff.id, null);

      expect((await answer(T1, requestId))[1]).toBe("SUBJECT_NOT_DUE");
      expect(await mails(AFTER)).toEqual([]);
      await endHold(T1, staff.id, holdId);
      expect(await answer(T1, requestId)).toEqual([200]);
    });

    test("two approvals at the same moment send one notice after", async () => {
      const due = await account(T1, "race", 91 * DAY);
      const requestId = await propose(T1, due.id);
      await notify();
      await toldHoursAgo(due.id, 80);
      await checkerOf(T1);

      const statuses = (
        await Promise.all([answer(T1, requestId), answer(T1, requestId)])
      ).map(([status]) => status);

      expect(statuses.sort()).toEqual([200, 409]);
      expect(await mails(AFTER)).toHaveLength(1);
    });

    test("the inbox says from when each proposal can be approved", async () => {
      const told = await account(T1, "told", 91 * DAY);
      const untold = await account(T1, "untold", 91 * DAY, {
        login: "worker-23"
      });
      const fresh = await account(T1, "fresh", 91 * DAY);
      const ids = {
        told: await propose(T1, told.id),
        untold: await propose(T1, untold.id),
        fresh: await propose(T1, fresh.id)
      };
      await notify();
      await toldHoursAgo(told.id, 10);
      await getAdminSql()`
        DELETE FROM awcms_data_lifecycle_erasure_notices
        WHERE tenant_user_id = ${fresh.id}
      `;

      const approvals = await withTenantOrThrow(getRuntimeSql(), T1, (tx) =>
        readAccountErasureApprovals(tx, T1)
      );

      expect(approvals.size).toBe(3);
      expect(approvals.get(ids.untold)).toEqual({ state: "cannot_be_told" });
      expect(approvals.get(ids.fresh)).toEqual({ state: "not_told_yet" });
      const entry = approvals.get(ids.told)!;
      expect(entry.state).toBe("told");
      expect(
        Math.abs(
          (entry as { from: Date }).from.getTime() - Date.now() - 62 * 3_600_000
        )
      ).toBeLessThan(60_000);
    });
  });

  describe("a restored database (Issue #2437)", () => {
    test("under an outbound hold nobody is told, and a proposal that reads as told cannot be approved", async () => {
      const due = await account(T1, "held", 91 * DAY);
      const other = await account(T1, "untold", 91 * DAY);
      const requestId = await propose(T1, due.id);

      await notify();
      await toldHoursAgo(due.id, 73);
      await getAdminSql()`
        DELETE FROM awcms_data_lifecycle_erasure_notices
        WHERE tenant_user_id = ${other.id}
      `;
      await setOutboundHold(new Date().toISOString());

      try {
        await notify();
        expect(await notices(other.id)).toEqual([]);

        expect(await answer(T1, requestId)).toEqual([
          409,
          "OUTBOUND_HOLD_ACTIVE",
          undefined
        ]);
        expect(await isErased(due)).toBe(false);
        expect(await requestStatus(requestId)).toBe("pending_approval");
        expect(await notices(due.id)).toMatchObject([{ after_outcome: null }]);
      } finally {
        await setOutboundHold(null);
      }

      expect(await answer(T1, requestId)).toEqual([200]);
    });

    test("a notice the release cancels is given again, and the approval waits its 72 hours again", async () => {
      const due = await account(T1, "restored", 91 * DAY);
      const requestId = await propose(T1, due.id);

      await notify();
      // Without the release forgetting it, the approval would pass.
      await toldHoursAgo(due.id, 73);
      await setOutboundHold(
        `${new Date(Date.now() + 1000).toISOString()};open=0`
      );
      await grantOutboundHoldToOwner(true);

      try {
        const released = Bun.spawnSync(["bun", "scripts/outbound-release.ts"], {
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: process.env.HOME ?? "/tmp",
            DATABASE_URL: ownerDatabaseUrl()
          }
        });

        expect(released.stderr.toString()).toBe("");
        expect(released.exitCode).toBe(0);
      } finally {
        await grantOutboundHoldToOwner(false);
        await setOutboundHold(null);
      }

      expect(await notices(due.id)).toEqual([]);
      expect(await answer(T1, requestId)).toEqual([
        409,
        "ERASURE_NOTICE_PENDING",
        { approvableFrom: null }
      ]);
      expect(await isErased(due)).toBe(false);

      await notify();

      expect((await answer(T1, requestId))[1]).toBe("ERASURE_NOTICE_PENDING");
      expect((await mails(BEFORE)).map((mail) => mail.status).sort()).toEqual([
        "cancelled",
        "queued"
      ]);
    });
  });

  describe("both or neither", () => {
    test.each([
      ["the erasure fails", "awcms_profiles", "UPDATE"],
      ["the mail fails", "awcms_email_messages", "INSERT"],
      ["the clean-up of the mail fails", "awcms_email_messages", "UPDATE"]
    ])("when %s nothing stays behind", async (_what, table, event) => {
      const due = await account(T1, "atomic", 91 * DAY);
      const requestId = await propose(T1, due.id);
      await notify();
      await toldHoursAgo(due.id, 80);
      await checkerOf(T1);

      await getAdminSql().unsafe(`
        CREATE FUNCTION awcms_test_boom() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'boom'; END $$;
        CREATE TRIGGER awcms_test_boom BEFORE ${event} ON ${table}
          FOR EACH ROW EXECUTE FUNCTION awcms_test_boom();
      `);

      try {
        const { status } = await decide(T1, requestId).catch(() => ({
          status: 500
        }));

        expect(status).toBe(500);
      } finally {
        await getAdminSql().unsafe("DROP FUNCTION awcms_test_boom() CASCADE");
      }

      expect(await isErased(due)).toBe(false);
      expect(await requestStatus(requestId)).toBe("pending_approval");
      expect((await notices(due.id))[0]!.after_outcome).toBeNull();
      expect(await mails(AFTER)).toEqual([]);
      expect(await answer(T1, requestId)).toEqual([200]);
    });

    test("a rejection that overtakes the approval takes the notice after back", async () => {
      const due = await account(T1, "overtaken", 91 * DAY);
      const requestId = await propose(T1, due.id);
      await notify();
      await toldHoursAgo(due.id, 80);
      await checkerOf(T1);
      let release!: () => void;
      let locked!: () => void;
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      const mayGo = new Promise<void>((resolve) => (release = resolve));
      // The approval has read the pending request when it waits for this row. A
      // rejection does not lock the row, so it overtakes.
      const blocker = getAdminSql().begin(async (tx) => {
        await tx`SELECT 1 FROM awcms_tenant_users WHERE id = ${due.id} FOR UPDATE`;
        locked();
        await mayGo;
      });
      await isLocked;
      const approval = answer(T1, requestId);

      for (let attempt = 0; ; attempt += 1) {
        const [row] = (await getAdminSql()`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
        `) as { waiting: number }[];

        if (row!.waiting > 0) break;
        if (attempt > 500) throw new Error("the approval did not wait");
        await Bun.sleep(20);
      }

      expect((await decide(T1, requestId, "reject")).status).toBe(200);
      release();
      await blocker;

      expect((await approval).slice(0, 2)).toEqual([
        409,
        "REQUEST_NOT_PENDING"
      ]);
      expect(await isErased(due)).toBe(false);
      expect(await notices(due.id)).toMatchObject([{ after_outcome: null }]);
      expect(await mails(AFTER)).toEqual([]);
    });
  });

  describe("the database refuses what skips the notice", () => {
    async function claim(requestId: string, checker: string): Promise<unknown> {
      return withTenantOrThrow(getRuntimeSql(), T1, (tx) =>
        claimPendingErasure(tx, T1, requestId, checker, {
          approved: true,
          reason: "an older release approves"
        })
      );
    }

    test("the approval of an older release, before and long after the notice", async () => {
      const due = await account(T1, "old release", 91 * DAY);
      const requestId = await propose(T1, due.id);
      const checker = await checkerOf(T1);

      for (const step of ["not told", "told"]) {
        if (step === "told") {
          await notify();
          await toldHoursAgo(due.id, 100);
        }
        await expect(claim(requestId, checker.id)).rejects.toThrow(
          "ERASURE_NOTICE_REQUIRED"
        );
      }
      expect(await requestStatus(requestId)).toBe("pending_approval");
    });

    // The functions that write a notice apply the same rule, so only rows written by a
    // superuser show that the trigger holds each condition itself.
    test.each([
      ["told 73 hours ago", {}, "accepted"],
      ["told 71 hours ago", { toldHours: 71 }, "23514"],
      [
        "the notice after is of an earlier transaction",
        { afterHours: 1 },
        "23514"
      ],
      ["told about an earlier deactivation", { episodeHours: 1 }, "23514"],
      [
        "not told, still not reachable",
        { before: "no_address", after: "no_address" },
        "accepted"
      ],
      ["not told, reachable now", { before: "no_address" }, "23514"]
    ] as const)("the trigger alone: %s", async (_what, change, expected) => {
      const notice = {
        toldHours: 73,
        afterHours: 0,
        episodeHours: 0,
        before: "queued",
        after: "queued",
        ...change
      };
      const due = await account(T1, "trigger", 91 * DAY);
      const requestId = await propose(T1, due.id);
      const checker = await checkerOf(T1);

      expect(
        await outcomeOf(getAdminSql(), T1, async (tx) => {
          await tx`
            INSERT INTO awcms_data_lifecycle_erasure_notices
              (tenant_id, tenant_user_id, episode_started_at, before_outcome,
               before_recorded_at, before_message_id, after_outcome,
               after_recorded_at, after_message_id)
            SELECT ${T1}, id,
                   deactivated_at - make_interval(hours => ${notice.episodeHours}::int),
                   ${notice.before}::text,
                   now() - make_interval(hours => ${notice.toldHours}::int),
                   CASE WHEN ${notice.before}::text = 'queued' THEN gen_random_uuid() END,
                   ${notice.after}::text,
                   now() - make_interval(hours => ${notice.afterHours}::int),
                   CASE WHEN ${notice.after}::text = 'queued' THEN gen_random_uuid() END
            FROM awcms_tenant_users WHERE id = ${due.id}
          `;
          await tx`
            UPDATE awcms_subject_requests
            SET status = 'completed', decided_by = ${checker.id},
                decided_at = now(), completed_at = now()
            WHERE id = ${requestId}
          `;
        })
      ).toBe(expected);
    });

    test("a proposal cannot be written as completed", async () => {
      const due = await account(T1, "born completed", 91 * DAY);
      const checker = await checkerOf(T1);

      expect(
        await outcomeOf(
          getRuntimeSql(),
          T1,
          (tx) => tx`
            INSERT INTO awcms_subject_requests
              (tenant_id, subject_tenant_user_id, request_type, status, reason,
               origin, scope, decided_by, decided_at, completed_at)
            VALUES (${T1}, ${due.id}, 'erasure', 'completed', 'inactive',
                    'retention_sweep', 'account_class', ${checker.id}, now(), now())
          `
        )
      ).toBe("42501");
    });

    test("a proposal cannot be turned into a request of a person, or moved to somebody else", async () => {
      const due = await account(T1, "laundered", 91 * DAY);
      const other = await account(T1, "victim", null);
      const requestId = await propose(T1, due.id);
      const checker = await checkerOf(T1);

      expect(
        await outcomeOf(
          getRuntimeSql(),
          T1,
          (tx) => tx`
            UPDATE awcms_subject_requests
            SET origin = 'manual', requested_by = ${checker.id}
            WHERE id = ${requestId}
          `
        )
      ).toBe("42501");
      expect(
        await outcomeOf(
          getRuntimeSql(),
          T1,
          (tx) => tx`
            UPDATE awcms_subject_requests SET subject_tenant_user_id = ${other.id}
            WHERE id = ${requestId}
          `
        )
      ).toBe("42501");
    });

    test.each([
      ["awcms_worker", () => getWorkerRoleSql()],
      ["awcms_app", () => getRuntimeSql()]
    ])(
      "%s cannot write a notice or a mail of its categories",
      async (_role, sql) => {
        const due = await account(T1, "forged", 91 * DAY);
        await notify();
        const refused = async (work: (tx: Bun.SQL) => Promise<unknown>) => {
          expect(await outcomeOf(sql(), T1, work)).toBe("42501");
        };

        await refused(
          (tx) => tx`
            UPDATE awcms_data_lifecycle_erasure_notices
            SET before_recorded_at = now() - interval '80 hours'
          `
        );
        await refused(
          (tx) => tx`
            INSERT INTO awcms_data_lifecycle_erasure_notices
              (tenant_id, tenant_user_id, episode_started_at, before_outcome,
               before_recorded_at)
            VALUES (${T1}, ${due.id}, now(), 'no_address', now())
          `
        );
        for (const category of [BEFORE, AFTER]) {
          for (const pair of [
            [category, category],
            ["auth.password_reset", category]
          ]) {
            await refused(
              (tx) => tx`
                INSERT INTO awcms_email_messages
                  (tenant_id, category, template_key, to_address, to_address_hash,
                   to_address_masked, subject, variables, purpose)
                VALUES (${T1}, ${pair[0]!}, ${pair[1]!}, 'x@example.test', 'h',
                        'x***', 'Anything', '{}'::jsonb, 'security')
              `
            );
          }
        }
        await refused(
          (tx) => tx`
            UPDATE awcms_email_messages SET to_address = 'else@example.test'
            WHERE category = ${BEFORE}
          `
        );
        // Taking the mail out of its category does not free it either.
        await refused(
          (tx) => tx`
            UPDATE awcms_email_messages
            SET category = 'auth.password_reset',
                template_key = 'auth.password_reset',
                to_address = 'else@example.test'
            WHERE category = ${BEFORE}
          `
        );
      }
    );

    test("each role has its own half: the worker cannot record the notice after, the app not the one before", async () => {
      const due = await account(T1, "halves", 91 * DAY);
      await notify();
      await toldHoursAgo(due.id, 80);

      expect(
        await outcomeOf(
          getWorkerRoleSql(),
          T1,
          (tx) => tx`
            SELECT awcms_record_account_erasure_notice_after(
              ${T1}, ${due.id}, 'email_off', NULL, NULL)
          `
        )
      ).toBe("42501");
      expect(
        await outcomeOf(
          getRuntimeSql(),
          T1,
          (tx) => tx`
            SELECT awcms_record_account_erasure_notice_before(
              ${T1}, ${due.id}, 'email_off', NULL, NULL)
          `
        )
      ).toBe("42501");
      expect(
        await outcomeOf(getRuntimeSql(), T1, (tx) =>
          listAccountErasureNoticeCandidates(tx, T1, 10)
        )
      ).toBe("42501");
    });

    async function record(
      half: "before" | "after",
      tenant: string,
      id: string,
      outcome: string,
      address: string | null = null,
      hash: string | null = null
    ): Promise<string | null> {
      const rows = (await withTenantOrThrow(
        half === "before" ? getWorkerRoleSql() : getRuntimeSql(),
        T1,
        (tx) =>
          half === "before"
            ? tx`SELECT awcms_record_account_erasure_notice_before(
                   ${tenant}, ${id}, ${outcome}, ${address}, ${hash}) AS outcome`
            : tx`SELECT awcms_record_account_erasure_notice_after(
                   ${tenant}, ${id}, ${outcome}, ${address}, ${hash}) AS outcome`,
        { workClass: "maintenance" }
      )) as { outcome: string | null }[];

      return rows[0]!.outcome;
    }

    test("a false 'no address' and another address write nothing, and a hash of another form is refused", async () => {
      const due = await account(T1, "claimed", 91 * DAY);

      expect(await record("before", T1, due.id, "no_address")).toBeNull();
      expect(
        await record("before", T1, due.id, "queued", "else@example.test", HASH)
      ).toBeNull();
      for (const hash of [null, "claimed@example.test"]) {
        await expect(
          record("before", T1, due.id, "queued", "claimed@example.test", hash)
        ).rejects.toMatchObject({ errno: "22023" });
      }
      expect(await notices(due.id)).toEqual([]);
      expect(await mails()).toEqual([]);
    });

    test("nothing is recorded for an account that is not due, and nothing after within 72 hours or without the notice before", async () => {
      const active = await account(T1, "active", null);
      const early = await account(T1, "early", 82 * DAY);
      const soon = await account(T1, "soon", 84 * DAY);
      const due = await account(T1, "due", 91 * DAY);

      for (const person of [active, early]) {
        expect(await record("before", T1, person.id, "email_off")).toBeNull();
      }
      expect(await record("after", T1, due.id, "email_off")).toBeNull();
      await notify();
      // Told long enough ago, but the 90 days are not over.
      await toldHoursAgo(soon.id, 80);
      expect(await record("after", T1, soon.id, "email_off")).toBeNull();
      await toldHoursAgo(due.id, 71);
      expect(await record("after", T1, due.id, "email_off")).toBeNull();
      // A queued notice is final: it cannot become "cannot be told".
      expect(await record("before", T1, due.id, "email_off")).toBeNull();
      expect(await notices(due.id)).toMatchObject([
        { before_outcome: "queued", after_outcome: null }
      ]);
    });

    test("another organization is refused, and its account under the right name writes nothing", async () => {
      const other = await account(T2, "theirs", 91 * DAY);

      for (const half of ["before", "after"] as const) {
        await expect(
          record(half, T2, other.id, "email_off")
        ).rejects.toMatchObject({ errno: "42501" });
        expect(await record(half, T1, other.id, "email_off")).toBeNull();
      }
      expect(
        await outcomeOf(getWorkerRoleSql(), T1, (tx) =>
          listAccountErasureNoticeCandidates(tx, T2, 10)
        )
      ).toBe("42501");
      expect(
        await outcomeOf(
          getRuntimeSql(),
          T1,
          (tx) => tx`
            SELECT awcms_account_erasure_notice_address(${T2}, ${other.id})
          `
        )
      ).toBe("42501");
      expect(
        await outcomeOf(
          getRuntimeSql(),
          T1,
          (tx) => tx`
            SELECT * FROM awcms_clear_account_erasure_notice_mail(${T2}, NULL, 10)
          `
        )
      ).toBe("42501");
    });

    test("the app reads the address of an account that is nearly due, and of no other", async () => {
      const due = await account(T1, "near", 91 * DAY);
      const active = await account(T1, "active", null);
      const read = async (id: string) =>
        (
          (await withTenantOrThrow(
            getRuntimeSql(),
            T1,
            (tx) =>
              tx`SELECT awcms_account_erasure_notice_address(${T1}, ${id}) AS address`
          )) as { address: string | null }[]
        )[0]!.address;

      expect(await read(due.id)).toBe("near@example.test");
      expect(await read(active.id)).toBeNull();
    });
  });

  test("of several addresses of the profile, the primary one, and none that was deleted or cannot receive mail", async () => {
    const admin = getAdminSql();
    const due = await account(T1, "several", 91 * DAY, { login: "worker-20" });
    const add = async (value: string, minutesAgo: number, primary = false) => {
      await profileAddress(T1, due.profileId, value);
      await admin`
        UPDATE awcms_profile_identifiers
        SET is_primary = ${primary},
            created_at = now() - make_interval(mins => ${minutesAgo}::int)
        WHERE normalized_value = ${value}
      `;
    };
    const chosen = async () => {
      const [row] = (await withTenantOrThrow(
        getRuntimeSql(),
        T1,
        (tx) =>
          tx`SELECT awcms_account_erasure_notice_address(${T1}, ${due.id}) AS address`
      )) as { address: string | null }[];

      return row!.address;
    };

    await add("primary@example.test", 30, true);
    await add("older@example.test", 20);
    await add("newer@example.test", 10);
    await add("no-address", 1);
    await add(`${"x".repeat(250)}@example.test`, 2);
    expect(await chosen()).toBe("primary@example.test");

    await admin`
      UPDATE awcms_profile_identifiers SET deleted_at = now()
      WHERE normalized_value = 'primary@example.test'
    `;
    expect(await chosen()).toBe("newer@example.test");
    await admin`
      UPDATE awcms_profile_identifiers SET verification_status = 'verified'
      WHERE normalized_value = 'older@example.test'
    `;
    expect(await chosen()).toBe("older@example.test");
  });

  test("the rule accepts a lead of 0 to 7 days only", async () => {
    const lead = (days: number | null) =>
      outcomeOf(
        getAdminSql(),
        T1,
        (tx) =>
          tx`SELECT * FROM awcms_retention_anonymization_due(${T1}, NULL, false, ${days}::int)`
      );

    expect([
      await lead(-1),
      await lead(0),
      await lead(7),
      await lead(8),
      await lead(null)
    ]).toEqual(["22023", "accepted", "accepted", "22023", "22023"]);
  });

  test("the list of people to tell and the list of accounts due agree", async () => {
    // One definition of "due" (`awcms_retention_anonymization_due`) serves both.
    const due = await account(T1, "agree", 91 * DAY);
    const soon = await account(T1, "soon", 84 * DAY);
    const isDue = (id: string) =>
      withTenantOrThrow(getRuntimeSql(), T1, (tx) =>
        isStillDueForRetentionAnonymization(tx, T1, id)
      );
    const listed = await withTenantOrThrow(
      getWorkerRoleSql(),
      T1,
      (tx) => listAccountErasureNoticeCandidates(tx, T1, 10),
      { workClass: "maintenance" }
    );

    expect(listed.map((entry) => entry.tenantUserId)).toEqual([
      due.id,
      soon.id
    ]);
    expect([await isDue(due.id), await isDue(soon.id)]).toEqual([true, false]);
  });

  describe("the address of an erased person leaves the mail queue", () => {
    const cleared = {
      to_address: "[erased]",
      to_address_masked: "[erased]",
      variables: {}
    };
    const only = async (category: string): Promise<Mail> => {
      const rows = await mails(category);
      expect(rows).toHaveLength(1);

      return rows[0]!;
    };

    /** An account whose approval can pass; its notice before still waits. */
    async function told(label: string): Promise<[Account, string]> {
      const due = await account(T1, label, 91 * DAY);
      const requestId = await propose(T1, due.id);
      await notify();
      await toldHoursAgo(due.id, 80);

      return [due, requestId];
    }

    /** Puts the only mail of a category into a state of the dispatcher. */
    async function waiting(
      category: string,
      status: string,
      leaseMinutes: number | null
    ): Promise<void> {
      await getAdminSql()`
        UPDATE awcms_email_messages
        SET status = ${status},
            next_attempt_at = now() + make_interval(mins => ${leaseMinutes}::int)
        WHERE category = ${category}
      `;
    }

    const cleanups = async () =>
      [
        ...((await getAdminSql()`
          SELECT attributes FROM awcms_audit_events
          WHERE action = 'erasure_notice_mail.cleared' ORDER BY created_at
        `) as { attributes: unknown }[])
      ].map((row) => row.attributes);

    test("the first mail with the approval, the second on the next run after it was sent", async () => {
      const [, requestId] = await told("leaves");
      await deliver(T1);
      expect((await notify()).mailsCleared).toBe(0);

      expect(await answer(T1, requestId)).toEqual([200]);
      expect(await only(BEFORE)).toMatchObject({ ...cleared, status: "sent" });
      expect((await only(AFTER)).to_address).toBe("leaves@example.test");
      expect(await deliver(T1)).toHaveLength(1);
      expect(await notify()).toMatchObject({
        mailsCancelled: 0,
        mailsCleared: 1
      });
      expect(await only(AFTER)).toMatchObject({ ...cleared, status: "sent" });
      expect(await cleanups()).toEqual([
        { cancelled: 0, cleared: 1 },
        { cancelled: 0, cleared: 1 }
      ]);
    });

    test.each([
      ["queued", null],
      ["retry_wait", 30],
      ["sending", -1]
    ] as const)(
      "a notice before that still waits (%s, %p minutes) is cancelled and cleared with the approval, and never sent",
      async (status, lease) => {
        const [, requestId] = await told("waits");
        await waiting(BEFORE, status, lease);

        expect(await answer(T1, requestId)).toEqual([200]);
        expect(await only(BEFORE)).toMatchObject({
          ...cleared,
          status: "cancelled"
        });
        expect((await deliver(T1)).map((mail) => mail.subject)).toEqual([
          "Example One: we erased your account data"
        ]);
        expect(await cleanups()).toEqual([{ cancelled: 1, cleared: 1 }]);
      }
    );

    test("a notice before in the hands of a dispatcher is left to it, and taken when the lease is over", async () => {
      const [, requestId] = await told("leased");
      await waiting(BEFORE, "sending", 2);

      expect(await answer(T1, requestId)).toEqual([200]);
      expect(await only(BEFORE)).toMatchObject({
        status: "sending",
        to_address: "leased@example.test"
      });
      await waiting(BEFORE, "sending", -1);
      expect(await notify()).toMatchObject({
        mailsCancelled: 1,
        mailsCleared: 1
      });
    });

    test("a dispatcher that takes the notice before at the same moment keeps it", async () => {
      const [, requestId] = await told("claimed");
      let approval: ReturnType<typeof answer> | undefined;

      await getAdminSql().begin(async (tx) => {
        await tx`
          UPDATE awcms_email_messages
          SET status = 'sending', next_attempt_at = now() + interval '2 minutes'
          WHERE category = ${BEFORE}
        `;
        approval = answer(T1, requestId);
        await Bun.sleep(2500);
      });

      expect(await approval!).toEqual([200]);
      expect(await only(BEFORE)).toMatchObject({
        status: "sending",
        to_address: "claimed@example.test"
      });
    });

    test("an approval touches the mail of its own account only", async () => {
      const [, first] = await told("first");
      expect(await answer(T1, first)).toEqual([200]);
      const [, second] = await told("second");
      // The backlog of somebody else, which the daily job would take.
      await getAdminSql()`
        UPDATE awcms_email_messages
        SET status = 'queued', to_address = 'backlog@example.test'
        WHERE category = ${BEFORE} AND to_address = '[erased]'
      `;

      expect(await answer(T1, second)).toEqual([200]);
      expect(
        (await mails(BEFORE)).map(({ status, to_address }) => [
          status,
          to_address
        ])
      ).toEqual([
        ["queued", "backlog@example.test"],
        ["cancelled", "[erased]"]
      ]);
    });

    test("a request of the person cancels a notice before that waits", async () => {
      const subject = await account(T1, "asked", 84 * DAY);
      const maker = await account(T1, "maker", null);
      await notify();
      const request = await withTenantOrThrow(getRuntimeSql(), T1, (tx) =>
        createErasureRequest(tx, T1, {
          subjectTenantUserId: subject.id,
          requestedBy: maker.id,
          reason: "the person asked for erasure",
          correlationId: null
        })
      );

      expect(await answer(T1, request.id)).toEqual([200]);
      expect(await only(BEFORE)).toMatchObject({
        ...cleared,
        status: "cancelled"
      });
    });

    test("a refused or rejected erasure cancels nothing", async () => {
      const [, requestId] = await told("stays");
      const staff = await account(T1, "staff", null);
      const holdId = await placeHold(T1, staff.id, "identity_access.sessions");
      expect((await answer(T1, requestId))[0]).toBe(409);
      await endHold(T1, staff.id, holdId);
      expect((await decide(T1, requestId, "reject")).status).toBe(200);
      expect(await notify()).toMatchObject({ mailsCancelled: 0 });
      expect((await only(BEFORE)).status).toBe("queued");
    });

    test("a notice after that still waits 7 days after the erasure is cancelled and cleared, not earlier", async () => {
      const [, requestId] = await told("stuck");
      await deliver(T1);
      expect(await answer(T1, requestId)).toEqual([200]);
      await waiting(AFTER, "retry_wait", 30);
      const erasedDaysAgo = (days: number) => getAdminSql()`
        UPDATE awcms_data_lifecycle_erasure_notices
        SET after_recorded_at = now() - make_interval(hours => ${days * DAY}::int)
      `;

      await erasedDaysAgo(6.5);
      expect(await notify(MAIL_OFF)).toMatchObject({
        mailsCancelled: 0,
        mailsCleared: 0
      });
      await erasedDaysAgo(7);
      expect(await notify(MAIL_OFF)).toMatchObject({
        mailsCancelled: 1,
        mailsCleared: 1
      });
      expect(await only(AFTER)).toMatchObject({
        ...cleared,
        status: "cancelled"
      });
    });

    test("under a legal hold on the mail the notice before is cancelled, and keeps its text until the hold ends", async () => {
      const staff = await account(T1, "staff", null);
      const [, requestId] = await told("keptmail");
      const holdId = await placeHold(T1, staff.id, "email.messages");

      expect(await answer(T1, requestId)).toEqual([200]);
      expect(await only(BEFORE)).toMatchObject({
        status: "cancelled",
        to_address: "keptmail@example.test"
      });
      expect((await notify()).mailsCleared).toBe(0);
      await endHold(T1, staff.id, holdId);
      expect(await notify()).toMatchObject({
        mailsCancelled: 0,
        mailsCleared: 1
      });
    });

    // Step 7 of docs/awcms/restore-drill.md: the backup holds the proposal open, and the
    // replay erases without completing it.
    test.each([true, false])(
      "after a restore and a replay the open proposal is approved again and nobody is written to (told before the backup: %p)",
      async (toldBefore) => {
        const due = await account(T1, "restored", 91 * DAY);
        const requestId = await propose(T1, due.id);
        if (toldBefore) {
          await notify();
          await toldHoursAgo(due.id, 80);
        }
        const { counts, notes } = await replayErasures({
          sql: getRuntimeSql(),
          relist: async () => true,
          entries: [
            {
              line: 1,
              tenantId: T1,
              kind: "subject_request",
              id: requestId,
              scope: "account_class",
              subjectTenantUserId: due.id,
              recipientHashes: null,
              executedAt: new Date().toISOString()
            }
          ],
          backupTakenAt: new Date(),
          actors: new Map([[T1, (await checkerOf(T1)).id]])
        });

        expect([counts.subject_request, notes]).toEqual([{ erased: 1 }, []]);
        expect(await isErased(due)).toBe(true);
        expect(await requestStatus(requestId)).toBe("pending_approval");

        await notify();
        expect(await answer(T1, requestId)).toEqual([200]);
        expect((await mails()).map((mail) => mail.status)).toEqual(
          toldBefore ? ["cancelled"] : []
        );
        expect(await deliver(T1)).toEqual([]);
        expect(await notices(due.id)).toMatchObject([
          {
            before_outcome: toldBefore ? "queued" : "no_address",
            after_outcome: "no_address"
          }
        ]);
      }
    );

    test("a legal hold on everything keeps the text as well", async () => {
      const staff = await account(T1, "staff", null);
      const [, requestId] = await told("keptall");
      await deliver(T1);
      expect(await answer(T1, requestId)).toEqual([200]);
      await deliver(T1);
      const holdId = await placeHold(T1, staff.id, null);

      expect((await notify()).mailsCleared).toBe(0);
      expect((await only(AFTER)).to_address).toBe("keptall@example.test");
      await endHold(T1, staff.id, holdId);
      expect((await notify()).mailsCleared).toBe(1);
    });

    test("the owner role can only cancel, only for an erased account, never under a live lease", async () => {
      const attempt = async (statement: string): Promise<string | number> => {
        try {
          return await getAdminSql().begin(async (tx) => {
            await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;
            await tx.unsafe("SET LOCAL ROLE awcms_account_erasure_notifier");
            const done = await tx.unsafe(statement);
            await tx.unsafe("RESET ROLE");

            return done.count as number;
          });
        } catch (error) {
          return String((error as { errno?: string }).errno);
        }
      };
      const set = (values: string, category = BEFORE) =>
        `UPDATE awcms_email_messages SET ${values}
         WHERE category = '${category}' AND tenant_id = '${T1}'`;
      const text = `to_address = '[erased]', to_address_masked = '[erased]', variables = '{}'::jsonb`;
      const [, requestId] = await told("floor");

      // Without a WHERE only the policy for UPDATE decides.
      const all = "UPDATE awcms_email_messages SET status = 'cancelled'";
      // Not erased yet: it cannot even be read.
      expect(await attempt("SELECT id FROM awcms_email_messages")).toBe(0);
      expect(await attempt(set("status = 'cancelled'"))).toBe(0);
      expect(await attempt(all)).toBe(0);
      expect(await answer(T1, requestId)).toEqual([200]);

      // The first mail is cancelled: its text can only be removed.
      expect(await attempt(set("to_address = 'x@example.test'"))).toBe("42501");
      // The second mail waits.
      expect(await attempt(set("status = 'sent'", AFTER))).toBe("42501");
      expect(await attempt(set(text, AFTER))).toBe("42501");
      expect(await attempt(set(`status = 'cancelled', ${text}`, AFTER))).toBe(
        "42501"
      );
      await waiting(AFTER, "sending", 2);
      expect(await attempt(set("status = 'cancelled'", AFTER))).toBe(0);
      // The first mail is cancelled already. Other mail, even when a notice points at it.
      await getAdminSql()`
        UPDATE awcms_email_messages
        SET category = 'auth.password_reset', template_key = 'auth.password_reset',
            status = 'queued'
        WHERE category = ${BEFORE}
      `;
      expect(await attempt(all)).toBe(0);

      await waiting(AFTER, "sent", null);
      expect(await attempt(set("status = 'cancelled'", AFTER))).toBe("42501");
      expect(await attempt(set("to_address = 'x@example.test'", AFTER))).toBe(
        "42501"
      );
      expect(await attempt(set(text, AFTER))).toBe(1);
    });
  });

  test("an administrator cannot cancel a queued notice", async () => {
    await account(T1, "cancelled", 84 * DAY);
    await notify();
    const [mail] = await mails();

    expect(
      await withTenantOrThrow(getRuntimeSql(), T1, (tx) =>
        cancelEmailMessage(tx, T1, mail!.id)
      )
    ).toEqual({ outcome: "erasure_notice" });
  });

  test("a notice after without its erasure does not block the approval, and is not sent twice", async () => {
    const due = await account(T1, "halfdone", 91 * DAY);
    const requestId = await propose(T1, due.id);
    await notify();
    await toldHoursAgo(due.id, 80);
    // Recorded and committed by another caller, which erased nothing.
    const rows = (await withTenantOrThrow(
      getRuntimeSql(),
      T1,
      (tx) => tx`
        SELECT awcms_record_account_erasure_notice_after(
          ${T1}, ${due.id}, 'queued', 'halfdone@example.test', ${HASH}) AS outcome
      `
    )) as { outcome: string | null }[];
    const [first] = await notices(due.id);

    expect(rows[0]!.outcome).toBe("queued");
    expect(await answer(T1, requestId)).toEqual([200]);
    expect(await notices(due.id)).toEqual([first!]);
    expect(await mails(AFTER)).toHaveLength(1);
    // The approval queued no mail, and its audit event says so.
    const [approval] = (await getAdminSql()`
      SELECT attributes->>'noticeAfter' AS notice_after FROM awcms_audit_events
      WHERE action = 'subject_erasure.approved'
    `) as { notice_after: string }[];
    expect(approval!.notice_after).toBe("already_queued");
  });

  describe("the text", () => {
    test("subject and variables are those of the template, in the language of the person, else of the organization", async () => {
      await siteProfile(T1);

      for (const [tenant, locale, expected] of [
        [T1, undefined, "en"],
        [T1, "id", "id"],
        [T2, undefined, "id"],
        [T2, "en", "en"]
      ] as const) {
        const label = `text-${tenant[1]}-${locale ?? "default"}`;
        const due = await account(tenant, label, 91 * DAY, { locale });
        const requestId = await propose(tenant, due.id);
        await notify();
        await toldHoursAgo(due.id, 80);
        // The approval clears this one.
        const queued = await mails(BEFORE);
        expect(await answer(tenant, requestId)).toEqual([200]);
        queued.push(...(await mails(AFTER)));

        for (const category of [BEFORE, AFTER]) {
          const mail = queued.find(
            (row) =>
              row.category === category &&
              row.to_address === `${label}@example.test`
          )!;
          const rendered = renderEmailTemplate(
            erasureNoticeTemplate(category)!,
            mail.variables,
            category,
            mail.locale
          );

          expect(mail.locale).toBe(expected);
          expect(mail.subject).toBe(rendered.subject);
          expect(rendered.textBody).not.toContain("{{");
          expect(Object.keys(mail.variables).sort()).toEqual(
            [...erasureNoticeVariables(category)!].sort()
          );
          expect(mail.variables.reference).toBe(due.id.slice(0, 8));
          expect(mail.variables.contact).toBe(
            tenant === T1
              ? "Example One, privacy@example.test, +62 21 555 0100"
              : "Contoh Dua"
          );
        }
      }
    });

    test("the date is the first day on which the erasure can happen", async () => {
      const normal = await account(T1, "normal", 84 * DAY);
      await account(T1, "overdue", 300 * DAY);
      await notify();
      const [dates] = (await getAdminSql()`
        SELECT to_char((SELECT deactivated_at FROM awcms_tenant_users WHERE id = ${normal.id})
                         AT TIME ZONE 'UTC' + interval '90 days', 'FMDD FMMonth YYYY') AS normal,
               to_char(now() AT TIME ZONE 'UTC' + interval '72 hours', 'FMDD FMMonth YYYY') AS overdue
      `) as { normal: string; overdue: string }[];
      const dateOf = async (value: string) =>
        (await mails()).find((mail) => mail.to_address === value)!.variables
          .date!;

      expect(await dateOf("normal@example.test")).toBe(dates!.normal);
      expect(await dateOf("overdue@example.test")).toBe(dates!.overdue);
    });

    test("the dispatcher sends both, and neither names the person", async () => {
      const due = await account(T1, "Delivered", 91 * DAY);
      const requestId = await propose(T1, due.id);
      await notify();
      const [before] = await deliver(T1);

      expect(before!.subject).toBe(
        "Example One: we will erase your account data"
      );
      expect(JSON.stringify(before)).not.toContain("Person Delivered");

      await toldHoursAgo(due.id, 80);
      expect(await answer(T1, requestId)).toEqual([200]);
      const [after] = await deliver(T1);

      expect(after!.subject).toBe("Example One: we erased your account data");
      expect(after!.to).toEqual(before!.to);
      expect(JSON.stringify(after)).not.toContain("Person Delivered");
      expect(after!.textBody).not.toContain("{{");
    });

    test("no name and no address in the audit events, the notice table or the answer of the route", async () => {
      const due = await account(T1, "secretname", 91 * DAY);
      const requestId = await propose(T1, due.id);
      const early = await decide(T1, requestId);
      await notify();
      await toldHoursAgo(due.id, 80);
      const done = await decide(T1, requestId);
      const audit = (await getAdminSql()`
        SELECT action, attributes, message FROM awcms_audit_events ORDER BY created_at
      `) as { action: string; attributes: Record<string, unknown> }[];
      const stored = (await getAdminSql()`
        SELECT * FROM awcms_data_lifecycle_erasure_notices
      `) as unknown[];

      expect(
        audit.find((row) => row.action === "account_erasure_notice.recorded")!
          .attributes
      ).toEqual({ before: { queued: 1 }, after: {} });
      expect(
        audit.find((row) => row.action === "subject_erasure.approved")!
          .attributes.noticeAfter
      ).toBe("queued");
      expect(
        JSON.stringify([audit, stored, early.body, done.body])
      ).not.toMatch(/secretname/i);
    });
  });

  describe("security:readiness", () => {
    test("notices a changed floor, function, gate or grant", async () => {
      const admin = getAdminSql();

      expect(await findProfileErasureNoticeFindings(admin)).toEqual([]);

      for (const [damage, repair] of [
        [
          "ALTER TABLE awcms_subject_requests DISABLE TRIGGER awcms_subject_requests_erasure_notice_guard",
          "ALTER TABLE awcms_subject_requests ENABLE TRIGGER awcms_subject_requests_erasure_notice_guard"
        ],
        [
          "GRANT SELECT (password_hash) ON awcms_identities TO awcms_account_erasure_notifier",
          "REVOKE SELECT (password_hash) ON awcms_identities FROM awcms_account_erasure_notifier"
        ],
        [
          "GRANT awcms_account_erasure_notifier TO awcms_worker",
          "REVOKE awcms_account_erasure_notifier FROM awcms_worker"
        ],
        ...ACCOUNT_ERASURE_NOTICE_FUNCTIONS.map(
          ({ signature }) =>
            [
              `GRANT EXECUTE ON FUNCTION ${signature} TO PUBLIC`,
              `REVOKE EXECUTE ON FUNCTION ${signature} FROM PUBLIC`
            ] as const
        )
      ] as const) {
        await admin.unsafe(damage);

        try {
          expect([
            damage,
            (await findProfileErasureNoticeFindings(admin)).length > 0
          ]).toEqual([damage, true]);
        } finally {
          await admin.unsafe(repair);
        }
      }

      for (const pin of ACCOUNT_ERASURE_NOTIFIER_FLOOR_POLICIES) {
        const using = pin.expression ? "USING" : "WITH CHECK";

        await admin.unsafe(
          `ALTER POLICY ${pin.policy} ON ${pin.table} ${using} (true)`
        );

        try {
          expect(
            (await findProfileErasureNoticeFindings(admin)).join()
          ).toContain(pin.policy);
        } finally {
          await admin.unsafe(
            `ALTER POLICY ${pin.policy} ON ${pin.table} ${using} (${pin.expression || pin.withCheck})`
          );
        }
      }

      for (const { signature } of ACCOUNT_ERASURE_NOTICE_FUNCTIONS) {
        const [{ source }] = (await admin`
          SELECT pg_get_functiondef(${signature}::regprocedure) AS source
        `) as [{ source: string }];

        await admin.unsafe(source.replace("BEGIN", "BEGIN NULL;"));

        try {
          expect(await findProfileErasureNoticeFindings(admin)).toEqual([
            expect.stringContaining("its body is no longer the reviewed one")
          ]);
        } finally {
          await admin.unsafe(source);
        }
      }

      expect(await findProfileErasureNoticeFindings(admin)).toEqual([]);
    });

    test("the warning counts accounts nobody tried to tell, and addresses that stayed", async () => {
      const admin = getAdminSql();
      const due = await account(T1, "forgotten", 91 * DAY);
      await account(T1, "not yet", 85 * DAY);
      const rejected = await account(T1, "rejected", 91 * DAY);

      expect(
        (await decide(T1, await propose(T1, rejected.id), "reject")).status
      ).toBe(200);
      expect(await readErasureNoticeState(admin)).toEqual({
        overdue: 0,
        accountsNotTold: 1,
        tenantsWithoutContact: 1,
        mailsNotCleared: 0,
        mailsWaiting: 0
      });

      const requestId = await propose(T1, due.id);
      await siteProfile(T1);
      await notify();
      await toldHoursAgo(due.id, 80);
      expect(await answer(T1, requestId)).toEqual([200]);
      await deliver(T1);
      await admin`
        UPDATE awcms_email_messages SET sent_at = now() - interval '8 days'
        WHERE status = 'sent'
      `;
      // Erased only now: the job has not had its 7 days yet.
      expect((await readErasureNoticeState(admin)).mailsNotCleared).toBe(0);
      await admin`
        UPDATE awcms_subject_requests SET decided_at = now() - interval '8 days'
        WHERE id = ${requestId}
      `;
      expect(await readErasureNoticeState(admin)).toEqual({
        overdue: 0,
        accountsNotTold: 0,
        tenantsWithoutContact: 0,
        mailsNotCleared: 1,
        mailsWaiting: 0
      });

      // Not sent for more than 7 days after the erasure.
      await admin`
        UPDATE awcms_email_messages SET status = 'retry_wait', sent_at = NULL
        WHERE status = 'sent'
      `;
      expect(await readErasureNoticeState(admin)).toMatchObject({
        mailsNotCleared: 0,
        mailsWaiting: 1
      });
      await admin`
        UPDATE awcms_subject_requests SET decided_at = now() - interval '6 days'
        WHERE id = ${requestId}
      `;
      expect((await readErasureNoticeState(admin)).mailsWaiting).toBe(0);
    });
  });
});
