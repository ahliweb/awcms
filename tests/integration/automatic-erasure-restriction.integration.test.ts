/**
 * The automatic erasure of accounts and profiles waits while the processing of
 * that person's data is restricted (Issue #2463 step 1, ADR-0203, `sql/1250`),
 * against a real PostgreSQL, with the jobs on the role they run as in production
 * (`awcms_worker`) and two tenants.
 *
 * MUTATION PROOFS each test is written against (not run locally; CI only):
 *
 * - Drop the restriction clause of `awcms_retention_anonymization_due` -> the
 *   account tests go RED.
 * - Drop either clause of `awcms_retained_profile_eligible`, or that of the
 *   notice candidates -> the profile tests go RED.
 * - Drop the guard clause of the completion trigger -> "an approval cannot be
 *   completed" goes RED.
 * - Drop the restriction floors -> "the floor refuses" goes RED.
 * - Drop the retention lock of the proposal pass -> "waits for a pass" goes RED.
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
  accountToldHoursAgo,
  accountToldNow
} from "./account-erasure-notice-fixture";
import {
  assertRejected,
  getAdminSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { runAccountErasureNotices } from "../../src/modules/data-lifecycle/application/account-erasure-notices";
import type { ErasureNoticeDependencies } from "../../src/modules/data-lifecycle/application/erasure-notices";
import { recordRestriction } from "../../src/modules/data-lifecycle/application/processing-restriction-service";
import { runProfileErasureNotices } from "../../src/modules/data-lifecycle/application/profile-erasure-notices-job";
import {
  isStillDueForRetentionAnonymization,
  proposeRetentionAnonymizations
} from "../../src/modules/data-lifecycle/application/retention-anonymization";
import { runRetentionAnonymizationProposals } from "../../src/modules/data-lifecycle/application/retention-anonymization-job";
import { runRetainedProfileAnonymization } from "../../src/modules/data-lifecycle/application/retained-profile-anonymization-job";

const T1 = "a2463000-0000-4000-8000-00000000000a";
const T2 = "a2463000-0000-4000-8000-00000000000b";
const DAY = 24;

/** E-mail is switched off, so nobody can be told and nothing has to wait. */
const EMAIL_OFF: ErasureNoticeDependencies = {
  mail: { checkAddress: async () => ({ outcome: "email_off" }) }
};

type Ending = "refused" | "closed" | "lifted";

let counter = 0;
const staff = new Map<string, string>();

const context = (dryRun = false) => ({
  runId: crypto.randomUUID(),
  correlationId: "restricted-erasure-test",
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

async function profile(tenant: string, deletedDays?: number): Promise<string> {
  counter += 1;

  const [row] = (await getAdminSql()`
    INSERT INTO awcms_profiles
      (tenant_id, profile_type, display_name, legal_name, deleted_at)
    VALUES (${tenant}, 'person', ${`Display ${counter}`}, ${`Legal ${counter}`},
            now() - make_interval(hours => ${deletedDays === undefined ? null : deletedDays * DAY}::int))
    RETURNING id
  `) as { id: string }[];

  return row!.id;
}

async function identifier(tenant: string, profileId: string): Promise<string> {
  counter += 1;

  const [row] = (await getAdminSql()`
    INSERT INTO awcms_profile_identifiers
      (tenant_id, profile_id, identifier_type, normalized_value, value_hash,
       masked_value)
    VALUES (${tenant}, ${profileId}, 'email', ${`p-${counter}@example.test`},
            ${`hash-${counter}`}, 'p***@e***')
    RETURNING id
  `) as { id: string }[];

  return row!.id;
}

async function account(
  tenant: string,
  inactiveDays?: number
): Promise<{ id: string; profileId: string }> {
  const profileId = await profile(tenant);
  const admin = getAdminSql();
  const [identity] = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenant}, ${profileId}, ${`a-${counter}@example.test`}, 'hash')
    RETURNING id
  `) as { id: string }[];
  const [user] = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenant}, ${identity!.id}) RETURNING id
  `) as { id: string }[];

  if (inactiveDays !== undefined) {
    // The trigger of `sql/880` stamps "now" only, so a superuser switches it off.
    await admin.begin(async (tx) => {
      await tx.unsafe("SET LOCAL session_replication_role = replica");
      await tx`
        UPDATE awcms_tenant_users
        SET status = 'inactive',
            deactivated_at = now() - make_interval(days => ${inactiveDays}::int)
        WHERE id = ${user!.id}
      `;
    });
  }

  return { id: user!.id, profileId };
}

