/**
 * The 90-day anonymisation sweep of the "Identitas & akun" class — Issue #1834,
 * epic #1397 (`sql/880` the deactivation clock, `sql/881` the proposer), against
 * a real PostgreSQL under the WORLD-1 ephemeral-database harness, driving the
 * REAL roles: the clock through `awcms_app`, the proposer through `awcms_worker`.
 *
 * ## Why every property here needs a database
 *
 * The sweep is two SQL functions and a trigger. A source test cannot see a
 * trigger overriding a statement, a SECURITY DEFINER function running as its
 * owner, a GRANT that is absent, or the database clock deciding 89 days from
 * 91. Each test below asserts one of those.
 *
 * MUTATION PROOFS (run, not assumed; each listed with the test that goes RED):
 *
 * - `sql/881` `<= now() - interval '90 days'` made `'60 days'` → "89 days is not
 *   due, 91 days is" and the matrix test go RED.
 * - Drop `tu.status = 'inactive'` → NOTHING goes red, and that is the correct
 *   result: it is an EQUIVALENT mutant. An active account has `deactivated_at IS
 *   NULL` (trigger + CHECK of sql/880), so the clock comparison alone excludes it.
 *   The status predicate is kept as a second, independent guard; do not read the
 *   list of proofs as saying it is the only thing between an active account and
 *   an erasure.
 * - Drop the last-administrator `NOT (...)` block → "the last administrator is
 *   never due" and "a group-granted last administrator" go RED.
 * - Drop the legal-hold block → the three hold tests go RED.
 * - Drop the `status = 'completed'` block → "a person erased once is not
 *   proposed again" goes RED.
 * - Drop the `pending_approval` / episode clause of `unhandled_only` → the
 *   idempotency and "a rejected proposal is not re-opened" tests go RED.
 * - Drop the tenant guard (`v_context::uuid IS DISTINCT FROM p_tenant_id`) →
 *   "a tenant that is not the transaction's own is refused" goes RED.
 * - Make the trigger trust the statement (`NEW.deactivated_at := NEW.deactivated_at`
 *   in the inactive-to-inactive branch) → "a statement cannot back-date the
 *   clock" goes RED.
 * - Drop the `ELSE NEW.deactivated_at := NULL` branch → "reactivation clears
 *   the clock" goes RED.
 * - GRANT UPDATE (status) on awcms_tenant_users to awcms_worker → "the worker
 *   cannot write the membership" goes RED; EXECUTE of the proposer also granted
 *   to awcms_app → "only the worker may PROPOSE" goes RED.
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

import { readFileSync } from "node:fs";

import {
  accountToldHoursAgo,
  accountToldNow
} from "./account-erasure-notice-fixture";
import {
  assertRejected,
  getAdminSql,
  getOwnerSql,
  getRuntimeSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { activeRoleGrants } from "../../src/modules/identity-access/application/grant-source";
import {
  isStillDueForRetentionAnonymization,
  listPendingRetentionProposals,
  proposeRetentionAnonymizations
} from "../../src/modules/data-lifecycle/application/retention-anonymization";

const T1 = "e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1";
const T2 = "e2e2e2e2-e2e2-4e2e-8e2e-e2e2e2e2e2e2";

type Person = { tenantUserId: string; identityId: string; profileId: string };

async function seedTenants(): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${T1}, 'ret-one', 'Retention One', 'active'),
           (${T2}, 'ret-two', 'Retention Two', 'active')
  `;
}

let counter = 0;

async function person(
  tenant: string,
  label: string,
  options: {
    /** Hours since the account was deactivated; omit for an active account. */
    inactiveHours?: number;
  } = {}
): Promise<Person> {
  const admin = getAdminSql();

  counter += 1;

  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name, legal_name)
    VALUES (${tenant}, 'person', ${`Display ${label} ${counter}`}, ${`Legal ${label} ${counter}`})
    RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenant}, ${profile[0]!.id}, ${`${label}-${counter}@example.test`}, 'argon-hash')
    RETURNING id
  `) as { id: string }[];
  const user = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenant}, ${identity[0]!.id})
    RETURNING id
  `) as { id: string }[];

  if (options.inactiveHours !== undefined) {
    await backdate(user[0]!.id, options.inactiveHours);
  }

  return {
    tenantUserId: user[0]!.id,
    identityId: identity[0]!.id,
    profileId: profile[0]!.id
  };
}

/**
 * Makes an account inactive for `hours`. The trigger would (correctly) refuse to
 * stamp anything but "now", so the fixture switches user triggers off for this one
 * statement the way only a superuser can (`session_replication_role = replica`),
 * which leaves the CHECK constraint in force.
 */
async function backdate(tenantUserId: string, hours: number): Promise<void> {
  await getAdminSql().begin(async (tx) => {
    await tx.unsafe("SET LOCAL session_replication_role = replica");
    await tx`
      UPDATE awcms_tenant_users
      SET status = 'inactive',
          deactivated_at = now() - make_interval(hours => ${hours}::int)
      WHERE id = ${tenantUserId}
    `;
  });
}

async function ownerRole(tenant: string): Promise<string> {
  const rows = (await getAdminSql()`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name, is_system)
    VALUES (${tenant}, 'owner', 'Owner', true)
    ON CONFLICT DO NOTHING
    RETURNING id
  `) as { id: string }[];

  if (rows[0]) return rows[0].id;

  const existing = (await getAdminSql()`
    SELECT id FROM awcms_roles WHERE tenant_id = ${tenant} AND role_code = 'owner'
  `) as { id: string }[];

  return existing[0]!.id;
}

