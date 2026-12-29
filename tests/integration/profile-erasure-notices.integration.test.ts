/**
 * The notice before and after the automatic erasure of a profile that no account owns
 * (Issue #2405, `sql/1190` and `sql/1191`), against a real PostgreSQL, with the jobs on
 * the role they run as in production (`awcms_worker`).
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
  getAdminSql,
  getRuntimeSql,
  getWorkerRoleSql,
  grantOutboundHoldToOwner,
  integrationEnabled,
  ownerDatabaseUrl,
  resetDatabase,
  setOutboundHold,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  clearErasureNoticeMail,
  listProfileErasureNoticeCandidates,
  recordProfileErasureNotice,
  type ErasureNoticeDependencies
} from "../../src/modules/data-lifecycle/application/erasure-notices";
import { runProfileErasureNotices } from "../../src/modules/data-lifecycle/application/profile-erasure-notices-job";
import { anonymizeRetainedProfiles } from "../../src/modules/data-lifecycle/application/retained-profile-anonymization";
import { runRetainedProfileAnonymization } from "../../src/modules/data-lifecycle/application/retained-profile-anonymization-job";
import {
  PROFILE_REFERRERS,
  type ProfileReferrer
} from "../../src/modules/data-lifecycle/domain/retained-profile-referrers";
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
import {
  ERASURE_NOTICE_FUNCTIONS,
  readErasureNoticeState
} from "../../scripts/lib/erasure-notice-readiness";
import { findProfileErasureNoticeFindings } from "../../scripts/security-readiness";

const T1 = "e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1";
const T2 = "e2e2e2e2-e2e2-4e2e-8e2e-e2e2e2e2e2e2";
const DAY = 24;
const BEFORE = "system.erasure_notice_before";
const AFTER = "system.erasure_notice_after";

const MAIL_ON: ErasureNoticeDependencies = {
  mail: createErasureNoticeMailAdapter(true)
};
const MAIL_OFF: ErasureNoticeDependencies = {
  mail: createErasureNoticeMailAdapter(false)
};

const DISPATCH_ENV = {
  EMAIL_ENABLED: "true",
  EMAIL_PROVIDER: "log",
  EMAIL_FROM_ADDRESS: "noreply@example.test"
} as unknown as NodeJS.ProcessEnv;

let counter = 0;

const context = (dryRun = false) => ({
  runId: crypto.randomUUID(),
  correlationId: "erasure-notices-test",
  signal: new AbortController().signal,
  dryRun
});

function workerReady(): boolean {
  if (workerRoleActivated) return true;

  if (process.env.CI) {
    throw new Error("awcms_worker is not activated, so nothing was tested.");
  }

  return false;
}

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

async function profile(
  tenant: string,
  label: string,
  deletedHours: number,
  type: "person" | "organization" = "person"
): Promise<string> {
  counter += 1;
  const rows = (await getAdminSql()`
    INSERT INTO awcms_profiles
      (tenant_id, profile_type, display_name, legal_name, deleted_at)
    VALUES (${tenant}, ${type}, ${`Person ${label}`}, ${`Legal ${label}`},
            now() - make_interval(hours => ${deletedHours}::int))
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function address(
  tenant: string,
  profileId: string,
  value: string,
  options: { primary?: boolean; deleted?: boolean } = {}
): Promise<string> {
  counter += 1;
  const rows = (await getAdminSql()`
    INSERT INTO awcms_profile_identifiers
      (tenant_id, profile_id, identifier_type, normalized_value, value_hash,
       masked_value, is_primary, deleted_at)
    VALUES (${tenant}, ${profileId}, 'email', ${value}, ${`hash-${counter}`},
            ${`${value[0]}***@e***`}, ${options.primary === true},
            ${options.deleted === true ? getAdminSql()`now()` : null})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

const notify = (
  dependencies = MAIL_ON,
  options: { dryRun?: boolean; batchLimit?: number; maxPasses?: number } = {}
) =>
  runProfileErasureNotices(
    getWorkerRoleSql(),
    context(options.dryRun),
    dependencies,
    options
  );

const sweep = (
  dependencies = MAIL_ON,
  options: { dryRun?: boolean; batchLimit?: number; maxPasses?: number } = {}
) =>
  runRetainedProfileAnonymization(
    getWorkerRoleSql(),
    context(options.dryRun),
    dependencies,
    options
  );

type Notice = {
  before_outcome: string;
  after_outcome: string | null;
  before_message_id: string | null;
  after_message_id: string | null;
};

async function notices(profileId: string): Promise<Notice[]> {
  const rows = (await getAdminSql()`
    SELECT before_outcome, after_outcome, before_message_id, after_message_id
    FROM awcms_data_lifecycle_erasure_notices
    WHERE profile_id = ${profileId} ORDER BY episode_started_at
  `) as Notice[];

  return [...rows];
}

type Mail = {
  id: string;
  category: string;
  template_key: string;
  to_address: string;
  to_address_hash: string;
  subject: string;
  variables: Record<string, string>;
  purpose: string;
  locale: string;
  status: string;
};

async function mails(category?: string): Promise<Mail[]> {
  const rows = (await getAdminSql()`
    SELECT id, category, template_key, to_address, to_address_hash, subject,
           variables, purpose, locale, status
    FROM awcms_email_messages ORDER BY created_at, id
  `) as Mail[];

  return category ? rows.filter((row) => row.category === category) : rows;
}

/** Moves the notice before back in time, as if it had been queued `hours` ago. */
async function toldHoursAgo(profileId: string, hours: number): Promise<void> {
  await getAdminSql()`
    UPDATE awcms_data_lifecycle_erasure_notices
    SET before_recorded_at = now() - make_interval(hours => ${hours}::int)
    WHERE profile_id = ${profileId}
  `;
}

async function isErased(profileId: string): Promise<boolean> {
  const rows = (await getAdminSql()`
    SELECT display_name FROM awcms_profiles WHERE id = ${profileId}
  `) as { display_name: string }[];

  return rows[0]!.display_name === "[erased]";
}

