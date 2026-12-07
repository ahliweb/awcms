/**
 * The autonomous 90-day anonymisation of profiles and identifiers that no account
 * owns — Issue #1843, epic #1397 (`sql/940`), against a real PostgreSQL under
 * the WORLD-1 ephemeral-database harness, driving the REAL roles: the job
 * through `awcms_worker`, and the owner role of the functions
 * (`awcms_profile_anonymizer`, NOLOGIN) through `SET LOCAL ROLE`, which is what
 * its policies (`TO awcms_profile_anonymizer`) key on.
 *
 * MUTATION PROOFS (run, not assumed; each listed with the tests that go RED):
 *
 * - `sql/940` eligible: `<= now() - interval '90 days'` made `'60 days'` (profile
 *   branch) -> "a profile deleted 89 days ago is not due, 91 is" goes RED; the
 *   same on the identifier branch -> "an identifier deleted on its own" goes RED.
 * - Drop the `NOT EXISTS (... awcms_identities ...)` block of the profile branch
 *   -> "a profile an account refers to is never anonymised" goes RED.
 * - Drop the legal-hold `IF EXISTS` block -> the hold tests go RED.
 * - Drop the tenant guard -> "a tenant other than the transaction's is refused"
 *   goes RED.
 * - Widen the RESTRICTIVE UPDATE floor (`true OR ...`) or remove its
 *   `display_name = '[erased]'` -> the owner-role abuse tests go RED.
 * - GRANT UPDATE (deleted_at) to the owner role -> "the owner role cannot move
 *   the clock" goes RED. GRANT UPDATE on awcms_profiles to awcms_worker -> "the
 *   worker holds no UPDATE" goes RED.
 * - Order the eligible list by `i.id` only (no age order) with a LIMIT below the
 *   backlog while a filter is dropped -> "a backlog above the batch limit drains"
 *   goes RED.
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
import {
  anonymizeRetainedProfiles,
  countDueRetainedProfiles
} from "../../src/modules/data-lifecycle/application/retained-profile-anonymization";

const T1 = "f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1";
const T2 = "f2f2f2f2-f2f2-4f2f-8f2f-f2f2f2f2f2f2";
const ENVELOPE = "v2:k1abcdef:aXZpdml2aXZpdml2:dGFndGFndGFndGFndGFnZw:Y2lwaGVy";

let counter = 0;

async function seedTenants(): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${T1}, 'rp-one', 'Retained One', 'active'),
           (${T2}, 'rp-two', 'Retained Two', 'active')
  `;
}

/** A profile deleted `deletedHours` ago on the database clock (omit for a live one). */
async function profile(
  tenant: string,
  label: string,
  options: {
    deletedHours?: number;
    deletedBy?: string;
    createdBy?: string;
  } = {}
): Promise<string> {
  counter += 1;

  const rows = (await getAdminSql()`
    INSERT INTO awcms_profiles
      (tenant_id, profile_type, display_name, legal_name, created_by, deleted_by,
       deleted_at)
    VALUES (${tenant}, 'person', ${`Display ${label} ${counter}`},
            ${`Legal ${label} ${counter}`}, ${options.createdBy ?? null},
            ${options.deletedBy ?? null},
            ${
              options.deletedHours === undefined
                ? null
                : getAdminSql()`now() - make_interval(hours => ${options.deletedHours}::int)`
            })
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function identifier(
  tenant: string,
  profileId: string,
  label: string,
  options: { deletedHours?: number; protectedType?: boolean } = {}
): Promise<string> {
  counter += 1;

  const protectedType = options.protectedType === true;
  const rows = (await getAdminSql()`
    INSERT INTO awcms_profile_identifiers
      (tenant_id, profile_id, identifier_type, normalized_value, value_hash,
       masked_value, value_encrypted, value_hash_keyed, deleted_at)
    VALUES (${tenant}, ${profileId}, ${protectedType ? "national_id" : "email"},
            ${`${label}-${counter}@example.test`}, ${`hash-${label}-${counter}`},
            ${`${label[0]}***@e***`},
            ${protectedType ? ENVELOPE : null},
            ${protectedType ? `k1:${(counter.toString(16) + "b".repeat(64)).slice(0, 64)}` : null},
            ${
              options.deletedHours === undefined
                ? null
                : getAdminSql()`now() - make_interval(hours => ${options.deletedHours}::int)`
            })
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function account(tenant: string, profileId: string): Promise<void> {
  counter += 1;
  await getAdminSql()`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenant}, ${profileId}, ${`acct-${counter}@example.test`}, 'argon-hash')
  `;
}

async function profileRow(id: string): Promise<{
  display_name: string;
  legal_name: string | null;
  deleted_by: string | null;
  created_by: string | null;
}> {
  const rows = (await getAdminSql()`
    SELECT display_name, legal_name, deleted_by, created_by
    FROM awcms_profiles WHERE id = ${id}
  `) as {
    display_name: string;
    legal_name: string | null;
    deleted_by: string | null;
    created_by: string | null;
  }[];

  return rows[0]!;
}

async function identifierRow(id: string): Promise<{
  normalized_value: string;
  value_hash: string;
  masked_value: string;
  value_encrypted: string | null;
  value_hash_keyed: string | null;
  deleted_at: Date | null;
}> {
  const rows = (await getAdminSql()`
    SELECT normalized_value, value_hash, masked_value, value_encrypted,
           value_hash_keyed, deleted_at
    FROM awcms_profile_identifiers WHERE id = ${id}
  `) as {
    normalized_value: string;
    value_hash: string;
    masked_value: string;
    value_encrypted: string | null;
    value_hash_keyed: string | null;
    deleted_at: Date | null;
  }[];

  return rows[0]!;
}

const ERASED = /^\[erased\]:[0-9a-f-]{36}$/;

function expectErasedIdentifier(
  row: Awaited<ReturnType<typeof identifierRow>>
): void {
  expect(row.normalized_value).toBe("[erased]");
  expect(row.value_hash).toMatch(ERASED);
  expect(row.masked_value).toBe("[erased]");
  expect(row.value_encrypted).toBe("[erased]");
  expect(row.value_hash_keyed).toMatch(ERASED);
}

async function runAsWorker(
  tenant: string,
  limit = 100
): Promise<{ profiles: number; identifiers: number }> {
  return withTenantOrThrow(
    getWorkerRoleSql(),
    tenant,
    (tx) => anonymizeRetainedProfiles(tx, tenant, limit),
    { workClass: "maintenance" }
  );
}

async function legalHold(
  tenant: string,
  descriptorKey: string | null
): Promise<void> {
  const user = await tenantUser(tenant);

  await getAdminSql()`
    INSERT INTO awcms_data_lifecycle_legal_holds
      (tenant_id, descriptor_key, scope_description, reason, authority_reference, requested_by)
    VALUES (${tenant}, ${descriptorKey}, 'scope', 'reason long enough', 'ref-1', ${user})
  `;
}

async function tenantUser(tenant: string): Promise<string> {
  const p = await profile(tenant, "staff");
  counter += 1;
  const identity = (await getAdminSql()`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenant}, ${p}, ${`staff-${counter}@example.test`}, 'x') RETURNING id
  `) as { id: string }[];
  const user = (await getAdminSql()`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenant}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];

  return user[0]!.id;
}

/** Runs `work` as the NOLOGIN owner role of the functions, inside a rolled-back tenant transaction. */
async function asOwnerRole(
  tenant: string,
  work: (tx: Bun.TransactionSQL) => Promise<void>
): Promise<void> {
  const sentinel = new Error("rollback");

  try {
    await getAdminSql().begin(async (tx) => {
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;
      await tx.unsafe("SET LOCAL ROLE awcms_profile_anonymizer");
      await work(tx);
      throw sentinel;
    });
  } catch (error) {
    if (error !== sentinel) throw error;
  }
}

const HOURS = 24;
const suite = integrationEnabled ? describe : describe.skip;

suite("autonomous anonymisation of profiles without an account (#1843)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seedTenants();
  });

  describe("the 90-day boundary on the database clock", () => {
    test("a profile deleted 89 days ago is not due, one deleted 91 days ago is", async () => {
      if (!workerRoleActivated) return;

      const young = await profile(T1, "young", { deletedHours: 89 * HOURS });
      const old = await profile(T1, "old", { deletedHours: 91 * HOURS });

      const done = await runAsWorker(T1);

      expect(done.profiles).toBe(1);
      expect((await profileRow(old)).display_name).toBe("[erased]");
      expect((await profileRow(old)).legal_name).toBe("[erased]");
      expect((await profileRow(young)).display_name).toStartWith(
        "Display young"
      );
      expect((await profileRow(young)).legal_name).toStartWith("Legal young");
    });

    test("a live profile and a restored profile are never anonymised", async () => {
      if (!workerRoleActivated) return;

      const live = await profile(T1, "live");
      const restored = await profile(T1, "restored", {
        deletedHours: 200 * HOURS
      });

      await getAdminSql()`
        UPDATE awcms_profiles
        SET deleted_at = NULL, restored_at = now() WHERE id = ${restored}
      `;

      expect(await runAsWorker(T1)).toEqual({ profiles: 0, identifiers: 0 });
      expect((await profileRow(live)).display_name).toStartWith("Display live");
      expect((await profileRow(restored)).display_name).toStartWith(
        "Display restored"
      );
    });

    test("an identifier deleted on its own: 89 days is kept, 91 days loses all five value columns", async () => {
      if (!workerRoleActivated) return;

      const owner = await profile(T1, "owner");
      const young = await identifier(T1, owner, "young", {
        deletedHours: 89 * HOURS,
        protectedType: true
      });
      const old = await identifier(T1, owner, "old", {
        deletedHours: 91 * HOURS,
        protectedType: true
      });
      const oldPlain = await identifier(T1, owner, "plain", {
        deletedHours: 91 * HOURS
      });
      const live = await identifier(T1, owner, "live");

      const done = await runAsWorker(T1);

      expect(done).toEqual({ profiles: 0, identifiers: 2 });
      expectErasedIdentifier(await identifierRow(old));
      expectErasedIdentifier(await identifierRow(oldPlain));

      const kept = await identifierRow(young);
      expect(kept.normalized_value).toStartWith("young-");
      expect(kept.value_encrypted).toBe(ENVELOPE);
      expect((await identifierRow(live)).normalized_value).toStartWith("live-");

      // The soft delete clock itself is untouched, and the profile stays.
      expect((await identifierRow(old)).deleted_at).not.toBeNull();
      expect((await profileRow(owner)).display_name).toStartWith(
        "Display owner"
      );
    });

    test("the identifiers of a profile that is due follow it, even though they were never deleted themselves", async () => {
      if (!workerRoleActivated) return;

      const party = await profile(T1, "party", { deletedHours: 100 * HOURS });
      const mail = await identifier(T1, party, "mail");
      const tax = await identifier(T1, party, "tax", { protectedType: true });
      const youngParty = await profile(T1, "youngparty", {
        deletedHours: 10 * HOURS
      });
      const youngMail = await identifier(T1, youngParty, "ymail");

      expect(await runAsWorker(T1)).toEqual({ profiles: 1, identifiers: 2 });
      expectErasedIdentifier(await identifierRow(mail));
      expectErasedIdentifier(await identifierRow(tax));
      expect((await identifierRow(youngMail)).normalized_value).toStartWith(
        "ymail-"
      );
    });
  });

  describe("what is never written", () => {
    test("a profile an account refers to is never anonymised, however long it has been deleted", async () => {
      if (!workerRoleActivated) return;

      const mine = await profile(T1, "account", { deletedHours: 500 * HOURS });
      const loose = await identifier(T1, mine, "acctmail", {});

      await account(T1, mine);

      expect(await runAsWorker(T1)).toEqual({ profiles: 0, identifiers: 0 });
      expect((await profileRow(mine)).display_name).toStartWith(
        "Display account"
      );
      expect((await identifierRow(loose)).normalized_value).toStartWith(
        "acctmail-"
      );
    });

    test("an identifier soft-deleted on its own IS anonymised even on an account's profile", async () => {
      if (!workerRoleActivated) return;

      const mine = await profile(T1, "acct2");
      const gone = await identifier(T1, mine, "oldmail", {
        deletedHours: 95 * HOURS
      });
      const kept = await identifier(T1, mine, "currentmail");

      await account(T1, mine);

      expect(await runAsWorker(T1)).toEqual({ profiles: 0, identifiers: 1 });
      expectErasedIdentifier(await identifierRow(gone));
      expect((await identifierRow(kept)).normalized_value).toStartWith(
        "currentmail-"
      );
    });

    test("rows are matched through the row's own id, never through an actor stamp", async () => {
      if (!workerRoleActivated) return;

      const staff = await tenantUser(T1);
      // A due profile deleted by staff, and live and young profiles that staff
      // created, updated or deleted: only the due one is the subject.
      const due = await profile(T1, "stamped", {
        deletedHours: 100 * HOURS,
        deletedBy: staff,
        createdBy: staff
      });
      // Due by the clock, but an account owns it: never written, and a match
      // through the shared `deleted_by` stamp would reach it (the floor does not
      // hide it: it IS past 90 days).
      const owned = await profile(T1, "staffowned", {
        deletedHours: 100 * HOURS,
        deletedBy: staff,
        createdBy: staff
      });
      await account(T1, owned);
      const live = await profile(T1, "stafflive", { createdBy: staff });
      const young = await profile(T1, "staffyoung", {
        deletedHours: 5 * HOURS,
        deletedBy: staff,
        createdBy: staff
      });

      expect(await runAsWorker(T1)).toEqual({ profiles: 1, identifiers: 0 });
      expect((await profileRow(due)).display_name).toBe("[erased]");
      expect((await profileRow(due)).deleted_by).toBe(staff);
      expect((await profileRow(owned)).display_name).toStartWith(
        "Display staffowned"
      );
      expect((await profileRow(live)).display_name).toStartWith(
        "Display stafflive"
      );
      expect((await profileRow(young)).display_name).toStartWith(
        "Display staffyoung"
      );
    });

    test("another tenant's rows are never touched, and a tenant other than the transaction's is refused", async () => {
      if (!workerRoleActivated) return;

      const mine = await profile(T1, "mine", { deletedHours: 100 * HOURS });
      const theirs = await profile(T2, "theirs", { deletedHours: 100 * HOURS });
      const theirMail = await identifier(T2, theirs, "tmail");

      expect(await runAsWorker(T1)).toEqual({ profiles: 1, identifiers: 0 });
      expect((await profileRow(mine)).display_name).toBe("[erased]");
      expect((await profileRow(theirs)).display_name).toStartWith(
        "Display theirs"
      );
      expect((await identifierRow(theirMail)).normalized_value).toStartWith(
        "tmail-"
      );

      await assertRejected(
        withTenantOrThrow(
          getWorkerRoleSql(),
          T1,
          (tx) => anonymizeRetainedProfiles(tx, T2, 10),
          { workClass: "maintenance" }
        ),
        "anonymising for a tenant other than the transaction's"
      );
      await assertRejected(
        withTenantOrThrow(
          getWorkerRoleSql(),
          T1,
          (tx) => countDueRetainedProfiles(tx, T2, 10),
          { workClass: "maintenance" }
        ),
        "counting for a tenant other than the transaction's"
      );
    });
  });

  describe("legal holds", () => {
    test("a tenant-wide hold stops it, and releasing it lets the next pass run", async () => {
      if (!workerRoleActivated) return;

      const due = await profile(T1, "held", { deletedHours: 100 * HOURS });

      await legalHold(T1, null);

      expect(await runAsWorker(T1)).toEqual({ profiles: 0, identifiers: 0 });
      expect((await profileRow(due)).display_name).toStartWith("Display held");

      await getAdminSql()`
        UPDATE awcms_data_lifecycle_legal_holds
        SET status = 'released', released_at = now(), released_by = requested_by,
            release_reason = 'done' WHERE tenant_id = ${T1}
      `;

      expect((await runAsWorker(T1)).profiles).toBe(1);
    });

    test("a hold on a profile_identity descriptor stops both kinds; a hold on another module's descriptor does not", async () => {
      if (!workerRoleActivated) return;

      const due = await profile(T1, "descheld", { deletedHours: 100 * HOURS });

      await legalHold(T1, "comments.comments");
      expect((await runAsWorker(T1)).profiles).toBe(1);

      const mail = await identifier(T1, due, "deschmail", {
        deletedHours: 100 * HOURS
      });

      const second = await profile(T1, "descheld2", {
        deletedHours: 100 * HOURS
      });

      await legalHold(T1, "profile_identity.profile_identifiers");
      expect(await runAsWorker(T1)).toEqual({ profiles: 0, identifiers: 0 });
      expect((await profileRow(second)).display_name).toStartWith(
        "Display descheld2"
      );
      expect((await identifierRow(mail)).normalized_value).toStartWith(
        "deschmail-"
      );
    });

    test("a hold in another tenant does not pause this one", async () => {
      if (!workerRoleActivated) return;

      const due = await profile(T1, "free", { deletedHours: 100 * HOURS });

      await legalHold(T2, null);

      expect((await runAsWorker(T1)).profiles).toBe(1);
      expect((await profileRow(due)).display_name).toBe("[erased]");
    });
  });

  describe("batches", () => {
    test("a backlog above the batch limit drains over passes, oldest first, and an erased row is never due again", async () => {
      if (!workerRoleActivated) return;

      const ids: string[] = [];

      for (let i = 0; i < 5; i += 1) {
        ids.push(
          await profile(T1, `bulk${i}`, { deletedHours: (100 + i) * HOURS })
        );
      }

      const first = await runAsWorker(T1, 2);

      expect(first.profiles).toBe(2);
      // Oldest first: ids[4] is the oldest, ids[3] the next.
      expect((await profileRow(ids[4]!)).display_name).toBe("[erased]");
      expect((await profileRow(ids[3]!)).display_name).toBe("[erased]");
      expect((await profileRow(ids[2]!)).display_name).toStartWith(
        "Display bulk2"
      );

      expect((await runAsWorker(T1, 2)).profiles).toBe(2);
      expect((await runAsWorker(T1, 2)).profiles).toBe(1);
      expect(await runAsWorker(T1, 2)).toEqual({ profiles: 0, identifiers: 0 });

      for (const id of ids) {
        expect((await profileRow(id)).display_name).toBe("[erased]");
      }
    });

    test("erased identifiers do not occupy the batch: a backlog above the limit still reaches every live-due row", async () => {
      if (!workerRoleActivated) return;

      const owner = await profile(T1, "idowner");
      const ids: string[] = [];

      for (let i = 0; i < 5; i += 1) {
        ids.push(
          await identifier(T1, owner, `bulkid${i}`, {
            deletedHours: (100 + i) * HOURS
          })
        );
      }

      for (let pass = 0; pass < 3; pass += 1) {
        await runAsWorker(T1, 2);
      }

      for (const id of ids) {
        expectErasedIdentifier(await identifierRow(id));
      }
    });

    test("the dry run counts what a pass would reach and writes nothing", async () => {
      if (!workerRoleActivated) return;

      const due = await profile(T1, "dry", { deletedHours: 100 * HOURS });
      await identifier(T1, due, "drymail");

      const counted = await withTenantOrThrow(
        getWorkerRoleSql(),
        T1,
        (tx) => countDueRetainedProfiles(tx, T1, 100),
        { workClass: "maintenance" }
      );

      expect(counted).toEqual({ profiles: 1, identifiers: 1 });
      expect((await profileRow(due)).display_name).toStartWith("Display dry");
    });
  });

  describe("privilege: the floor is in the database", () => {
    test("awcms_worker holds no UPDATE on either table; awcms_app may not call either function", async () => {
      if (!workerRoleActivated) return;

      const p = await profile(T1, "wrk", { deletedHours: 100 * HOURS });

      await assertRejected(
        withTenantOrThrow(
          getWorkerRoleSql(),
          T1,
          (tx) =>
            tx`UPDATE awcms_profiles SET display_name = '[erased]' WHERE id = ${p}`,
          { workClass: "maintenance" }
        ),
        "the worker updating a profile directly"
      );
      await assertRejected(
        withTenantOrThrow(
          getWorkerRoleSql(),
          T1,
          (tx) =>
            tx`UPDATE awcms_profile_identifiers SET masked_value = '[erased]' WHERE profile_id = ${p}`,
          { workClass: "maintenance" }
        ),
        "the worker updating an identifier directly"
      );
      await assertRejected(
        withTenantOrThrow(
          getRuntimeSql(),
          T1,
          (tx) => anonymizeRetainedProfiles(tx, T1, 10),
          { workClass: "maintenance" }
        ),
        "the app role calling the anonymiser"
      );
      await assertRejected(
        withTenantOrThrow(
          getRuntimeSql(),
          T1,
          (tx) => countDueRetainedProfiles(tx, T1, 10),
          { workClass: "maintenance" }
        ),
        "the app role calling the due list"
      );
    });

    test("the owner role sees only rows past the floor, cannot move the clock, and cannot write another value", async () => {
      const due = await profile(T1, "floor", { deletedHours: 100 * HOURS });
      const young = await profile(T1, "floor-young", {
        deletedHours: 50 * HOURS
      });
      const live = await profile(T1, "floor-live");
      const dueMail = await identifier(T1, due, "fdue");
      const ownMail = await identifier(T1, live, "fown", {
        deletedHours: 100 * HOURS
      });
      const liveMail = await identifier(T1, live, "flive");

      await asOwnerRole(T1, async (tx) => {
        const seen = (await tx`
          SELECT id FROM awcms_profiles
        `) as { id: string }[];

        expect(seen.map((row) => row.id)).toEqual([due]);

        const seenIds = (await tx`
          SELECT id FROM awcms_profile_identifiers
        `) as { id: string }[];

        expect(seenIds.map((row) => row.id).sort()).toEqual(
          [dueMail, ownMail].sort()
        );
        expect(seenIds.map((row) => row.id)).not.toContain(liveMail);

        // The clock: no UPDATE grant.
        await assertRejected(
          tx.savepoint(
            (sp) =>
              sp`UPDATE awcms_profiles SET deleted_at = now() - interval '1000 days' WHERE id = ${due}`
          ),
          "the owner role moving deleted_at"
        );
        await assertRejected(
          tx.savepoint(
            (sp) =>
              sp`UPDATE awcms_profile_identifiers SET deleted_at = NULL WHERE id = ${dueMail}`
          ),
          "the owner role clearing an identifier's deleted_at"
        );
        // A column it was never given.
        await assertRejected(
          tx.savepoint(
            (sp) =>
              sp`UPDATE awcms_profiles SET status = 'inactive' WHERE id = ${due}`
          ),
          "the owner role writing status"
        );
        await assertRejected(
          tx.savepoint(
            (sp) => sp`DELETE FROM awcms_profiles WHERE id = ${due}`
          ),
          "the owner role deleting a profile"
        );
        // A row below the floor: the SELECT floor hides it, so nothing is updated.
        const touched = (await tx`
          UPDATE awcms_profiles
          SET display_name = '[erased]', legal_name = '[erased]', updated_at = now()
          WHERE id IN (${young}, ${live}) RETURNING id
        `) as { id: string }[];

        expect(touched).toHaveLength(0);

        // Values: the right column, the wrong value.
        await assertRejected(
          tx.savepoint(
            (sp) =>
              sp`UPDATE awcms_profiles SET display_name = 'Someone Else', legal_name = '[erased]', updated_at = now() WHERE id = ${due}`
          ),
          "the owner role writing a name other than the sentinel"
        );
        await assertRejected(
          tx.savepoint(
            (sp) =>
              sp`UPDATE awcms_profiles SET display_name = '[erased]', legal_name = '[erased]', updated_at = now() - interval '1 day' WHERE id = ${due}`
          ),
          "the owner role writing an updated_at other than now()"
        );
        await assertRejected(
          tx.savepoint(
            (sp) =>
              sp`UPDATE awcms_profile_identifiers SET normalized_value = 'x@y.z', value_hash = '[erased]:00000000-0000-0000-0000-000000000000', masked_value = '[erased]', value_encrypted = '[erased]', value_hash_keyed = '[erased]:00000000-0000-0000-0000-000000000000', updated_at = now() WHERE id = ${dueMail}`
          ),
          "the owner role writing an identifier value other than the sentinel"
        );
        await assertRejected(
          tx.savepoint(
            (sp) =>
              sp`UPDATE awcms_profile_identifiers SET normalized_value = '[erased]', value_hash = 'plain-hash', masked_value = '[erased]', value_encrypted = '[erased]', value_hash_keyed = '[erased]:00000000-0000-0000-0000-000000000000', updated_at = now() WHERE id = ${dueMail}`
          ),
          "the owner role writing a real-looking hash"
        );
        await assertRejected(
          tx.savepoint(
            (sp) =>
              sp`UPDATE awcms_profile_identifiers SET normalized_value = '[erased]', value_hash = '[erased]:00000000-0000-0000-0000-000000000000', masked_value = '[erased]', value_encrypted = NULL, value_hash_keyed = NULL, updated_at = now() WHERE id = ${dueMail}`
          ),
          "the owner role clearing the ciphertext pair instead of erasing it"
        );

        // An identifier of a live profile that is not itself deleted is below the floor.
        const hidden = (await tx`
          UPDATE awcms_profile_identifiers
          SET normalized_value = '[erased]', value_hash = '[erased]:00000000-0000-0000-0000-000000000000',
              masked_value = '[erased]', value_encrypted = '[erased]',
              value_hash_keyed = '[erased]:00000000-0000-0000-0000-000000000000', updated_at = now()
          WHERE id = ${liveMail} RETURNING id
        `) as { id: string }[];

        expect(hidden).toHaveLength(0);
      });

      // Nothing leaked through: the checks above all rolled back, and none of
      // the rejected or filtered statements changed a live row.
      expect((await profileRow(young)).display_name).toStartWith(
        "Display floor-young"
      );
      expect((await identifierRow(liveMail)).normalized_value).toStartWith(
        "flive-"
      );
    });

    test("the owner role holds no table-level privilege and exactly the reviewed columns (a column added later is a finding)", async () => {
      const rows = (await getAdminSql()`
        SELECT table_name, column_name, privilege_type
        FROM information_schema.column_privileges
        WHERE grantee = 'awcms_profile_anonymizer' AND table_schema = current_schema()
        ORDER BY 1, 3, 2
      `) as {
        table_name: string;
        column_name: string;
        privilege_type: string;
      }[];
      const tableLevel = (await getAdminSql()`
        SELECT 1 FROM information_schema.role_table_grants
        WHERE grantee = 'awcms_profile_anonymizer' AND table_schema = current_schema()
      `) as unknown[];

      expect(tableLevel).toHaveLength(0);

      const updates = rows
        .filter((row) => row.privilege_type === "UPDATE")
        .map((row) => `${row.table_name}.${row.column_name}`)
        .sort();

      expect(updates).toEqual(
        [
          "awcms_profile_identifiers.masked_value",
          "awcms_profile_identifiers.normalized_value",
          "awcms_profile_identifiers.updated_at",
          "awcms_profile_identifiers.value_encrypted",
          "awcms_profile_identifiers.value_hash",
          "awcms_profile_identifiers.value_hash_keyed",
          "awcms_profiles.display_name",
          "awcms_profiles.legal_name",
          "awcms_profiles.updated_at"
        ].sort()
      );
      expect(updates.join(",")).not.toContain("deleted_at");
    });
  });
});