async function restrict(tenant: string, profileId: string): Promise<string> {
  const [row] = (await getAdminSql()`
    INSERT INTO awcms_processing_restrictions
      (tenant_id, profile_id, received_at, request_note, recorded_by)
    VALUES (${tenant}, ${profileId}, now(), 'Asked by letter.', ${staff.get(tenant)!})
    RETURNING id
  `) as { id: string }[];

  return row!.id;
}

async function apply(id: string): Promise<void> {
  await getAdminSql()`
    UPDATE awcms_processing_restrictions
    SET status = 'applied', decided_by = recorded_by, decided_at = now(),
        decision_reason = 'The request is complete.'
    WHERE id = ${id}
  `;
}

async function end(id: string, ending: Ending): Promise<void> {
  const admin = getAdminSql();

  if (ending === "refused") {
    await admin`
      UPDATE awcms_processing_restrictions
      SET status = 'refused', decided_by = recorded_by, decided_at = now(),
          decision_reason = 'The law forbids it.', refusal_ground = 'law_forbids'
      WHERE id = ${id}
    `;
    return;
  }

  if (ending === "closed") {
    await admin`
      UPDATE awcms_processing_restrictions
      SET status = 'closed', decided_by = recorded_by, decided_at = now(),
          decision_reason = 'Withdrawn by letter.', close_cause = 'withdrawn'
      WHERE id = ${id}
    `;
    return;
  }

  await admin`
    UPDATE awcms_processing_restrictions
    SET status = 'lifted', lifted_by = recorded_by, lifted_at = now(),
        lift_cause = 'person_ended', lift_reason = 'Ended by letter.'
    WHERE id = ${id}
  `;
}

async function isErased(profileId: string): Promise<boolean> {
  const [row] = (await getAdminSql()`
    SELECT display_name = '[erased]' AND legal_name = '[erased]' AS erased
    FROM awcms_profiles WHERE id = ${profileId}
  `) as { erased: boolean }[];

  return row!.erased;
}

async function identifierValue(id: string): Promise<string> {
  const [row] = (await getAdminSql()`
    SELECT normalized_value FROM awcms_profile_identifiers WHERE id = ${id}
  `) as { normalized_value: string }[];

  return row!.normalized_value;
}

async function noticeCount(subjectId: string): Promise<number> {
  const [row] = (await getAdminSql()`
    SELECT count(*)::int AS n FROM awcms_data_lifecycle_erasure_notices
    WHERE profile_id = ${subjectId} OR tenant_user_id = ${subjectId}
  `) as { n: number }[];

  return row!.n;
}

async function proposedFor(): Promise<string[]> {
  const rows = (await getAdminSql()`
    SELECT subject_tenant_user_id AS id FROM awcms_subject_requests
    WHERE origin = 'retention_sweep'
  `) as { id: string }[];

  return rows.map((row) => row.id).sort();
}

const sweep = (batchLimit?: number) =>
  runRetainedProfileAnonymization(
    getWorkerRoleSql(),
    context(),
    EMAIL_OFF,
    batchLimit === undefined ? {} : { batchLimit }
  );

const propose = () =>
  runRetentionAnonymizationProposals(getWorkerRoleSql(), context());

const suite = integrationEnabled ? describe : describe.skip;