async function hold(
  tenant: string,
  descriptorKey: string | null = null
): Promise<string> {
  const staff = (await getAdminSql()`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenant}, 'person', 'Staff') RETURNING id
  `) as { id: string }[];
  counter += 1;
  const identity = (await getAdminSql()`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenant}, ${staff[0]!.id}, ${`staff-${counter}@example.test`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const user = (await getAdminSql()`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenant}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];
  const rows = (await getAdminSql()`
    INSERT INTO awcms_data_lifecycle_legal_holds
      (tenant_id, descriptor_key, scope_description, reason, authority_reference,
       requested_by)
    VALUES (${tenant}, ${descriptorKey}, 'scope', 'reason long enough', 'ref-1',
            ${user[0]!.id})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function release(holdId: string): Promise<void> {
  await getAdminSql()`
    UPDATE awcms_data_lifecycle_legal_holds
    SET status = 'released', released_at = now(), release_reason = 'over',
        released_by = requested_by
    WHERE id = ${holdId}
  `;
}

/** A live row of each table that keeps a profile. */
const REFER: Record<string, (profileId: string) => Promise<unknown>> = {
  awcms_identities: (id) => getAdminSql()`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${T1}, ${id}, ${`account-${id}@example.test`}, 'x')
  `,
  awcms_procurement_suppliers: (id) => getAdminSql()`
    INSERT INTO awcms_procurement_suppliers (tenant_id, vendor_code, name, profile_id)
    VALUES (${T1}, ${`V${(counter += 1)}`}, 'Supplier', ${id})
  `,
  awcms_hr_employments: (id) => getAdminSql()`
    INSERT INTO awcms_hr_employments (tenant_id, profile_id, employee_no, hired_on)
    VALUES (${T1}, ${id}, ${`E${(counter += 1)}`}, '2020-01-01')
  `,
  awcms_whatsapp_messages: (id) => getAdminSql()`
    INSERT INTO awcms_whatsapp_messages
      (tenant_id, idempotency_key, template_key, purpose, recipient, recipient_hash,
       recipient_masked, body, profile_id)
    VALUES (${T1}, ${`k${(counter += 1)}`}, 't.k', 'transactional', 'r',
            ${`h${counter}`}, 'r***', 'b', ${id})
  `,
  awcms_profile_entity_links: (id) => getAdminSql()`
    INSERT INTO awcms_profile_entity_links
      (tenant_id, profile_id, module_key, entity_type, entity_id)
    VALUES (${T1}, ${id}, 'm', 'e', ${crypto.randomUUID()})
  `
};

async function siteProfile(
  tenant: string,
  email: string | null,
  phone: string | null
): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_site_profile (tenant_id, contact_email, contact_phone)
    VALUES (${tenant}, ${email}, ${phone})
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
    env: DISPATCH_ENV,
    now: new Date(Date.now() + 1000),
    resolveProvider: () => provider
  });

  return received;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("notices about the automatic erasure of a profile (#2405)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status, default_locale)
      VALUES (${T1}, 'en-one', 'Example One', 'active', 'en'),
             (${T2}, 'en-two', 'Contoh  Dua', 'active', 'id')
    `;
  });

  describe("the notice before", () => {
    test("goes out from 7 days before the erasure, once, to the address of the profile", async () => {
      if (!workerReady()) return;

      const early = await profile(T1, "early", 83 * DAY - 2);
      const due = await profile(T1, "due", 83 * DAY + 2);
      await address(T1, early, "early@example.test");
      await address(T1, due, "due@example.test");

      const first = await notify();

      expect(first.notices).toEqual({ queued: 1 });
      expect(await notices(early)).toEqual([]);
      expect(await notices(due)).toMatchObject([
        { before_outcome: "queued", after_outcome: null }
      ]);

      const queued = await mails();

      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({
        id: (await notices(due))[0]!.before_message_id,
        category: BEFORE,
        template_key: BEFORE,
        to_address: "due@example.test",
        to_address_hash: buildEmailRecipientHashes(
          T1,
          "due@example.test",
          requireEmailRecipientRing()
        ).primary,
        purpose: "security",
        status: "queued"
      });

      expect((await notify()).notices).toEqual({});
      expect(await mails()).toHaveLength(1);
      expect(await isErased(due)).toBe(false);
    });

    test("two runs at the same moment queue one mail", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "parallel", 84 * DAY);
      await address(T1, due, "parallel@example.test");

      const runs = await Promise.all([notify(), notify(), notify()]);

      expect(runs.flatMap((run) => run.failedTenants)).toEqual([]);
      expect(await notices(due)).toHaveLength(1);
      expect(await mails()).toHaveLength(1);
    });

    test("uses the primary address, and none that was deleted or cannot receive mail", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "many", 84 * DAY);
      await address(T1, due, "primary@example.test", { primary: true });
      await address(T1, due, "newer@example.test");
      const only = await profile(T1, "unusable", 84 * DAY);
      await address(T1, only, "gone@example.test", { deleted: true });
      await address(T1, only, "not-an-address");

      expect((await notify()).notices).toEqual({ queued: 1, no_address: 1 });
      expect((await mails()).map((mail) => mail.to_address)).toEqual([
        "primary@example.test"
      ]);
      expect(await notices(only)).toMatchObject([
        { before_outcome: "no_address" }
      ]);
    });

    test("a person without an address gets the notice when one is added", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "late", 84 * DAY);

      expect((await notify()).notices).toEqual({ no_address: 1 });

      await address(T1, due, "late@example.test");
      // Asked again once a day, not on every pass.
      expect((await notify()).notices).toEqual({});
      await toldHoursAgo(due, 13);
      expect((await notify()).notices).toEqual({ queued: 1 });
      expect(await notices(due)).toMatchObject([{ before_outcome: "queued" }]);
    });

    test("an address blocked by an administrator is not used; an unsubscribe does not hold it back", async () => {
      if (!workerReady()) return;

      const blocked = await profile(T1, "blocked", 84 * DAY);
      const left = await profile(T1, "left", 84 * DAY);
      await address(T1, blocked, "blocked@example.test");
      await address(T1, left, "left@example.test");

      for (const [value, reason] of [
        ["blocked@example.test", "manual"],
        ["left@example.test", "unsubscribed"]
      ] as const) {
        await getAdminSql()`
          INSERT INTO awcms_email_suppression_list
            (tenant_id, recipient_hash, recipient_masked, reason)
          VALUES (${T1}, ${
            buildEmailRecipientHashes(T1, value, requireEmailRecipientRing())
              .primary
          }, 'x***', ${reason})
        `;
      }

      expect((await notify()).notices).toEqual({ queued: 1, suppressed: 1 });
      expect((await mails()).map((mail) => mail.to_address)).toEqual([
        "left@example.test"
      ]);
    });

    test("e-mail off and a suspended organization are recorded as such", async () => {
      if (!workerReady()) return;

      const one = await profile(T1, "one", 84 * DAY);
      await address(T1, one, "one@example.test");

      expect((await notify(MAIL_OFF)).notices).toEqual({ email_off: 1 });
      await toldHoursAgo(one, 13);
      await getAdminSql()`
        UPDATE awcms_tenants SET status = 'suspended' WHERE id = ${T1}
      `;
      expect((await notify()).notices).toEqual({ tenant_inactive: 1 });
      expect(await mails()).toEqual([]);
    });

    test("a legal hold stops it, and it comes when the hold ends", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "held", 84 * DAY);
      await address(T1, due, "held@example.test");
      const holdId = await hold(T1);

      expect((await notify()).notices).toEqual({});

      await release(holdId);
      expect((await notify()).notices).toEqual({ queued: 1 });
    });

    test.each(
      PROFILE_REFERRERS.map((entry): [string, ProfileReferrer] => [
        entry.table,
        entry
      ])
    )("a profile that %s keeps gets no notice", async (table) => {
      if (!workerReady()) return;

      const kept = await profile(T1, "kept", 91 * DAY);
      const free = await profile(T1, "free", 91 * DAY);
      await address(T1, kept, "kept@example.test");
      await address(T1, free, "free@example.test");
      await REFER[table]!(kept);

      expect((await notify()).notices).toEqual({ queued: 1 });
      expect((await mails()).map((mail) => mail.to_address)).toEqual([
        "free@example.test"
      ]);
      expect(await sweep()).toMatchObject({ noticesBefore: {} });
      expect(await notices(kept)).toEqual([]);
    });

    test("the list of people to tell and the erasure look at the same tables", async () => {
      const tablesOf = async (policy: string) => {
        const rows = (await getAdminSql()`
          SELECT DISTINCT d.refobjid::regclass::text AS name
          FROM pg_policy p
          JOIN pg_depend d ON d.classid = 'pg_policy'::regclass AND d.objid = p.oid
           AND d.refclassid = 'pg_class'::regclass
          WHERE p.polname = ${policy} ORDER BY 1
        `) as { name: string }[];

        return rows.map((row) => row.name);
      };
      const notifier = await tablesOf("awcms_profiles_erasure_notifier_floor");

      expect(notifier).toEqual(
        await tablesOf("awcms_profiles_anonymizer_floor_update")
      );
      expect(notifier).toEqual(
        [
          "awcms_data_lifecycle_legal_holds",
          "awcms_profiles",
          ...PROFILE_REFERRERS.map((entry) => entry.table)
        ].sort()
      );
    });

    test("an organization is no person: no text about personal data, counted with its own reason, erased on time", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "firm", 91 * DAY, "organization");
      await address(T1, due, "firm@example.test");

      expect((await notify()).notices).toEqual({ not_a_person: 1 });
      expect(await sweep()).toMatchObject({
        profilesAnonymized: 1,
        noticesBefore: { not_a_person: 1 },
        noticesAfter: { not_a_person: 1 }
      });
      expect(await mails()).toEqual([]);
    });

    test("an address that is blocked after the notice was queued gets nothing from the dispatcher", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "blocked later", 84 * DAY);
      await address(T1, due, "later@example.test");
      await notify();
      await getAdminSql()`
        INSERT INTO awcms_email_suppression_list
          (tenant_id, recipient_hash, recipient_masked, reason)
        VALUES (${T1}, ${(await mails())[0]!.to_address_hash}, 'x***', 'manual')
      `;

      expect(await deliver(T1)).toEqual([]);
      expect((await mails())[0]!.status).toBe("suppressed");
    });

    test("a dry run counts and writes nothing", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "dry", 84 * DAY);
      await address(T1, due, "dry@example.test");
      await profile(T1, "dry without", 84 * DAY);

      const run = await notify(MAIL_ON, { dryRun: true });

      expect(run).toMatchObject({ due: 2, withoutAddress: 1, notices: {} });
      expect(await notices(due)).toEqual([]);
      expect(await mails()).toEqual([]);
    });
  });

  describe("the erasure waits", () => {
    test("71 hours after the notice nothing is erased, 73 hours after it is, with one notice after", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "wait", 91 * DAY);
      await address(T1, due, "wait@example.test");
      await notify();

      await toldHoursAgo(due, 71);
      expect(await sweep()).toMatchObject({
        profilesAnonymized: 0,
        noticesAfter: {}
      });
      expect(await isErased(due)).toBe(false);

      await toldHoursAgo(due, 73);
      expect(await sweep()).toMatchObject({
        profilesAnonymized: 1,
        identifiersAnonymized: 1,
        noticesBefore: {},
        noticesAfter: { queued: 1 },
        failedTenants: []
      });
      expect(await isErased(due)).toBe(true);
      expect(await notices(due)).toMatchObject([
        { before_outcome: "queued", after_outcome: "queued" }
      ]);

      const after = await mails(AFTER);

      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({
        id: (await notices(due))[0]!.after_message_id,
        to_address: "wait@example.test"
      });

      await sweep();
      await notify();
      expect(await mails()).toHaveLength(2);
    });

    test("the sweep alone tells people first and erases nothing on that run", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "backlog", 200 * DAY);
      await address(T1, due, "backlog@example.test");

      expect(await sweep(MAIL_ON, { dryRun: true })).toMatchObject({
        profilesAnonymized: 0,
        profilesNotTold: 1
      });
      expect(await sweep()).toMatchObject({
        profilesAnonymized: 0,
        noticesBefore: { queued: 1 },
        noticesAfter: {}
      });
      expect(await isErased(due)).toBe(false);
      expect((await mails()).map((mail) => mail.category)).toEqual([BEFORE]);
    });

    test("somebody who cannot be told is erased on time, and counted", async () => {
      if (!workerReady()) return;

      const early = await profile(T1, "no mail early", 89 * DAY);
      const due = await profile(T1, "no mail", 91 * DAY);

      expect(await sweep()).toMatchObject({
        profilesAnonymized: 1,
        noticesBefore: { no_address: 1 },
        noticesAfter: { no_address: 1 }
      });
      expect(await isErased(due)).toBe(true);
      expect(await isErased(early)).toBe(false);
      expect(await notices(due)).toMatchObject([
        { before_outcome: "no_address", after_outcome: "no_address" }
      ]);
    });

    test("an old 'cannot be told' is asked again before the erasure, not trusted", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "asked again", 91 * DAY);
      await notify();
      await address(T1, due, "again@example.test");
      await toldHoursAgo(due, 100);

      expect(await sweep()).toMatchObject({
        profilesAnonymized: 0,
        noticesBefore: { queued: 1 }
      });
      expect(await isErased(due)).toBe(false);
    });

    test("a suspended organization does not delay the erasure", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "suspended", 91 * DAY);
      await address(T1, due, "suspended@example.test");
      await getAdminSql()`
        UPDATE awcms_tenants SET status = 'suspended' WHERE id = ${T1}
      `;

      expect(await sweep()).toMatchObject({
        profilesAnonymized: 1,
        noticesAfter: { tenant_inactive: 1 }
      });
      expect(await mails()).toEqual([]);
    });

    test("a legal hold that starts after the notice stops the erasure", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "held later", 91 * DAY);
      await address(T1, due, "heldlater@example.test");
      await notify();
      await toldHoursAgo(due, 100);
      await hold(T1);

      expect(await sweep()).toMatchObject({
        profilesAnonymized: 0,
        noticesAfter: {}
      });
      expect(await isErased(due)).toBe(false);
      expect(await mails(AFTER)).toEqual([]);
    });

    test("restored and deleted again starts over", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "twice", 91 * DAY);
      await address(T1, due, "twice@example.test");
      await notify();
      await toldHoursAgo(due, 100);

      await getAdminSql()`
        UPDATE awcms_profiles SET deleted_at = NULL WHERE id = ${due}
      `;
      expect(await sweep()).toMatchObject({ profilesAnonymized: 0 });

      await getAdminSql()`
        UPDATE awcms_profiles SET deleted_at = now() - interval '90 days 1 hour'
        WHERE id = ${due}
      `;
      expect(await sweep()).toMatchObject({
        profilesAnonymized: 0,
        noticesBefore: { queued: 1 }
      });
      expect(await notices(due)).toHaveLength(2);
      expect(await isErased(due)).toBe(false);
    });

    test("told and not told people in one backlog, in pages smaller than the backlog", async () => {
      if (!workerReady()) return;

      const told: string[] = [];
      const fresh: string[] = [];

      for (let i = 0; i < 6; i += 1) {
        const id = await profile(T1, `mix${i}`, (100 + i) * DAY);
        await address(T1, id, `mix${i}@example.test`);
        (i % 2 === 0 ? told : fresh).push(id);
      }
      await notify();
      for (const id of told) await toldHoursAgo(id, 80);
      await getAdminSql()`
        DELETE FROM awcms_data_lifecycle_erasure_notices
        WHERE profile_id = ANY (${getAdminSql().array(fresh, "uuid")})
      `;

      expect(await sweep(MAIL_ON, { batchLimit: 2 })).toMatchObject({
        profilesAnonymized: 3,
        identifiersAnonymized: 3,
        noticesBefore: { queued: 3 },
        noticesAfter: { queued: 3 },
        failedTenants: []
      });
      for (const id of told) expect(await isErased(id)).toBe(true);
      for (const id of fresh) expect(await isErased(id)).toBe(false);
    });

    test("a profile with more addresses than one page loses all of them", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "full", 91 * DAY);
      for (let i = 0; i < 5; i += 1) {
        await address(T1, due, `full${i}@example.test`);
      }
      await notify();
      await toldHoursAgo(due, 80);

      expect(await sweep(MAIL_ON, { batchLimit: 2 })).toMatchObject({
        profilesAnonymized: 1,
        identifiersAnonymized: 5,
        noticesAfter: { queued: 1 }
      });
    });

    test("a notice after without its erasure does not block the erasure, and is not sent twice", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "half done", 91 * DAY);
      await address(T1, due, "half@example.test");
      await notify();
      await toldHoursAgo(due, 80);
      // Another caller recorded the notice after and committed, but erased nothing.
      const recorded = await withTenantOrThrow(
        getWorkerRoleSql(),
        T1,
        async (tx) => {
          const [candidate] = await listProfileErasureNoticeCandidates(
            tx,
            T1,
            "after",
            1
          );

          return recordProfileErasureNotice(
            tx,
            T1,
            "after",
            candidate!,
            MAIL_ON
          );
        },
        { workClass: "maintenance" }
      );
      const [first] = await notices(due);

      expect(recorded).toBe("queued");
      expect(await sweep()).toMatchObject({
        profilesAnonymized: 1,
        // This run queued no mail.
        noticesAfter: { already_queued: 1 },
        failedTenants: []
      });
      expect(await isErased(due)).toBe(true);
      expect(await notices(due)).toEqual([first!]);
      expect(await mails(AFTER)).toHaveLength(1);
    });

    test("two sweeps at the same moment send one notice after", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "race", 91 * DAY);
      await address(T1, due, "race@example.test");
      await notify();
      await toldHoursAgo(due, 80);
      await Promise.all([sweep(), sweep()]);
      await sweep();

      expect(await isErased(due)).toBe(true);
      expect(await mails(AFTER)).toHaveLength(1);
    });
  });

  describe("both or neither", () => {
    test.each([
      [
        "the erasure fails",
        "awcms_profiles",
        "UPDATE",
        "RAISE EXCEPTION 'boom'"
      ],
      ["the erasure does nothing", "awcms_profiles", "UPDATE", "RETURN NULL"],
      [
        "the mail fails",
        "awcms_email_messages",
        "INSERT",
        "RAISE EXCEPTION 'boom'"
      ]
    ])("when %s nothing stays behind", async (_what, table, event, action) => {
      if (!workerReady()) return;

      const due = await profile(T1, "atomic", 91 * DAY);
      await address(T1, due, "atomic@example.test");
      await notify();
      await toldHoursAgo(due, 80);
      const mailsBefore = (await mails()).length;

      await getAdminSql().unsafe(`
        CREATE FUNCTION awcms_test_boom() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN ${action}; END $$;
        CREATE TRIGGER awcms_test_boom BEFORE ${event} ON ${table}
          FOR EACH ROW EXECUTE FUNCTION awcms_test_boom();
      `);

      try {
        const run = await sweep();

        expect(run.failedTenants.map((failure) => failure.tenantId)).toEqual([
          T1
        ]);
        expect(run).toMatchObject({ profilesAnonymized: 0, noticesAfter: {} });
      } finally {
        await getAdminSql().unsafe("DROP FUNCTION awcms_test_boom() CASCADE");
      }

      expect(await isErased(due)).toBe(false);
      expect((await notices(due))[0]!.after_outcome).toBeNull();
      expect(await mails()).toHaveLength(mailsBefore);

      expect(await sweep()).toMatchObject({ profilesAnonymized: 1 });
    });
  });

  describe("the database refuses what skips the notice", () => {
    test("the erasure of an older release erases nothing", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "old release", 91 * DAY);
      await address(T1, due, "old@example.test");
      const erase = () =>
        withTenantOrThrow(
          getWorkerRoleSql(),
          T1,
          (tx) => anonymizeRetainedProfiles(tx, T1, 100),
          { workClass: "maintenance" }
        );

      expect(await erase()).toEqual({ profiles: 0, identifiers: 0 });
      await notify();
      await toldHoursAgo(due, 100);
      // Told long enough ago, but without the notice after in the same transaction.
      expect(await erase()).toEqual({ profiles: 0, identifiers: 0 });
      expect(await isErased(due)).toBe(false);
    });

    test.each([
      ["awcms_worker", () => getWorkerRoleSql()],
      ["awcms_app", () => getRuntimeSql()]
    ])(
      "%s cannot write a notice or a mail of its categories",
      async (role, sql) => {
        if (role === "awcms_worker" && !workerReady()) return;

        const due = await profile(T1, "forged", 91 * DAY);
        await address(T1, due, "forged@example.test");
        await notify();
        const mail = (await mails())[0]!;
        const as = async (work: (tx: Bun.SQL) => Promise<unknown>) => {
          expect(await outcomeOf(sql(), T1, work)).toBe("42501");
        };

        await as(
          (tx) => tx`
          UPDATE awcms_data_lifecycle_erasure_notices
          SET before_recorded_at = now() - interval '80 hours'
        `
        );
        await as(
          (tx) => tx`
          INSERT INTO awcms_data_lifecycle_erasure_notices
            (tenant_id, profile_id, episode_started_at, before_outcome, before_recorded_at)
          VALUES (${T1}, ${crypto.randomUUID()}, now(), 'no_address', now())
        `
        );

        for (const category of [BEFORE, AFTER]) {
          await as(
            (tx) => tx`
            INSERT INTO awcms_email_messages
              (tenant_id, category, template_key, to_address, to_address_hash,
               to_address_masked, subject, variables, purpose)
            VALUES (${T1}, ${category}, ${category}, 'x@example.test', 'h', 'x***',
                    'Anything', '{}'::jsonb, 'security')
          `
          );
          // The template decides the text, so the key alone is refused as well.
          await as(
            (tx) => tx`
            INSERT INTO awcms_email_messages
              (tenant_id, category, template_key, to_address, to_address_hash,
               to_address_masked, subject, variables, purpose)
            VALUES (${T1}, 'auth.password_reset', ${category}, 'x@example.test', 'h',
                    'x***', 'Anything', '{}'::jsonb, 'security')
          `
          );
        }
        await as(
          (tx) => tx`
          UPDATE awcms_email_messages SET to_address = 'else@example.test'
          WHERE id = ${mail.id}
        `
        );
        expect((await mails())[0]!.to_address).toBe("forged@example.test");
      }
    );

    test("the runtime role cannot turn a notice into another mail", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "moved", 84 * DAY);
      await address(T1, due, "moved@example.test");
      await notify();
      const before = await mails();

      expect(
        await outcomeOf(
          getRuntimeSql(),
          T1,
          (tx) => tx`
            UPDATE awcms_email_messages
            SET category = 'auth.password_reset', template_key = 'auth.password_reset',
                to_address = 'else@example.test'
          `
        )
      ).toBe("42501");
      expect(await mails()).toEqual(before);
    });

    test("an administrator cannot cancel a queued notice: the 72 hours would run for somebody who was not told", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "cancelled", 84 * DAY);
      await address(T1, due, "cancelled@example.test");
      await notify();
      const [mail] = await mails();

      expect(
        await withTenantOrThrow(getRuntimeSql(), T1, (tx) =>
          cancelEmailMessage(tx, T1, mail!.id)
        )
      ).toEqual({ outcome: "erasure_notice" });
      expect((await mails())[0]!.status).toBe("queued");
    });

    test("the runtime role cannot turn a queued mail into a notice", async () => {
      await getAdminSql()`
        INSERT INTO awcms_email_messages
          (tenant_id, category, template_key, to_address, to_address_hash,
           to_address_masked, subject, variables, purpose)
        VALUES (${T1}, 'auth.password_reset', 'auth.password_reset', 'a@example.test',
                'h', 'a***', 'Reset', '{}'::jsonb, 'security')
      `;
      expect(
        await outcomeOf(
          getRuntimeSql(),
          T1,
          (tx) => tx`
            UPDATE awcms_email_messages SET category = ${BEFORE}, template_key = ${BEFORE}
          `
        )
      ).toBe("42501");
    });

    test("another organization's list and notices are refused", async () => {
      if (!workerReady()) return;

      const other = await profile(T2, "other", 91 * DAY);
      const call = (work: (tx: Bun.SQL) => Promise<unknown>) =>
        outcomeOf(getWorkerRoleSql(), T1, work);

      expect(
        await call((tx) =>
          listProfileErasureNoticeCandidates(tx, T2, "before", 10)
        )
      ).toBe("42501");
      expect(
        await call(
          (tx) => tx`
            SELECT awcms_record_profile_erasure_notice(
              ${T2}, ${other}, 'before', 'email_off', NULL, NULL)
          `
        )
      ).toBe("42501");
      // The right tenant with a foreign profile: nothing is written.
      const rows = (await withTenantOrThrow(
        getWorkerRoleSql(),
        T1,
        (tx) => tx`
          SELECT awcms_record_profile_erasure_notice(
            ${T1}, ${other}, 'before', 'email_off', NULL, NULL) AS outcome
        `,
        { workClass: "maintenance" }
      )) as { outcome: string | null }[];

      expect(rows[0]!.outcome).toBeNull();
      expect(await notices(other)).toEqual([]);
    });

    test("the worker cannot claim 'no address' for a person who has one", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "claimed", 91 * DAY);
      await address(T1, due, "claimed@example.test");

      const rows = (await withTenantOrThrow(
        getWorkerRoleSql(),
        T1,
        (tx) => tx`
          SELECT awcms_record_profile_erasure_notice(
            ${T1}, ${due}, 'before', 'no_address', NULL, NULL) AS outcome
        `,
        { workClass: "maintenance" }
      )) as { outcome: string | null }[];

      expect(rows[0]!.outcome).toBeNull();
      expect(await notices(due)).toEqual([]);
    });

    test("a hash that is no keyed hash of an address is refused, not stored", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "hash", 91 * DAY);
      const identifier = await address(T1, due, "hash@example.test");

      for (const hash of [
        null,
        "",
        "hash@example.test",
        `k1:${"g".repeat(64)}`
      ]) {
        expect(
          await outcomeOf(
            getWorkerRoleSql(),
            T1,
            (tx) => tx`
              SELECT awcms_record_profile_erasure_notice(
                ${T1}, ${due}, 'before', 'queued', ${identifier}, ${hash})
            `
          )
        ).toBe("22023");
      }
      expect(await notices(due)).toEqual([]);
      expect(await mails()).toEqual([]);
    });

    test("the worker cannot call a person an organization", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "claimed firm", 91 * DAY);
      const rows = (await withTenantOrThrow(
        getWorkerRoleSql(),
        T1,
        (tx) => tx`
          SELECT awcms_record_profile_erasure_notice(
            ${T1}, ${due}, 'before', 'not_a_person', NULL, NULL) AS outcome
        `,
        { workClass: "maintenance" }
      )) as { outcome: string | null }[];

      expect(rows[0]!.outcome).toBeNull();
    });

    test("the worker cannot replace a queued notice, nor record the notice after within 72 hours", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "shortened", 91 * DAY);
      await address(T1, due, "shortened@example.test");
      await notify();
      await toldHoursAgo(due, 71);
      const before = await notices(due);
      const record = async (phase: string) => {
        const rows = (await withTenantOrThrow(
          getWorkerRoleSql(),
          T1,
          (tx) => tx`
            SELECT awcms_record_profile_erasure_notice(
              ${T1}, ${due}, ${phase}, 'email_off', NULL, NULL) AS outcome
          `,
          { workClass: "maintenance" }
        )) as { outcome: string | null }[];

        return rows[0]!.outcome;
      };

      expect(await record("before")).toBeNull();
      expect(await record("after")).toBeNull();
      expect(await notices(due)).toEqual(before);
    });

    test("the worker cannot delete a notice that still counts, only one past its retention", async () => {
      if (!workerReady()) return;

      const recent = await profile(T1, "recent", 84 * DAY);
      const old = await profile(T1, "old", 84 * DAY);
      const askedAgain = await profile(T1, "asked again", 84 * DAY);
      await address(T1, recent, "recent@example.test");
      await address(T1, old, "old@example.test");
      await address(T1, askedAgain, "asked@example.test");
      await notify();
      await getAdminSql()`
        UPDATE awcms_data_lifecycle_erasure_notices
        SET created_at = now() - interval '731 days' WHERE profile_id <> ${recent}
      `;
      await getAdminSql()`
        UPDATE awcms_data_lifecycle_erasure_notices
        SET before_recorded_at = now() - interval '731 days' WHERE profile_id = ${old}
      `;
      await withTenantOrThrow(
        getWorkerRoleSql(),
        T1,
        (tx) => tx`DELETE FROM awcms_data_lifecycle_erasure_notices`,
        { workClass: "maintenance" }
      );

      expect(await notices(recent)).toHaveLength(1);
      expect(await notices(old)).toHaveLength(0);
      // Told only now, although the row is old.
      expect(await notices(askedAgain)).toHaveLength(1);
    });

    test("security:readiness notices a changed floor, function, trigger or grant", async () => {
      const admin = getAdminSql();

      expect(await findProfileErasureNoticeFindings(admin)).toEqual([]);

      for (const [damage, repair] of [
        [
          "ALTER POLICY awcms_profiles_erasure_notifier_floor ON awcms_profiles USING (true)",
          null
        ],
        [
          "ALTER POLICY awcms_data_lifecycle_erasure_notices_worker_retention_floor ON awcms_data_lifecycle_erasure_notices USING (true)",
          null
        ],
        [
          "ALTER POLICY awcms_email_messages_erasure_notifier_floor ON awcms_email_messages WITH CHECK (true)",
          null
        ],
        [
          "ALTER POLICY awcms_email_messages_erasure_notifier_read_floor ON awcms_email_messages USING (true)",
          null
        ],
        [
          "ALTER TABLE awcms_email_messages DISABLE TRIGGER awcms_email_messages_erasure_notice_guard",
          "ALTER TABLE awcms_email_messages ENABLE TRIGGER awcms_email_messages_erasure_notice_guard"
        ],
        [
          "GRANT SELECT (value_encrypted) ON awcms_profile_identifiers TO awcms_erasure_notifier",
          "REVOKE SELECT (value_encrypted) ON awcms_profile_identifiers FROM awcms_erasure_notifier"
        ],
        [
          `GRANT EXECUTE ON FUNCTION ${ERASURE_NOTICE_FUNCTIONS[1]!.signature} TO awcms_app`,
          `REVOKE EXECUTE ON FUNCTION ${ERASURE_NOTICE_FUNCTIONS[1]!.signature} FROM awcms_app`
        ]
      ] as const) {
        const policy = /ALTER POLICY (\S+) ON (\S+)/.exec(damage);
        const saved = policy
          ? (
              (await admin`
              SELECT pg_get_expr(polqual, polrelid) AS using_expr,
                     pg_get_expr(polwithcheck, polrelid) AS check_expr
              FROM pg_policy WHERE polname = ${policy[1]!}
            `) as { using_expr: string | null; check_expr: string | null }[]
            )[0]!
          : null;

        await admin.unsafe(damage);

        try {
          expect([
            damage,
            (await findProfileErasureNoticeFindings(admin)).length > 0
          ]).toEqual([damage, true]);
        } finally {
          await admin.unsafe(
            repair ??
              `ALTER POLICY ${policy![1]} ON ${policy![2]} ${
                saved!.using_expr
                  ? `USING (${saved!.using_expr})`
                  : `WITH CHECK (${saved!.check_expr})`
              }`
          );
        }
      }

      // Both pins of a body: the text and the hash.
      for (const { signature } of ERASURE_NOTICE_FUNCTIONS.slice(0, 2)) {
        const [{ source }] = (await admin`
          SELECT pg_get_functiondef(${signature}::regprocedure) AS source
        `) as [{ source: string }];

        await admin.unsafe(source.replaceAll("72 hours", "71 hours"));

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
  });

  describe("the address of an erased person leaves the mail queue", () => {
    const cleared = {
      to_address: "[erased]",
      to_address_masked: "[erased]",
      variables: {}
    };

    async function stored(category: string) {
      const rows = (await getAdminSql()`
        SELECT to_address, to_address_masked, to_address_hash, variables, status
        FROM awcms_email_messages WHERE category = ${category}
      `) as Record<string, unknown>[];

      return rows[0]!;
    }

    async function erased(value: string): Promise<void> {
      const due = await profile(T1, "leaves", 91 * DAY);
      await address(T1, due, value);
      await notify();
      await toldHoursAgo(due, 80);
    }

    test("each of the two mails loses address and variables once it was sent and the profile is erased; the hash stays", async () => {
      if (!workerReady()) return;

      await erased("leaves@example.test");
      const { to_address_hash: hash } = await stored(BEFORE);
      await deliver(T1);

      // Sent, but the person is not erased yet.
      expect((await notify()).mailsCleared).toBe(0);
      expect(await stored(BEFORE)).toMatchObject({
        to_address: "leaves@example.test"
      });

      // The sweep does it itself: the other job may be switched off.
      expect(await sweep()).toMatchObject({
        profilesAnonymized: 1,
        mailsCleared: 1,
        mailsCancelled: 0
      });
      expect(await stored(BEFORE)).toMatchObject({
        ...cleared,
        to_address_hash: hash,
        status: "sent"
      });
      // The second mail is still waiting to be sent.
      expect(await stored(AFTER)).toMatchObject({
        to_address: "leaves@example.test"
      });

      expect((await deliver(T1)).map((mail) => mail.to)).toEqual([
        [{ address: "leaves@example.test" }]
      ]);
      expect((await notify()).mailsCleared).toBe(1);
      expect(await stored(AFTER)).toMatchObject({
        ...cleared,
        to_address_hash: hash
      });
      expect((await notify()).mailsCleared).toBe(0);
    });

    test("the sweep alone removes the address from the second mail as well", async () => {
      if (!workerReady()) return;

      await erased("alone@example.test");
      await deliver(T1);
      await sweep();
      await deliver(T1);

      expect(await sweep()).toMatchObject({
        profilesAnonymized: 0,
        mailsCleared: 1
      });
      expect(await stored(AFTER)).toMatchObject({ ...cleared, status: "sent" });
    });

    test("the sweep reaches every mail when a page is smaller than the backlog", async () => {
      if (!workerReady()) return;

      for (const label of ["first", "second", "third"]) {
        await erased(`${label}@example.test`);
      }
      await deliver(T1);
      await sweep();
      await deliver(T1);

      expect(await sweep(MAIL_ON, { batchLimit: 1 })).toMatchObject({
        profilesAnonymized: 0,
        mailsCleared: 3,
        tenantsHitPassLimit: []
      });
    });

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

    test.each([
      ["queued", null],
      ["queued", 30],
      ["retry_wait", 30],
      ["sending", -1]
    ] as const)(
      "a notice before that still waits (%s, %p minutes) is cancelled and cleared with the erasure, and never sent",
      async (status, lease) => {
        if (!workerReady()) return;

        await erased("waits@example.test");
        const { to_address_hash: hash } = await stored(BEFORE);
        await waiting(BEFORE, status, lease);

        expect(await sweep()).toMatchObject({
          profilesAnonymized: 1,
          mailsCancelled: 1,
          mailsCleared: 1
        });
        expect(await stored(BEFORE)).toMatchObject({
          ...cleared,
          to_address_hash: hash,
          status: "cancelled"
        });
        expect((await deliver(T1)).map((mail) => mail.subject)).toEqual([
          "Example One: we erased your data"
        ]);
      }
    );

    test("a notice before in the hands of a dispatcher is left to it, and taken when the lease is over", async () => {
      if (!workerReady()) return;

      await erased("leased@example.test");
      await waiting(BEFORE, "sending", 2);

      expect(await sweep()).toMatchObject({
        profilesAnonymized: 1,
        mailsCancelled: 0,
        mailsCleared: 0
      });
      expect(await stored(BEFORE)).toMatchObject({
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
      if (!workerReady()) return;

      await erased("claimed@example.test");
      let running: ReturnType<typeof sweep> | undefined;

      await getAdminSql().begin(async (tx) => {
        await tx`
          UPDATE awcms_email_messages
          SET status = 'sending', next_attempt_at = now() + interval '2 minutes'
          WHERE category = ${BEFORE}
        `;
        running = sweep();
        await Bun.sleep(1500);
      });

      expect(await running!).toMatchObject({
        profilesAnonymized: 1,
        mailsCancelled: 0
      });
      expect(await stored(BEFORE)).toMatchObject({
        status: "sending",
        to_address: "claimed@example.test"
      });
    });

    test("a notice after that still waits 7 days after the erasure is cancelled and cleared, not earlier", async () => {
      if (!workerReady()) return;

      await erased("stuck@example.test");
      await deliver(T1);
      await sweep();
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
      expect(await stored(AFTER)).toMatchObject({
        ...cleared,
        status: "cancelled"
      });
    });

    test("under a legal hold on the mail the notice before is cancelled too, and keeps its text until the hold ends", async () => {
      if (!workerReady()) return;

      await erased("heldwaits@example.test");
      const holdId = await hold(T1, "email.messages");

      expect(await sweep()).toMatchObject({
        profilesAnonymized: 1,
        mailsCancelled: 1,
        mailsCleared: 0
      });
      expect(await stored(BEFORE)).toMatchObject({
        status: "cancelled",
        to_address: "heldwaits@example.test"
      });

      await release(holdId);
      expect(await notify()).toMatchObject({
        mailsCancelled: 0,
        mailsCleared: 1
      });
    });

    test("the waiting notice of somebody who is not erased stays", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "not yet", 84 * DAY);
      await address(T1, due, "notyet@example.test");

      expect(await notify()).toMatchObject({ mailsCancelled: 0 });
      expect(await notify()).toMatchObject({ mailsCancelled: 0 });
      expect(await stored(BEFORE)).toMatchObject({ status: "queued" });
    });

    test("with a page smaller than the backlog, the mail of the erasure itself is cancelled first", async () => {
      if (!workerReady()) return;

      // Erased while a dispatcher held the mail, which waits again now.
      await erased("backlog@example.test");
      await waiting(BEFORE, "sending", 2);
      await sweep();
      await erased("newest@example.test");
      await waiting(BEFORE, "queued", null);

      expect(
        await sweep(MAIL_ON, { batchLimit: 1, maxPasses: 1 })
      ).toMatchObject({ profilesAnonymized: 1, mailsCancelled: 1 });
      expect(
        (await mails(BEFORE))
          .filter((mail) => mail.status === "queued")
          .map((mail) => mail.to_address)
      ).toEqual(["backlog@example.test"]);
      expect(await sweep(MAIL_ON, { batchLimit: 1 })).toMatchObject({
        mailsCancelled: 1,
        mailsCleared: 1
      });
    });

    test("the owner role can only cancel, only for an erased person, never under a live lease", async () => {
      if (!workerReady()) return;

      const attempt = async (statement: string): Promise<string | number> => {
        try {
          return await getAdminSql().begin(async (tx) => {
            await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;
            await tx.unsafe("SET LOCAL ROLE awcms_erasure_notifier");
            const done = await tx.unsafe(statement);
            await tx.unsafe("RESET ROLE");

            return done.count as number;
          });
        } catch (error) {
          return String((error as { errno?: string }).errno);
        }
      };
      const set = (values: string) =>
        `UPDATE awcms_email_messages SET ${values}
         WHERE category = '${BEFORE}' AND tenant_id = '${T1}'`;
      const text = `to_address = '[erased]', to_address_masked = '[erased]', variables = '{}'::jsonb`;

      await erased("floor@example.test");
      // Not erased yet: it cannot even be read.
      expect(await attempt("SELECT id FROM awcms_email_messages")).toBe(0);
      expect(await attempt(set("status = 'cancelled'"))).toBe(0);
      // Without a WHERE only the policy for UPDATE decides.
      const all = "UPDATE awcms_email_messages SET status = 'cancelled'";
      expect(await attempt(all)).toBe(0);

      await hold(T1, "email.messages");
      await getAdminSql()`
        UPDATE awcms_profiles SET display_name = '[erased]', legal_name = '[erased]'
        WHERE tenant_id = ${T1} AND deleted_at IS NOT NULL
      `;
      expect(await attempt("SELECT id FROM awcms_email_messages")).toBe(1);
      expect(await attempt(set("status = 'sent'"))).toBe("42501");
      expect(await attempt(set(`status = 'sent', ${text}`))).toBe("42501");
      expect(await attempt(set(text))).toBe("42501");
      // The hold protects the text, also in one step with the cancelling.
      expect(await attempt(set(`status = 'cancelled', ${text}`))).toBe("42501");

      await waiting(BEFORE, "sending", 2);
      expect(await attempt(set("status = 'cancelled'"))).toBe(0);

      await getAdminSql()`
        INSERT INTO awcms_email_messages
          (tenant_id, category, template_key, to_address, to_address_hash,
           to_address_masked, subject, purpose)
        VALUES (${T1}, 'auth.password_reset', 'auth.password_reset',
                'floor@example.test', 'h', 'f***', 'Reset', 'security')
      `;
      expect(
        await attempt(
          `UPDATE awcms_email_messages SET status = 'cancelled'
           WHERE category = 'auth.password_reset'`
        )
      ).toBe(0);
      expect(await attempt(all)).toBe(0);
      // Not even when a notice points at it.
      await getAdminSql()`
        UPDATE awcms_data_lifecycle_erasure_notices
        SET after_outcome = 'queued', after_recorded_at = now(), after_message_id =
          (SELECT id FROM awcms_email_messages WHERE category = 'auth.password_reset')
      `;
      expect(await attempt(all)).toBe(0);

      await waiting(BEFORE, "sent", null);
      await getAdminSql()`
        UPDATE awcms_data_lifecycle_legal_holds
        SET status = 'released', released_at = now(), release_reason = 'over',
            released_by = requested_by
      `;
      expect(await attempt(set("to_address = 'else@example.test'"))).toBe(
        "42501"
      );
      // A mail that was sent stays "sent" on record.
      expect(await attempt(set("status = 'cancelled'"))).toBe("42501");
      expect(await attempt(set(`status = 'cancelled', ${text}`))).toBe("42501");
      expect(await attempt(set(text))).toBe(1);

      // Also a cancelled mail can only lose its text.
      await waiting(BEFORE, "cancelled", null);
      expect(await attempt(set("to_address = 'else@example.test'"))).toBe(
        "42501"
      );
    });

    test("mail of other people and other mail of the same address stay", async () => {
      if (!workerReady()) return;

      await erased("shared@example.test");
      const other = await profile(T1, "other", 84 * DAY);
      await address(T1, other, "shared@example.test");
      await notify();
      await getAdminSql()`
        INSERT INTO awcms_email_messages
          (tenant_id, category, template_key, to_address, to_address_hash,
           to_address_masked, subject, variables, purpose, status)
        VALUES (${T1}, 'auth.password_reset', 'auth.password_reset',
                'shared@example.test', 'h', 's***', 'Reset', '{"a": "b"}'::jsonb,
                'security', 'sent')
      `;
      await deliver(T1);

      expect(await sweep()).toMatchObject({ mailsCleared: 1 });
      expect(
        (await mails()).filter(
          (mail) => mail.to_address === "shared@example.test"
        )
      ).toHaveLength(3);
    });

    test.each(["email.messages", null])(
      "a legal hold on the mail (%p) wins, and it is cleared when the hold ends",
      async (descriptorKey) => {
        if (!workerReady()) return;

        await erased("held@example.test");
        await deliver(T1);
        await sweep();
        await deliver(T1);
        const holdId = await hold(T1, descriptorKey);

        expect((await notify()).mailsCleared).toBe(0);
        expect(await stored(AFTER)).toMatchObject({
          to_address: "held@example.test"
        });

        await release(holdId);
        expect((await notify()).mailsCleared).toBe(1);
      }
    );

    test("a dry run clears nothing, another organization is refused, and the audit event holds a count", async () => {
      if (!workerReady()) return;

      await erased("audited@example.test");
      await sweep();
      await deliver(T1);
      await notify(MAIL_ON, { dryRun: true });
      await sweep(MAIL_ON, { dryRun: true });
      expect(await stored(AFTER)).toMatchObject({
        to_address: "audited@example.test"
      });
      expect(
        await outcomeOf(getWorkerRoleSql(), T2, (tx) =>
          clearErasureNoticeMail(tx, T1, 10)
        )
      ).toBe("42501");
      expect(
        await outcomeOf(getRuntimeSql(), T1, (tx) =>
          clearErasureNoticeMail(tx, T1, 10)
        )
      ).toBe("42501");

      await notify();
      const audit = (await getAdminSql()`
        SELECT attributes FROM awcms_audit_events
        WHERE action = 'erasure_notice_mail.cleared' ORDER BY created_at
      `) as { attributes: unknown }[];

      expect(audit.map((row) => row.attributes)).toEqual([
        { cancelled: 1, cleared: 1 },
        { cancelled: 0, cleared: 1 }
      ]);
    });
  });

  describe("the text", () => {
    test("the queued subject and variables are those of the template, in both languages", async () => {
      if (!workerReady()) return;

      await siteProfile(T1, "privacy@example.test", "+62 21 555 0100");

      for (const tenant of [T1, T2]) {
        const due = await profile(tenant, "Text", 91 * DAY);
        await address(tenant, due, `text-${tenant[1]}@example.test`);
        await notify();
        await toldHoursAgo(due, 80);
        // The sweep clears this one.
        const queued = await mails(BEFORE);
        await sweep();
        queued.push(...(await mails(AFTER)));

        for (const category of [BEFORE, AFTER]) {
          const mail = queued.find(
            (row) =>
              row.category === category &&
              row.to_address === `text-${tenant[1]}@example.test`
          )!;
          const rendered = renderEmailTemplate(
            erasureNoticeTemplate(category)!,
            mail.variables,
            category,
            mail.locale
          );

          expect(mail.locale).toBe(tenant === T1 ? "en" : "id");
          expect(mail.subject).toBe(rendered.subject);
          expect(rendered.textBody).not.toContain("{{");
          expect(Object.keys(mail.variables).sort()).toEqual(
            [...erasureNoticeVariables(category)!].sort()
          );
          expect(mail.variables.reference).toBe(due.slice(0, 8));
          expect(mail.variables.contact).toBe(
            tenant === T1
              ? "Example One, privacy@example.test, +62 21 555 0100"
              : "Contoh Dua"
          );
        }
      }
    });

    test("the date is the first day on which the erasure can happen", async () => {
      if (!workerReady()) return;

      const normal = await profile(T1, "normal", 84 * DAY);
      const overdue = await profile(T2, "overdue", 300 * DAY);
      await address(T1, normal, "normal@example.test");
      await address(T2, overdue, "overdue@example.test");
      await notify();

      const [dates] = (await getAdminSql()`
        SELECT to_char((SELECT deleted_at FROM awcms_profiles WHERE id = ${normal})
                         AT TIME ZONE 'UTC' + interval '90 days', 'FMDD FMMonth YYYY') AS normal,
               to_char(now() AT TIME ZONE 'UTC' + interval '72 hours', 'FMDD') AS overdue_day
      `) as { normal: string; overdue_day: string }[];
      const queued = await mails(BEFORE);
      const dateOf = (value: string) =>
        queued.find((mail) => mail.to_address === value)!.variables.date!;

      expect(dateOf("normal@example.test")).toBe(dates!.normal);
      expect(dateOf("overdue@example.test")).toMatch(
        new RegExp(
          `^${dates!.overdue_day} (Januari|Februari|Maret|April|Mei|Juni|Juli|Agustus|September|Oktober|November|Desember) \\d{4}$`
        )
      );
    });

    test("the dispatcher sends both, and neither names the person", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "Delivered", 91 * DAY);
      await address(T1, due, "delivered@example.test");
      await notify();
      const [before] = await deliver(T1);

      expect(before!.subject).toBe("Example One: we will erase your data");
      expect(JSON.stringify(before)).not.toContain("Person Delivered");
      expect(before!.textBody).toContain("Contact: Example One");

      await toldHoursAgo(due, 80);
      await sweep();
      const [after] = await deliver(T1);

      expect(after!.subject).toBe("Example One: we erased your data");
      expect(after!.to).toEqual(before!.to);
      expect(JSON.stringify(after)).not.toContain("Person Delivered");
      expect(after!.textBody).not.toContain("{{");
    });

    test("no name and no address in the audit events or the notice table", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, "Secretname", 91 * DAY);
      await address(T1, due, "secretaddress@example.test");
      await notify();
      await toldHoursAgo(due, 80);
      await sweep();

      const audit = (await getAdminSql()`
        SELECT attributes, message, resource_id FROM awcms_audit_events
        WHERE action = 'profile_erasure_notice.recorded' ORDER BY created_at
      `) as { attributes: unknown }[];
      const stored = (await getAdminSql()`
        SELECT * FROM awcms_data_lifecycle_erasure_notices
      `) as unknown[];

      expect(audit.map((row) => row.attributes)).toEqual([
        { before: { queued: 1 }, after: {} },
        { before: {}, after: { queued: 1 } }
      ]);
      expect(JSON.stringify([audit, stored])).not.toMatch(
        /secretname|secretaddress/i
      );
    });
  });

  test("under an outbound hold nobody is told or erased (Issue #2437)", async () => {
    if (!workerReady()) return;

    const due = await profile(T1, "held", 91 * DAY);
    await address(T1, due, "held@example.test");
    await setOutboundHold(new Date().toISOString());

    try {
      await notify();
      await sweep();

      expect(await notices(due)).toEqual([]);
      expect(await mails()).toEqual([]);
      expect(await isErased(due)).toBe(false);
    } finally {
      await setOutboundHold(null);
    }

    await sweep();

    expect(await mails(BEFORE)).toHaveLength(1);
    expect(await isErased(due)).toBe(false);
  });

  test("a notice the release cancels is given again, with its 72 hours (Issue #2437)", async () => {
    if (!workerReady()) return;

    const due = await profile(T1, "restored", 91 * DAY);
    await address(T1, due, "restored@example.test");
    await notify();
    // Without the release forgetting it, the next sweep would erase.
    await toldHoursAgo(due, 73);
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

    expect(await notices(due)).toEqual([]);

    await sweep();

    expect(await isErased(due)).toBe(false);
    expect((await mails(BEFORE)).map((mail) => mail.status).sort()).toEqual([
      "cancelled",
      "queued"
    ]);
  });

  test("the readiness warning counts overdue profiles, organizations without a contact and addresses that stayed", async () => {
    await siteProfile(T2, null, "+62 21 555 0100");
    const overdue = await profile(T1, "overdue", 95 * DAY);
    await profile(T2, "fresh", 10 * DAY);

    expect(await readErasureNoticeState(getAdminSql())).toEqual({
      overdue: 1,
      accountsNotTold: 0,
      tenantsWithoutContact: 1,
      mailsNotCleared: 0,
      mailsWaiting: 0
    });

    if (!workerReady()) return;

    await address(T1, overdue, "stayed@example.test");
    await notify();
    await toldHoursAgo(overdue, 80);
    await sweep();
    await deliver(T1);
    await getAdminSql()`
      UPDATE awcms_email_messages SET sent_at = now() - interval '8 days'
      WHERE status = 'sent'
    `;
    // Sent long ago, but erased only now: the job has not had its 7 days yet.
    expect((await readErasureNoticeState(getAdminSql())).mailsNotCleared).toBe(
      0
    );
    await getAdminSql()`
      UPDATE awcms_data_lifecycle_erasure_notices
      SET before_recorded_at = now() - interval '12 days',
          after_recorded_at = now() - interval '8 days'
    `;
    // An erased profile is not overdue, and a firm needs no contact.
    await profile(T1, "firm", 10 * DAY, "organization");
    expect(await readErasureNoticeState(getAdminSql())).toEqual({
      overdue: 0,
      accountsNotTold: 0,
      tenantsWithoutContact: 0,
      mailsNotCleared: 1,
      mailsWaiting: 0
    });

    // Not sent for more than 7 days after the erasure.
    await getAdminSql()`
      UPDATE awcms_email_messages SET status = 'retry_wait', sent_at = NULL
      WHERE status = 'sent'
    `;
    expect(await readErasureNoticeState(getAdminSql())).toMatchObject({
      mailsNotCleared: 0,
      mailsWaiting: 1
    });
    await getAdminSql()`
      UPDATE awcms_data_lifecycle_erasure_notices
      SET after_recorded_at = now() - interval '6 days'
    `;
    expect((await readErasureNoticeState(getAdminSql())).mailsWaiting).toBe(0);
  });
});