async function grantOwner(
  tenant: string,
  tenantUserId: string,
  options: { effectiveTo?: string } = {}
): Promise<void> {
  const role = await ownerRole(tenant);

  await getAdminSql()`
    INSERT INTO awcms_access_policies
      (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id, effective_to)
    VALUES (${tenant}, 'tenant_user', ${tenantUserId}, ${role}, 'tenant', ${tenant},
            ${options.effectiveTo ?? null}::timestamptz)
  `;
}

async function grantOwnerThroughGroup(
  tenant: string,
  tenantUserId: string,
  groupCode: string
): Promise<void> {
  const role = await ownerRole(tenant);
  const admin = getAdminSql();
  const group = (await admin`
    INSERT INTO awcms_user_groups (tenant_id, group_code, group_name)
    VALUES (${tenant}, ${groupCode}, ${groupCode})
    RETURNING id
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_user_group_members (tenant_id, user_group_id, tenant_user_id)
    VALUES (${tenant}, ${group[0]!.id}, ${tenantUserId})
  `;
  await admin`
    INSERT INTO awcms_access_policies
      (tenant_id, subject_type, user_group_id, role_id, scope_type, scope_id)
    VALUES (${tenant}, 'user_group', ${group[0]!.id}, ${role}, 'tenant', ${tenant})
  `;
}

async function legalHold(
  tenant: string,
  descriptorKey: string | null,
  requestedBy: string
): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_data_lifecycle_legal_holds
      (tenant_id, descriptor_key, scope_description, reason, authority_reference, requested_by)
    VALUES (${tenant}, ${descriptorKey}, 'scope', 'reason long enough', 'ref-1', ${requestedBy})
  `;
}

/** The due list as the worker sees it (`unhandled_only = true`), in ONE tenant transaction. */
async function dueAsWorker(tenant: string, limit = 100): Promise<string[]> {
  const rows = await withTenantOrThrow(
    getWorkerRoleSql(),
    tenant,
    (tx) => listPendingRetentionProposals(tx, tenant, limit),
    { workClass: "maintenance" }
  );

  return rows.map((row) => row.tenantUserId);
}

async function proposeAsWorker(tenant: string, limit = 100): Promise<number> {
  return withTenantOrThrow(
    getWorkerRoleSql(),
    tenant,
    (tx) => proposeRetentionAnonymizations(tx, tenant, limit),
    { workClass: "maintenance" }
  );
}

async function requestsFor(tenantUserId: string): Promise<
  {
    status: string;
    origin: string;
    scope: string;
    requested_by: string | null;
    request_type: string;
  }[]
> {
  return (await getAdminSql()`
    SELECT status, origin, scope, requested_by, request_type
    FROM awcms_subject_requests
    WHERE subject_tenant_user_id = ${tenantUserId}
    ORDER BY created_at
  `) as {
    status: string;
    origin: string;
    scope: string;
    requested_by: string | null;
    request_type: string;
  }[];
}

const suite = integrationEnabled ? describe : describe.skip;

suite("90-day anonymisation sweep: clock and proposer (#1834)", () => {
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

  describe("the deactivation clock (sql/880)", () => {
    async function viaApp<T>(
      tenant: string,
      work: (tx: Bun.SQL) => Promise<T>
    ): Promise<T> {
      return withTenantOrThrow(getRuntimeSql(), tenant, work);
    }

    async function clockOf(tenantUserId: string): Promise<{
      status: string;
      deactivated_at: Date | null;
    }> {
      const rows = (await getAdminSql()`
        SELECT status, deactivated_at FROM awcms_tenant_users WHERE id = ${tenantUserId}
      `) as { status: string; deactivated_at: Date | null }[];

      return rows[0]!;
    }

    test("an account that becomes inactive is stamped, and a reactivation clears it", async () => {
      const user = await person(T1, "clock");

      expect((await clockOf(user.tenantUserId)).deactivated_at).toBeNull();

      await viaApp(
        T1,
        (tx) =>
          tx`UPDATE awcms_tenant_users SET status = 'inactive' WHERE id = ${user.tenantUserId}`
      );

      const inactive = await clockOf(user.tenantUserId);
      expect(inactive.status).toBe("inactive");
      expect(inactive.deactivated_at).not.toBeNull();

      await viaApp(
        T1,
        (tx) =>
          tx`UPDATE awcms_tenant_users SET status = 'active' WHERE id = ${user.tenantUserId}`
      );

      const reactivated = await clockOf(user.tenantUserId);
      expect(reactivated.status).toBe("active");
      expect(reactivated.deactivated_at).toBeNull();
    });

    test("a statement cannot back-date, reset or clear the clock of an inactive account", async () => {
      const user = await person(T1, "tamper", { inactiveHours: 24 * 5 });
      const stamped = (await clockOf(user.tenantUserId)).deactivated_at!;

      // Back-date to make the account eligible at once.
      await viaApp(
        T1,
        (tx) => tx`
          UPDATE awcms_tenant_users
          SET deactivated_at = now() - interval '400 days'
          WHERE id = ${user.tenantUserId}
        `
      );
      expect((await clockOf(user.tenantUserId)).deactivated_at).toEqual(
        stamped
      );

      // An unrelated edit does not reset it either (updated_at moves, the clock does not).
      await viaApp(
        T1,
        (tx) => tx`
          UPDATE awcms_tenant_users SET public_byline_name = 'x', updated_at = now()
          WHERE id = ${user.tenantUserId}
        `
      );
      expect((await clockOf(user.tenantUserId)).deactivated_at).toEqual(
        stamped
      );

      // Clearing it is refused or ignored, never honoured.
      await viaApp(
        T1,
        (tx) =>
          tx`UPDATE awcms_tenant_users SET deactivated_at = NULL WHERE id = ${user.tenantUserId}`
      );
      expect((await clockOf(user.tenantUserId)).deactivated_at).toEqual(
        stamped
      );
    });

    test("a reactivated-then-deactivated account starts a NEW clock, not the old one", async () => {
      const user = await person(T1, "again", { inactiveHours: 24 * 200 });

      await viaApp(
        T1,
        (tx) =>
          tx`UPDATE awcms_tenant_users SET status = 'active' WHERE id = ${user.tenantUserId}`
      );
      await viaApp(
        T1,
        (tx) =>
          tx`UPDATE awcms_tenant_users SET status = 'inactive' WHERE id = ${user.tenantUserId}`
      );

      const rows = (await getAdminSql()`
        SELECT (deactivated_at > now() - interval '1 hour') AS fresh
        FROM awcms_tenant_users WHERE id = ${user.tenantUserId}
      `) as { fresh: boolean }[];

      expect(rows[0]!.fresh).toBe(true);
    });

    test("an INSERT is derived from its status too: a stray stamp on an active row is dropped, an inactive row is stamped", async () => {
      const admin = getAdminSql();
      const profile = (await admin`
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        VALUES (${T1}, 'person', 'ins') RETURNING id
      `) as { id: string }[];
      const identityA = (await admin`
        INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
        VALUES (${T1}, ${profile[0]!.id}, 'ins-a@example.test', 'x') RETURNING id
      `) as { id: string }[];
      const identityB = (await admin`
        INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
        VALUES (${T1}, ${profile[0]!.id}, 'ins-b@example.test', 'x') RETURNING id
      `) as { id: string }[];

      const active = (await admin`
        INSERT INTO awcms_tenant_users (tenant_id, identity_id, status, deactivated_at)
        VALUES (${T1}, ${identityA[0]!.id}, 'active', now() - interval '300 days')
        RETURNING deactivated_at
      `) as { deactivated_at: Date | null }[];
      const inactive = (await admin`
        INSERT INTO awcms_tenant_users (tenant_id, identity_id, status, deactivated_at)
        VALUES (${T1}, ${identityB[0]!.id}, 'inactive', now() - interval '300 days')
        RETURNING (deactivated_at > now() - interval '1 hour') AS fresh
      `) as { fresh: boolean }[];

      expect(active[0]!.deactivated_at).toBeNull();
      expect(inactive[0]!.fresh).toBe(true);
    });

    test("with the trigger switched off, the CHECK still refuses an inactive row without a clock", async () => {
      const user = await person(T1, "check");

      const error = await assertRejected(
        getAdminSql().begin(async (tx) => {
          await tx.unsafe("SET LOCAL session_replication_role = replica");
          await tx`
            UPDATE awcms_tenant_users SET status = 'inactive', deactivated_at = NULL
            WHERE id = ${user.tenantUserId}
          `;
        }),
        "an inactive membership with no deactivation clock"
      );

      expect(error.message).toContain("deactivation_clock_check");
    });
  });

  describe("who is due (sql/881 awcms_retention_anonymization_eligible)", () => {
    test("89 days is not due, 91 days is, on the database clock; an active account never is", async () => {
      if (!workerRoleActivated) return;

      const active = await person(T1, "active");
      const d89 = await person(T1, "d89", { inactiveHours: 24 * 89 });
      const justUnder = await person(T1, "under", {
        inactiveHours: 24 * 90 - 1
      });
      const justOver = await person(T1, "over", { inactiveHours: 24 * 90 + 1 });
      const d91 = await person(T1, "d91", { inactiveHours: 24 * 91 });

      const due = await dueAsWorker(T1);

      expect(due).toContain(d91.tenantUserId);
      expect(due).toContain(justOver.tenantUserId);
      expect(due).not.toContain(d89.tenantUserId);
      expect(due).not.toContain(justUnder.tenantUserId);
      expect(due).not.toContain(active.tenantUserId);
      expect(due).toHaveLength(2);
    });

    test("it is ordered oldest first", async () => {
      if (!workerRoleActivated) return;

      const newer = await person(T1, "newer", { inactiveHours: 24 * 100 });
      const oldest = await person(T1, "oldest", { inactiveHours: 24 * 300 });
      const middle = await person(T1, "middle", { inactiveHours: 24 * 200 });

      expect(await dueAsWorker(T1)).toEqual([
        oldest.tenantUserId,
        middle.tenantUserId,
        newer.tenantUserId
      ]);
    });

    test("the last administrator is never due, a non-last one is (direct grant)", async () => {
      if (!workerRoleActivated) return;

      const lastOwner = await person(T1, "lastowner", {
        inactiveHours: 24 * 120
      });
      await grantOwner(T1, lastOwner.tenantUserId);

      expect(await dueAsWorker(T1)).not.toContain(lastOwner.tenantUserId);

      // Another ACTIVE owner appears: the first is no longer the last.
      const second = await person(T1, "secondowner");
      await grantOwner(T1, second.tenantUserId);

      expect(await dueAsWorker(T1)).toContain(lastOwner.tenantUserId);

      // The other owner is deactivated too: both are inactive, neither has an
      // active successor, and neither is due.
      await backdate(second.tenantUserId, 24 * 120);

      const due = await dueAsWorker(T1);
      expect(due).not.toContain(lastOwner.tenantUserId);
      expect(due).not.toContain(second.tenantUserId);
    });

    test("a last administrator who holds the role THROUGH A GROUP is never due either", async () => {
      if (!workerRoleActivated) return;

      const viaGroup = await person(T1, "viagroup", {
        inactiveHours: 24 * 120
      });
      await grantOwnerThroughGroup(T1, viaGroup.tenantUserId, "admins");

      expect(await dueAsWorker(T1)).not.toContain(viaGroup.tenantUserId);

      // An active member of the SAME group also holds the role: the first is no
      // longer the last.
      const successor = await person(T1, "successor");
      const groups = (await getAdminSql()`
        SELECT id FROM awcms_user_groups WHERE tenant_id = ${T1} AND group_code = 'admins'
      `) as { id: string }[];
      await getAdminSql()`
        INSERT INTO awcms_user_group_members (tenant_id, user_group_id, tenant_user_id)
        VALUES (${T1}, ${groups[0]!.id}, ${successor.tenantUserId})
      `;

      expect(await dueAsWorker(T1)).toContain(viaGroup.tenantUserId);
    });

    test("an expired owner grant does not make an account the last administrator", async () => {
      if (!workerRoleActivated) return;

      const lapsed = await person(T1, "lapsed", { inactiveHours: 24 * 120 });
      await getAdminSql()`
        INSERT INTO awcms_access_policies
          (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id, effective_from, effective_to)
        VALUES (${T1}, 'tenant_user', ${lapsed.tenantUserId}, ${await ownerRole(T1)}, 'tenant', ${T1},
                now() - interval '200 days', now() - interval '150 days')
      `;

      expect(await dueAsWorker(T1)).toContain(lapsed.tenantUserId);
    });

    test("the last-administrator rule agrees with setTenantUserStatus's own query over a matrix", async () => {
      if (!workerRoleActivated) return;

      // The SQL function mirrors `activeRoleGrants()`; this runs the guard the
      // application applies at deactivation time over the same fixtures and
      // requires the two to answer alike (ADR-0079: the drift this prevents).
      const scenarios: Person[] = [];

      const directLast = await person(T1, "m-direct", {
        inactiveHours: 24 * 120
      });
      await grantOwner(T1, directLast.tenantUserId);
      scenarios.push(directLast);

      const groupLast = await person(T1, "m-group", {
        inactiveHours: 24 * 121
      });
      await grantOwnerThroughGroup(T1, groupLast.tenantUserId, "g-m");
      scenarios.push(groupLast);

      const plain = await person(T1, "m-plain", { inactiveHours: 24 * 122 });
      scenarios.push(plain);

      const due = await dueAsWorker(T1);

      for (const scenario of scenarios) {
        const guard = await withTenantOrThrow(
          getRuntimeSql(),
          T1,
          async (tx) => {
            const rows = (await tx`
              SELECT
                EXISTS (
                  SELECT 1 FROM (${activeRoleGrants(tx, T1)}) g
                  JOIN awcms_roles r ON r.id = g.role_id AND r.tenant_id = ${T1}
                  WHERE g.tenant_user_id = ${scenario.tenantUserId}
                    AND r.is_system = true AND r.deleted_at IS NULL
                ) AS target_is_admin,
                EXISTS (
                  SELECT 1 FROM (${activeRoleGrants(tx, T1)}) g
                  JOIN awcms_roles r ON r.id = g.role_id AND r.tenant_id = ${T1}
                  JOIN awcms_tenant_users tu ON tu.id = g.tenant_user_id AND tu.tenant_id = ${T1}
                  WHERE g.tenant_user_id <> ${scenario.tenantUserId}
                    AND r.is_system = true AND r.deleted_at IS NULL
                    AND tu.status = 'active'
                ) AS other_active_admin_exists
            `) as {
              target_is_admin: boolean;
              other_active_admin_exists: boolean;
            }[];

            return rows[0]!;
          }
        );
        const blockedByApplicationRule =
          guard.target_is_admin && !guard.other_active_admin_exists;

        expect(due.includes(scenario.tenantUserId)).toBe(
          !blockedByApplicationRule
        );
      }
    });

    test("a tenant-wide legal hold, or a hold on an identity_access / profile_identity descriptor, pauses the class; an unrelated hold does not", async () => {
      if (!workerRoleActivated) return;

      const user = await person(T1, "held", { inactiveHours: 24 * 120 });
      const requester = await person(T1, "requester");

      expect(await dueAsWorker(T1)).toContain(user.tenantUserId);

      await legalHold(T1, "comments.records", requester.tenantUserId);
      expect(await dueAsWorker(T1)).toContain(user.tenantUserId);

      await legalHold(T1, "identity_access.sessions", requester.tenantUserId);
      expect(await dueAsWorker(T1)).toEqual([]);

      await getAdminSql()`
        UPDATE awcms_data_lifecycle_legal_holds
        SET status = 'released', released_at = now(), released_by = ${requester.tenantUserId}, release_reason = 'done'
        WHERE descriptor_key = 'identity_access.sessions'
      `;
      expect(await dueAsWorker(T1)).toContain(user.tenantUserId);

      await legalHold(T1, "profile_identity.profiles", requester.tenantUserId);
      expect(await dueAsWorker(T1)).toEqual([]);

      await getAdminSql()`
        UPDATE awcms_data_lifecycle_legal_holds
        SET status = 'released', released_at = now(), released_by = ${requester.tenantUserId}, release_reason = 'done'
        WHERE descriptor_key = 'profile_identity.profiles'
      `;
      await legalHold(T1, null, requester.tenantUserId);
      expect(await dueAsWorker(T1)).toEqual([]);
    });

    test("a hold in ANOTHER tenant does not pause this one", async () => {
      if (!workerRoleActivated) return;

      const user = await person(T1, "free", { inactiveHours: 24 * 120 });
      const other = await person(T2, "other-requester");
      await legalHold(T2, null, other.tenantUserId);

      expect(await dueAsWorker(T1)).toContain(user.tenantUserId);
    });

    test("another tenant's accounts are not visible, and a tenant that is not the transaction's own is refused", async () => {
      if (!workerRoleActivated) return;

      const mine = await person(T1, "mine", { inactiveHours: 24 * 120 });
      const theirs = await person(T2, "theirs", { inactiveHours: 24 * 120 });

      const due = await dueAsWorker(T1);
      expect(due).toContain(mine.tenantUserId);
      expect(due).not.toContain(theirs.tenantUserId);

      // Asking about T2 from inside T1's transaction is an ERROR, not an empty
      // answer that would read as "nothing is due".
      const error = await assertRejected(
        withTenantOrThrow(
          getWorkerRoleSql(),
          T1,
          (tx) =>
            tx`SELECT * FROM awcms_retention_anonymization_eligible(${T2}, NULL, true, 10)`,
          { workClass: "maintenance" }
        ),
        "an eligibility read for a tenant other than the transaction's"
      );
      expect(error.message).toContain("transaction tenant");

      const proposeError = await assertRejected(
        withTenantOrThrow(
          getWorkerRoleSql(),
          T1,
          (tx) => tx`SELECT awcms_propose_retention_anonymizations(${T2}, 10)`,
          { workClass: "maintenance" }
        ),
        "a proposal for a tenant other than the transaction's"
      );
      expect(proposeError.message).toContain("transaction tenant");
      expect(await requestsFor(theirs.tenantUserId)).toEqual([]);
    });

    test("a person who was erased once is not due again", async () => {
      if (!workerRoleActivated) return;

      const user = await person(T1, "erased", { inactiveHours: 24 * 120 });
      const maker = await person(T1, "maker");
      const checker = await person(T1, "checker");

      await getAdminSql()`
        INSERT INTO awcms_subject_requests
          (tenant_id, subject_tenant_user_id, request_type, status, reason, requested_by,
           decided_by, decided_at, completed_at)
        VALUES (${T1}, ${user.tenantUserId}, 'erasure', 'completed', 'asked to be forgotten',
                ${maker.tenantUserId}, ${checker.tenantUserId}, now(), now())
      `;

      expect(await dueAsWorker(T1)).not.toContain(user.tenantUserId);
    });
  });

  describe("the proposer (sql/881 awcms_propose_retention_anonymizations)", () => {
    test("it opens ONE pending request per due account, with no maker, and nothing else changes", async () => {
      if (!workerRoleActivated) return;

      const due = await person(T1, "due", { inactiveHours: 24 * 120 });
      const young = await person(T1, "young", { inactiveHours: 24 * 10 });
      const active = await person(T1, "act");

      const before = (await getAdminSql()`
        SELECT i.login_identifier, i.password_hash, p.display_name, p.legal_name, tu.status
        FROM awcms_tenant_users tu
        JOIN awcms_identities i ON i.id = tu.identity_id
        JOIN awcms_profiles p ON p.id = i.profile_id
        WHERE tu.id = ${due.tenantUserId}
      `) as Record<string, string>[];

      expect(await proposeAsWorker(T1)).toBe(1);

      const requests = await requestsFor(due.tenantUserId);
      expect(requests).toEqual([
        {
          status: "pending_approval",
          origin: "retention_sweep",
          scope: "account_class",
          requested_by: null,
          request_type: "erasure"
        }
      ]);
      expect(await requestsFor(young.tenantUserId)).toEqual([]);
      expect(await requestsFor(active.tenantUserId)).toEqual([]);

      // Proposing erases NOTHING.
      const after = (await getAdminSql()`
        SELECT i.login_identifier, i.password_hash, p.display_name, p.legal_name, tu.status
        FROM awcms_tenant_users tu
        JOIN awcms_identities i ON i.id = tu.identity_id
        JOIN awcms_profiles p ON p.id = i.profile_id
        WHERE tu.id = ${due.tenantUserId}
      `) as Record<string, string>[];
      expect(after).toEqual(before);

      // The reason carries a date and no personal data.
      const reason = (await getAdminSql()`
        SELECT reason FROM awcms_subject_requests WHERE subject_tenant_user_id = ${due.tenantUserId}
      `) as { reason: string }[];
      expect(reason[0]!.reason).toContain("Retention policy");
      expect(reason[0]!.reason).not.toContain("example.test");
      expect(reason[0]!.reason).not.toContain("Display");
    });

    test("it is idempotent: a second pass opens nothing, and a rejected proposal is not re-opened in the same episode", async () => {
      if (!workerRoleActivated) return;

      const due = await person(T1, "idem", { inactiveHours: 24 * 120 });
      const checker = await person(T1, "idem-checker");

      expect(await proposeAsWorker(T1)).toBe(1);
      expect(await proposeAsWorker(T1)).toBe(0);
      expect(await requestsFor(due.tenantUserId)).toHaveLength(1);

      // The checker rejects it. The sweep must not re-open it every night.
      await getAdminSql()`
        UPDATE awcms_subject_requests
        SET status = 'rejected', decided_by = ${checker.tenantUserId}, decided_at = now(),
            decision_reason = 'keep for now'
        WHERE subject_tenant_user_id = ${due.tenantUserId}
      `;

      expect(await proposeAsWorker(T1)).toBe(0);
      expect(await requestsFor(due.tenantUserId)).toHaveLength(1);

      // A NEW deactivation episode: the rejected request PREDATES the current
      // clock (the account was reactivated and deactivated again since).
      await getAdminSql().begin(async (tx) => {
        await tx.unsafe("SET LOCAL session_replication_role = replica");
        await tx`
          UPDATE awcms_subject_requests
          SET requested_at = now() - interval '200 days'
          WHERE subject_tenant_user_id = ${due.tenantUserId}
        `;
      });
      expect(await proposeAsWorker(T1)).toBe(1);
      expect(await requestsFor(due.tenantUserId)).toHaveLength(2);
    });

    test("an account with a PERSON's pending erasure request is not proposed a second time", async () => {
      if (!workerRoleActivated) return;

      const due = await person(T1, "manual", { inactiveHours: 24 * 120 });
      const maker = await person(T1, "manual-maker");

      await getAdminSql()`
        INSERT INTO awcms_subject_requests
          (tenant_id, subject_tenant_user_id, request_type, status, reason, requested_by)
        VALUES (${T1}, ${due.tenantUserId}, 'erasure', 'pending_approval', 'asked to be forgotten',
                ${maker.tenantUserId})
      `;

      expect(await proposeAsWorker(T1)).toBe(0);
    });

    test("a batch limit never starves the tail: passes over a backlog larger than the limit reach every account", async () => {
      if (!workerRoleActivated) return;

      const accounts: Person[] = [];

      for (let i = 0; i < 5; i += 1) {
        accounts.push(
          await person(T1, `bulk${i}`, { inactiveHours: 24 * (100 + i) })
        );
      }

      expect(await proposeAsWorker(T1, 2)).toBe(2);
      expect(await proposeAsWorker(T1, 2)).toBe(2);
      expect(await proposeAsWorker(T1, 2)).toBe(1);
      expect(await proposeAsWorker(T1, 2)).toBe(0);

      for (const account of accounts) {
        expect(await requestsFor(account.tenantUserId)).toHaveLength(1);
      }
    });

    test("one tenant's pass opens requests only in that tenant", async () => {
      if (!workerRoleActivated) return;

      const mine = await person(T1, "iso-one", { inactiveHours: 24 * 120 });
      const theirs = await person(T2, "iso-two", { inactiveHours: 24 * 120 });

      expect(await proposeAsWorker(T1)).toBe(1);
      expect(await requestsFor(mine.tenantUserId)).toHaveLength(1);
      expect(await requestsFor(theirs.tenantUserId)).toHaveLength(0);

      expect(await proposeAsWorker(T2)).toBe(1);
      expect(await requestsFor(theirs.tenantUserId)).toHaveLength(1);
    });

    test("a hostile batch size is clamped, not obeyed", async () => {
      if (!workerRoleActivated) return;

      await person(T1, "clamp", { inactiveHours: 24 * 120 });
      await person(T1, "clamp2", { inactiveHours: 24 * 121 });

      // A negative limit becomes 1: one request, not an error and not "all".
      expect(await proposeAsWorker(T1, -5)).toBe(1);
    });
  });

  describe("privileges: what the worker and the app can and cannot do", () => {
    test("the worker cannot write the membership, the identity, the profile or the ledger directly", async () => {
      if (!workerRoleActivated) return;

      const user = await person(T1, "priv", { inactiveHours: 24 * 120 });

      for (const [what, statement] of [
        [
          "reactivate a member",
          (tx: Bun.SQL) =>
            tx`UPDATE awcms_tenant_users SET status = 'active' WHERE id = ${user.tenantUserId}`
        ],
        [
          "back-date the clock",
          (tx: Bun.SQL) =>
            tx`UPDATE awcms_tenant_users SET deactivated_at = now() - interval '1 year' WHERE id = ${user.tenantUserId}`
        ],
        [
          "read the deactivation clock",
          (tx: Bun.SQL) =>
            tx`SELECT deactivated_at FROM awcms_tenant_users LIMIT 1`
        ],
        [
          "anonymise an identity",
          (tx: Bun.SQL) =>
            tx`UPDATE awcms_identities SET login_identifier = 'x' WHERE id = ${user.identityId}`
        ],
        [
          "insert a request itself",
          (tx: Bun.SQL) => tx`
            INSERT INTO awcms_subject_requests
              (tenant_id, subject_tenant_user_id, request_type, status, reason, origin, scope)
            VALUES (${T1}, ${user.tenantUserId}, 'erasure', 'pending_approval', 'forged',
                    'retention_sweep', 'account_class')
          `
        ]
      ] as const) {
        const error = await assertRejected(
          withTenantOrThrow(getWorkerRoleSql(), T1, (tx) => statement(tx), {
            workClass: "maintenance"
          }),
          `the worker to ${what}`
        );
        expect(error.message).toContain("permission denied");
      }
    });

    test("only the worker may PROPOSE: the app role (and so any request handler) cannot call the proposer", async () => {
      await person(T1, "app-propose", { inactiveHours: 24 * 120 });

      const error = await assertRejected(
        withTenantOrThrow(
          getRuntimeSql(),
          T1,
          (tx) => tx`SELECT awcms_propose_retention_anonymizations(${T1}, 10)`
        ),
        "the app role calling the proposer"
      );
      expect(error.message).toContain("permission denied");
    });

    test("the owner role holds no login, no members, and no write beyond INSERT of the proposal columns", async () => {
      const role = (await getAdminSql()`
        SELECT rolcanlogin, rolsuper, rolbypassrls,
               (SELECT count(*)::int FROM pg_auth_members m WHERE m.roleid = r.oid) AS members
        FROM pg_roles r WHERE rolname = 'awcms_retention_proposer'
      `) as {
        rolcanlogin: boolean;
        rolsuper: boolean;
        rolbypassrls: boolean;
        members: number;
      }[];

      expect(role[0]).toEqual({
        rolcanlogin: false,
        rolsuper: false,
        rolbypassrls: false,
        members: 0
      });

      const privileges = (await getAdminSql()`
        SELECT table_name, privilege_type
        FROM information_schema.role_table_grants
        WHERE grantee = 'awcms_retention_proposer'
        ORDER BY table_name, privilege_type
      `) as { table_name: string; privilege_type: string }[];

      // Table-level grants: none (everything is column-scoped).
      expect(privileges).toEqual([]);

      const columnWrites = (await getAdminSql()`
        SELECT table_name, column_name, privilege_type
        FROM information_schema.column_privileges
        WHERE grantee = 'awcms_retention_proposer'
          AND privilege_type <> 'SELECT'
        ORDER BY table_name, column_name
      `) as {
        table_name: string;
        column_name: string;
        privilege_type: string;
      }[];

      expect(
        columnWrites.every(
          (grant) =>
            grant.table_name === "awcms_subject_requests" &&
            grant.privilege_type === "INSERT"
        )
      ).toBe(true);
      expect(columnWrites.map((grant) => grant.column_name).sort()).toEqual(
        [
          "origin",
          "reason",
          "request_type",
          "scope",
          "status",
          "subject_tenant_user_id",
          "tenant_id"
        ].sort()
      );
    });

    test("the ledger refuses a sweep-shaped row with a maker, a manual row without one, and a sweep row that is not an account-class erasure", async () => {
      const user = await person(T1, "shape", { inactiveHours: 24 * 120 });
      const maker = await person(T1, "shape-maker");
      const admin = getAdminSql();

      const insert = (
        origin: string,
        scope: string,
        requestedBy: string | null,
        type = "erasure"
      ) =>
        admin`
          INSERT INTO awcms_subject_requests
            (tenant_id, subject_tenant_user_id, request_type, status, reason, requested_by, origin, scope)
          VALUES (${T1}, ${user.tenantUserId}, ${type},
                  ${type === "export" ? "disclosed" : "pending_approval"}, 'r', ${requestedBy}, ${origin}, ${scope})
        `;

      await assertRejected(
        insert("retention_sweep", "account_class", maker.tenantUserId),
        "a sweep request that names a maker"
      );
      await assertRejected(
        insert("manual", "full", null),
        "a manual request without a maker"
      );
      await assertRejected(
        insert("retention_sweep", "full", null),
        "a sweep request with the full scope"
      );
      await assertRejected(
        insert("retention_sweep", "account_class", null, "export"),
        "a sweep export"
      );
      await insert("retention_sweep", "account_class", null);
      // A second pending sweep request for the same account is refused by the index.
      await assertRejected(
        insert("retention_sweep", "account_class", null),
        "a second pending sweep request for one account"
      );
    });
  });

  describe("the checker's re-check (isStillDueForRetentionAnonymization)", () => {
    async function recheck(
      tenant: string,
      tenantUserId: string
    ): Promise<boolean> {
      return withTenantOrThrow(getRuntimeSql(), tenant, (tx) =>
        isStillDueForRetentionAnonymization(tx, tenant, tenantUserId)
      );
    }

    test("a pending proposal's own subject is still due; reactivation, a hold, a lost successor or the clock each make it not due", async () => {
      if (!workerRoleActivated) return;

      const user = await person(T1, "recheck", { inactiveHours: 24 * 120 });
      const requester = await person(T1, "recheck-req");

      expect(await proposeAsWorker(T1)).toBe(1);
      // The sweep has opened a pending request for this very account; the
      // re-check must not treat that as "already handled".
      expect(await recheck(T1, user.tenantUserId)).toBe(true);

      // A legal hold arrives after the proposal.
      await legalHold(T1, null, requester.tenantUserId);
      expect(await recheck(T1, user.tenantUserId)).toBe(false);
      await getAdminSql()`
        UPDATE awcms_data_lifecycle_legal_holds
        SET status = 'released', released_at = now(), released_by = ${requester.tenantUserId}, release_reason = 'done'
      `;
      expect(await recheck(T1, user.tenantUserId)).toBe(true);

      // The account is reactivated.
      await withTenantOrThrow(
        getRuntimeSql(),
        T1,
        (tx) =>
          tx`UPDATE awcms_tenant_users SET status = 'active' WHERE id = ${user.tenantUserId}`
      );
      expect(await recheck(T1, user.tenantUserId)).toBe(false);

      // An unknown id and another tenant's id are both just "no".
      expect(await recheck(T1, "00000000-0000-4000-8000-0000000000aa")).toBe(
        false
      );
      const theirs = await person(T2, "recheck-other", {
        inactiveHours: 24 * 120
      });
      expect(await recheck(T1, theirs.tenantUserId)).toBe(false);
    });

    test("it becomes not due when the account turns into the last administrator after the proposal", async () => {
      if (!workerRoleActivated) return;

      const user = await person(T1, "late-owner", { inactiveHours: 24 * 120 });
      expect(await proposeAsWorker(T1)).toBe(1);
      expect(await recheck(T1, user.tenantUserId)).toBe(true);

      await grantOwner(T1, user.tenantUserId);
      expect(await recheck(T1, user.tenantUserId)).toBe(false);
    });
  });

  describe("migration safety and ledger shape (review round 1)", () => {
    test("sql/880 backfills a POPULATED table for a NON-superuser owner (FORCE RLS no longer aborts it)", async () => {
      const admin = getAdminSql();
      const inTenantOne = await person(T1, "pre-one", {
        inactiveHours: 24 * 5
      });
      const inTenantTwo = await person(T2, "pre-two", {
        inactiveHours: 24 * 5
      });

      // The state BEFORE sql/880: inactive rows with no clock, no trigger, no CHECK. Only a superuser
      // can put the table there (the trigger and the CHECK would refuse it).
      await admin.begin(async (tx) => {
        await tx.unsafe(
          "ALTER TABLE awcms_tenant_users DROP CONSTRAINT awcms_tenant_users_deactivation_clock_check"
        );
        await tx.unsafe(
          "DROP TRIGGER awcms_tenant_users_deactivation_clock ON awcms_tenant_users"
        );
        await tx.unsafe("SET LOCAL session_replication_role = replica");
        await tx`
          UPDATE awcms_tenant_users SET deactivated_at = NULL
          WHERE id IN (${inTenantOne.tenantUserId}, ${inTenantTwo.tenantUserId})
        `;
      });

      const owner = getOwnerSql();
      const role = (await owner`
        SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user
      `) as { rolsuper: boolean; rolbypassrls: boolean }[];

      // NON-VACUOUS: the connection that runs the migration really is subject to
      // FORCE RLS, which is the whole condition under which the bug exists.
      expect(role[0]).toEqual({ rolsuper: false, rolbypassrls: false });

      const migration = readFileSync(
        "sql/880_awcms_account_deactivation_clock.sql",
        "utf8"
      );

      await owner.begin(async (tx) => {
        await tx.unsafe(migration);
      });

      const rows = (await admin`
        SELECT id, deactivated_at IS NOT NULL AS stamped
        FROM awcms_tenant_users
        WHERE id IN (${inTenantOne.tenantUserId}, ${inTenantTwo.tenantUserId})
      `) as { id: string; stamped: boolean }[];

      // Both tenants' rows were reached, which an unscoped statement under FORCE
      // RLS cannot do.
      expect(rows.every((row) => row.stamped)).toBe(true);

      const force = (await admin`
        SELECT relforcerowsecurity FROM pg_class WHERE relname = 'awcms_tenant_users'
      `) as { relforcerowsecurity: boolean }[];

      expect(force[0]!.relforcerowsecurity).toBe(true);
    });

    test("a sweep request cannot be completed or rejected without naming a checker, nor decided by the person it is about", async () => {
      const subject = await person(T1, "decided", { inactiveHours: 24 * 120 });
      const admin = getAdminSql();
      // The notices of Issue #2405 are there, so that the CHECK is what refuses.
      const decide = (statement: (tx: Bun.SQL) => Promise<unknown>) =>
        admin.begin(async (tx) => {
          await accountToldNow(tx, subject.tenantUserId);
          await statement(tx);
        });

      await accountToldHoursAgo(admin, subject.tenantUserId);
      await admin`
        INSERT INTO awcms_subject_requests
          (tenant_id, subject_tenant_user_id, request_type, status, reason, origin, scope)
        VALUES (${T1}, ${subject.tenantUserId}, 'erasure', 'pending_approval', 'r',
                'retention_sweep', 'account_class')
      `;

      for (const status of ["completed", "rejected"]) {
        const error = await assertRejected(
          decide(
            (tx) => tx`
              UPDATE awcms_subject_requests SET status = ${status}
              WHERE subject_tenant_user_id = ${subject.tenantUserId}
            `
          ),
          `a sweep request moved to ${status} with no checker`
        );
        expect(error.message).toContain("sweep_decision_check");
      }

      const error = await assertRejected(
        decide(
          (tx) => tx`
            UPDATE awcms_subject_requests
            SET status = 'completed', decided_by = ${subject.tenantUserId}, decided_at = now()
            WHERE subject_tenant_user_id = ${subject.tenantUserId}
          `
        ),
        "a sweep request decided by the person it is about"
      );
      expect(error.message).toContain("sweep_decision_check");

      const checker = await person(T1, "decider");
      await decide(
        (tx) => tx`
          UPDATE awcms_subject_requests
          SET status = 'completed', decided_by = ${checker.tenantUserId}, decided_at = now()
          WHERE subject_tenant_user_id = ${subject.tenantUserId}
        `
      );
    });

    test("two approvals in flight at once serialise on the membership row: no deadlock, both finish", async () => {
      if (!workerRoleActivated) return;

      const subject = await person(T1, "race", { inactiveHours: 24 * 120 });
      expect(await proposeAsWorker(T1)).toBe(1);

      // The shape of the decide route: lock + re-check, then the erasure's own
      // UPDATE of that row. With a SHARE lock both transactions hold the lock
      // and each waits for the other's to go: 40P01.
      const approve = () =>
        withTenantOrThrow(getRuntimeSql(), T1, async (tx) => {
          const due = await isStillDueForRetentionAnonymization(
            tx,
            T1,
            subject.tenantUserId
          );

          await tx`SELECT pg_sleep(0.4)`;
          await tx`
            UPDATE awcms_tenant_users SET public_byline_name = '[erased]'
            WHERE id = ${subject.tenantUserId}
          `;

          return due;
        });

      const results = await Promise.all([approve(), approve()]);

      expect(results).toEqual([true, true]);
    });
  });
});