suite("automatic erasure waits for a processing restriction (#2463)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await getAdminSql()`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
      VALUES (${T1}, 'res-one', 'Restricted One', 'active'),
             (${T2}, 'res-two', 'Restricted Two', 'active')
    `;
    staff.set(T1, (await account(T1)).id);
    staff.set(T2, (await account(T2)).id);
  });

  describe("profiles without an account", () => {
    for (const ending of ["refused", "closed", "lifted"] as const) {
      test(`a restricted person is kept and not told, until the request is ${ending}`, async () => {
        if (!workerReady()) return;

        // The oldest, so it would fill a batch of one.
        const restricted = await profile(T1, 200);
        const restrictedMail = await identifier(T1, restricted);
        const other = await profile(T1, 100);
        const elsewhere = await profile(T2, 100);
        const request = await restrict(T1, restricted);

        if (ending === "lifted") await apply(request);

        await runProfileErasureNotices(
          getWorkerRoleSql(),
          context(),
          EMAIL_OFF
        );
        const first = await sweep(1);

        expect(first.failedTenants).toEqual([]);
        expect(first.profilesAnonymized).toBe(2);
        expect(await isErased(other)).toBe(true);
        expect(await isErased(elsewhere)).toBe(true);
        expect(await isErased(restricted)).toBe(false);
        expect(await identifierValue(restrictedMail)).toEndWith(
          "@example.test"
        );
        expect(await noticeCount(restricted)).toBe(0);

        const dry = await runRetainedProfileAnonymization(
          getWorkerRoleSql(),
          context(true),
          EMAIL_OFF
        );
        expect(dry.profilesAnonymized).toBe(0);
        expect(dry.identifiersAnonymized).toBe(0);
        expect(dry.profilesNotTold).toBe(0);

        await end(request, ending);

        const second = await sweep();

        expect(second.profilesAnonymized).toBe(1);
        expect(await isErased(restricted)).toBe(true);
        expect(await identifierValue(restrictedMail)).toBe("[erased]");
      });
    }

    test("a restriction in one tenant holds nothing back in the other", async () => {
      if (!workerReady()) return;

      const mine = await profile(T1, 100);
      const theirs = await profile(T2, 100);

      await restrict(T2, theirs);
      await sweep();

      expect(await isErased(mine)).toBe(true);
      expect(await isErased(theirs)).toBe(false);
    });

    test("the floor refuses the role that erases, even when the function would not", async () => {
      const restricted = await profile(T1, 100);
      const mail = await identifier(T1, restricted);
      const free = await profile(T1, 100);
      const rollback = new Error("rollback");

      await restrict(T1, restricted);

      try {
        await getAdminSql().begin(async (tx) => {
          await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;
          // The floor of `sql/1191` is met, so that only the restriction refuses.
          await tx`
            INSERT INTO awcms_data_lifecycle_erasure_notices
              (tenant_id, profile_id, episode_started_at, before_outcome,
               before_recorded_at, after_outcome, after_recorded_at)
            SELECT tenant_id, id, deleted_at, 'no_address', now(), 'no_address', now()
            FROM awcms_profiles
            WHERE tenant_id = ${T1} AND deleted_at IS NOT NULL
          `;
          await tx.unsafe("SET LOCAL ROLE awcms_profile_anonymizer");

          const written = (await tx`
            UPDATE awcms_profiles
            SET display_name = '[erased]', legal_name = '[erased]', updated_at = now()
            WHERE id IN (${restricted}, ${free}) RETURNING id
          `) as { id: string }[];
          expect(written.map((row) => row.id)).toEqual([free]);

          const identifiers = (await tx`
            UPDATE awcms_profile_identifiers
            SET normalized_value = '[erased]',
                value_hash = '[erased]:00000000-0000-0000-0000-000000000000',
                masked_value = '[erased]', value_encrypted = '[erased]',
                value_hash_keyed = '[erased]:00000000-0000-0000-0000-000000000000',
                updated_at = now()
            WHERE id = ${mail} RETURNING id
          `) as unknown[];
          expect(identifiers).toHaveLength(0);

          throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
      }
    });
  });

  describe("accounts inactive for 90 days", () => {
    test("a restricted holder is not told and not proposed, until the request ends", async () => {
      if (!workerReady()) return;

      const restricted = await account(T1, 200);
      const other = await account(T1, 100);
      const elsewhere = await account(T2, 100);
      const request = await restrict(T1, restricted.profileId);

      await apply(request);
      await runAccountErasureNotices(getWorkerRoleSql(), context(), EMAIL_OFF);
      const first = await propose();

      expect(first.failedTenants).toEqual([]);
      expect(await proposedFor()).toEqual([other.id, elsewhere.id].sort());
      expect(await noticeCount(restricted.id)).toBe(0);
      expect(await noticeCount(other.id)).toBe(1);

      await end(request, "lifted");
      await runAccountErasureNotices(getWorkerRoleSql(), context(), EMAIL_OFF);
      await propose();

      expect(await proposedFor()).toContain(restricted.id);
      expect(await noticeCount(restricted.id)).toBe(1);
    });

    test("an approval cannot be completed while a request made after the proposal is open", async () => {
      if (!workerReady()) return;

      const subject = await account(T1, 100);

      await propose();
      await accountToldHoursAgo(getAdminSql(), subject.id);
      const request = await restrict(T1, subject.profileId);

      const due = () =>
        withTenantOrThrow(getRuntimeSql(), T1, (tx) =>
          isStillDueForRetentionAnonymization(tx, T1, subject.id)
        );
      // What the approval of an older release would write.
      const complete = () =>
        withTenantOrThrow(getRuntimeSql(), T1, async (tx) => {
          await tx`
            UPDATE awcms_subject_requests
            SET status = 'completed', decided_by = ${staff.get(T1)!}, decided_at = now()
            WHERE subject_tenant_user_id = ${subject.id}
          `;
        });

      expect(await due()).toBe(false);

      // The notice after is recorded, so that only the restriction refuses.
      const error = await assertRejected(
        getAdminSql().begin(async (tx) => {
          await accountToldNow(tx, subject.id);
          await tx`
            UPDATE awcms_subject_requests
            SET status = 'completed', decided_by = ${staff.get(T1)!}, decided_at = now()
            WHERE subject_tenant_user_id = ${subject.id}
          `;
        }),
        "completing a retention proposal of a restricted person"
      );
      expect(error.message).toContain("PROCESSING_RESTRICTED");
      await assertRejected(complete(), "the same as awcms_app");

      await end(request, "closed");
      expect(await due()).toBe(true);
    });
  });

  describe("a request made while a job runs", () => {
    test("waits for a pass, so that the next batch sees it", async () => {
      if (!workerReady()) return;

      const subject = await account(T1, 100);
      let locked!: () => void;
      let finish!: () => void;
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      const mayFinish = new Promise<void>((resolve) => (finish = resolve));
      const pass = withTenantOrThrow(getWorkerRoleSql(), T1, async (tx) => {
        await proposeRetentionAnonymizations(tx, T1, 1);
        locked();
        await mayFinish;
      });

      await isLocked;

      const answer = await withTenantOrThrow(
        getRuntimeSql(),
        T1,
        async (tx) => {
          await tx`SET LOCAL statement_timeout = '300ms'`;
          return recordRestriction(
            tx,
            T1,
            { tenantUserId: staff.get(T1)! },
            {
              profileId: subject.profileId,
              receivedAt: new Date(),
              note: "Asked by letter."
            }
          );
        }
      );

      finish();
      await pass;

      expect(answer).toEqual({ ok: false, refused: "busy" });
    });
  });

  describe("when the question cannot be answered", () => {
    test("nothing is erased and the run reports the failure", async () => {
      if (!workerReady()) return;

      const due = await profile(T1, 100);
      const admin = getAdminSql();

      await admin.unsafe(
        "REVOKE SELECT (tenant_id, profile_id, status) ON awcms_processing_restrictions FROM awcms_profile_anonymizer"
      );

      try {
        const result = await sweep();

        expect(result.failedTenants.length).toBeGreaterThan(0);
        expect(result.profilesAnonymized).toBe(0);
        expect(await isErased(due)).toBe(false);
      } finally {
        await admin.unsafe(
          "GRANT SELECT (tenant_id, profile_id, status) ON awcms_processing_restrictions TO awcms_profile_anonymizer"
        );
      }
    });

    test("nobody is proposed and the run reports the failure", async () => {
      if (!workerReady()) return;

      await account(T1, 100);
      const admin = getAdminSql();

      await admin.unsafe(
        "REVOKE SELECT (tenant_id, profile_id, status) ON awcms_processing_restrictions FROM awcms_retention_proposer"
      );

      try {
        const result = await propose();

        expect(result.failedTenants.length).toBeGreaterThan(0);
        expect(await proposedFor()).toEqual([]);
      } finally {
        await admin.unsafe(
          "GRANT SELECT (tenant_id, profile_id, status) ON awcms_processing_restrictions TO awcms_retention_proposer"
        );
      }
    });
  });
});
