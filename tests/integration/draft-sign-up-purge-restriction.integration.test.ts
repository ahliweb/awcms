/**
 * The deletion by age of form drafts, accepted invitations and approved
 * registration requests waits while the processing of that person's data is
 * restricted (Issue #2463 step 4, ADR-0203), against a real PostgreSQL, on the
 * role the jobs run as in production (`awcms_worker`) and with two tenants.
 *
 * MUTATION PROOFS each test is written against (not run locally; CI only):
 *
 * - Drop the clause of the draft DELETE or of a descriptor -> "stay, and go
 *   after" goes RED.
 * - Move the clause after the LIMIT -> "takes no place in a batch" goes RED.
 * - Drop the `isNull` group -> the row without an account no longer goes.
 * - Drop the question about a completed erasure -> "already erased" goes RED.
 * - Drop the type, the status or the account from that question -> "no other
 *   entry of the request ledger" goes RED.
 * - Count without the clause in the dry run -> "the dry-run plan" goes RED.
 * - Ask in a separate step that reads a failure as "nobody" -> "nothing is
 *   deleted when the question cannot be answered" goes RED.
 * - Drop `personByAddress` from a descriptor, or one of its two matches, or its
 *   normalization -> "a row without an account stays" goes RED.
 * - Drop the tenant or the status from the address question -> "only an open
 *   request of the same tenant" goes RED.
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
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { listModules } from "../../src/modules";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { runGenericPurgePass } from "../../src/modules/data-lifecycle/application/archive-purge-job";
import { planLifecycleDryRun } from "../../src/modules/data-lifecycle/application/dry-run-planner";
import { legalHoldGuardPortAdapter } from "../../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import {
  countPurgeableFormDrafts,
  purgeExpiredFormDrafts
} from "../../src/modules/form-drafts/application/form-draft-purge";

const T1 = "b2463400-0000-4000-8000-00000000000a";
const T2 = "b2463400-0000-4000-8000-00000000000b";

/** Past the 30 days of a draft and the 90 days of the other two tables. */
const OLD_DAYS = 100;

type Person = { identityId: string; userId: string; profileId: string };

type Rows = { draft: string; invitation: string; registration: string };

const TABLES = {
  draft: "awcms_form_drafts",
  invitation: "awcms_invitations",
  registration: "awcms_registration_requests"
} as const;

let counter = 0;
const staff = new Map<string, [string, string]>();

function workerReady(): boolean {
  if (workerRoleActivated) return true;

  if (process.env.CI) {
    throw new Error("awcms_worker is not activated, so nothing was tested.");
  }

  return false;
}

async function insertedId(rows: unknown): Promise<string> {
  return (rows as { id: string }[])[0]!.id;
}

async function person(tenant: string): Promise<Person> {
  counter += 1;

  const admin = getAdminSql();
  const profileId = await insertedId(
    await admin`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${tenant}, 'person', ${`Person ${counter}`}) RETURNING id
    `
  );
  const identityId = await insertedId(
    await admin`
      INSERT INTO awcms_identities
        (tenant_id, profile_id, login_identifier, password_hash)
      VALUES (${tenant}, ${profileId}, ${`d-${counter}@example.test`}, 'hash')
      RETURNING id
    `
  );
  const userId = await insertedId(
    await admin`
      INSERT INTO awcms_tenant_users (tenant_id, identity_id)
      VALUES (${tenant}, ${identityId}) RETURNING id
    `
  );

  return { identityId, userId, profileId };
}

function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

async function draft(
  tenant: string,
  createdBy: string,
  days: number = OLD_DAYS
): Promise<string> {
  const at = daysAgo(days);

  return insertedId(
    await getAdminSql()`
      INSERT INTO awcms_form_drafts
        (tenant_id, module_key, wizard_key, resource_type, current_step,
         payload, status, created_by, updated_by, created_at, updated_at)
      VALUES (${tenant}, 'blog_content', 'post', 'blog_post', 'one',
              '{}'::jsonb, 'abandoned', ${createdBy}, ${createdBy}, ${at}, ${at})
      RETURNING id
    `
  );
}

/** Without `accepted` it is an offer nobody took, for an address only. */
async function invitation(
  tenant: string,
  accepted: Person | null,
  days: number = OLD_DAYS,
  address?: string,
  status: "pending" | "expired" | "revoked" = "expired"
): Promise<string> {
  counter += 1;

  const at = daysAgo(days);

  return insertedId(
    await getAdminSql()`
      INSERT INTO awcms_invitations
        (tenant_id, login_identifier, display_name, token_hash, status,
         invited_by_tenant_user_id, issued_at, expires_at, accepted_at,
         accepted_tenant_user_id, revoked_at, created_at)
      VALUES (${tenant}, ${address ?? `i-${counter}@example.test`}, 'Guest',
              ${`hash-${counter}`}, ${accepted ? "accepted" : status},
              ${staff.get(tenant)![0]}, ${daysAgo(days + 7)}, ${at},
              ${accepted ? at : null}, ${accepted?.userId ?? null},
              ${!accepted && status === "revoked" ? at : null}, ${at})
      RETURNING id
    `
  );
}

/** Without `created` it is a request no account came from. */
async function registration(
  tenant: string,
  created: Person | null,
  days: number = OLD_DAYS,
  address?: string,
  status: "pending" | "rejected" = "rejected"
): Promise<string> {
  counter += 1;

  return insertedId(
    await getAdminSql()`
      INSERT INTO awcms_registration_requests
        (tenant_id, login_identifier, display_name, status,
         created_identity_id, created_at)
      VALUES (${tenant}, ${address ?? `r-${counter}@example.test`}, 'Applicant',
              ${created ? "approved" : status},
              ${created?.identityId ?? null}, ${daysAgo(days)})
      RETURNING id
    `
  );
}

async function identifier(
  tenant: string,
  who: Person,
  type: "email" | "other",
  value: string
): Promise<void> {
  counter += 1;

  await getAdminSql()`
    INSERT INTO awcms_profile_identifiers
      (tenant_id, profile_id, identifier_type, normalized_value, value_hash,
       masked_value)
    VALUES (${tenant}, ${who.profileId}, ${type}, ${value},
            ${`h-${counter}`}, '***')
  `;
}

async function loginOf(who: Person): Promise<string> {
  const rows = (await getAdminSql()`
    SELECT login_identifier FROM awcms_identities WHERE id = ${who.identityId}
  `) as { login_identifier: string }[];

  return rows[0]!.login_identifier;
}

/** One row of every kind that names no account, for one address. */
async function addressRows(tenant: string, address: string) {
  return {
    invitations: [
      await invitation(tenant, null, OLD_DAYS, address, "pending"),
      await invitation(tenant, null, OLD_DAYS, address, "expired"),
      await invitation(tenant, null, OLD_DAYS, address, "revoked")
    ],
    registrations: [
      await registration(tenant, null, OLD_DAYS, address, "pending"),
      await registration(tenant, null, OLD_DAYS, address, "rejected")
    ]
  };
}

/** How many of them are left: invitations, then registration requests. */
async function left(
  rows: Awaited<ReturnType<typeof addressRows>>
): Promise<[number, number]> {
  const count = async (kind: keyof Rows, ids: string[]) =>
    (await Promise.all(ids.map((id) => exists(kind, id)))).filter(Boolean)
      .length;

  return [
    await count("invitation", rows.invitations),
    await count("registration", rows.registrations)
  ];
}

async function rowsOf(tenant: string, who: Person): Promise<Rows> {
  return {
    draft: await draft(tenant, who.userId),
    invitation: await invitation(tenant, who),
    registration: await registration(tenant, who)
  };
}

async function exists(kind: keyof Rows, id: string): Promise<boolean> {
  const rows = (await getAdminSql().unsafe(
    `SELECT 1 FROM ${TABLES[kind]} WHERE id = $1`,
    [id]
  )) as unknown[];

  return rows.length > 0;
}

async function state(rows: Rows) {
  return {
    draft: await exists("draft", rows.draft),
    invitation: await exists("invitation", rows.invitation),
    registration: await exists("registration", rows.registration)
  };
}

const KEPT = { draft: true, invitation: true, registration: true };
const GONE = { draft: false, invitation: false, registration: false };

async function restrict(tenant: string, profileId: string): Promise<string> {
  return insertedId(
    await getAdminSql()`
      INSERT INTO awcms_processing_restrictions
        (tenant_id, profile_id, received_at, request_note, recorded_by)
      VALUES (${tenant}, ${profileId}, now(), 'Asked by letter.',
              ${staff.get(tenant)![0]})
      RETURNING id
    `
  );
}

async function apply(id: string): Promise<void> {
  await getAdminSql()`
    UPDATE awcms_processing_restrictions
    SET status = 'applied', decided_by = recorded_by, decided_at = now(),
        decision_reason = 'The request is complete.'
    WHERE id = ${id}
  `;
}

async function lift(id: string): Promise<void> {
  await getAdminSql()`
    UPDATE awcms_processing_restrictions
    SET status = 'lifted', lifted_by = recorded_by, lifted_at = now(),
        lift_cause = 'person_ended', lift_reason = 'Ended by letter.'
    WHERE id = ${id}
  `;
}

async function erasureCompleted(tenant: string, who: Person): Promise<void> {
  const [maker, checker] = staff.get(tenant)!;

  await getAdminSql()`
    INSERT INTO awcms_subject_requests
      (tenant_id, subject_tenant_user_id, request_type, status, reason,
       requested_by, decided_by, decided_at, completed_at)
    VALUES (${tenant}, ${who.userId}, 'erasure', 'completed', 'Asked by letter.',
            ${maker}, ${checker}, now(), now())
  `;
}

/** A ledger entry that is not a completed erasure. */
async function otherRequest(
  tenant: string,
  who: Person,
  requestType: "erasure" | "export",
  status: "rejected" | "pending_approval" | "disclosed"
): Promise<void> {
  const [maker, checker] = staff.get(tenant)!;
  const decided = status === "rejected";

  await getAdminSql()`
    INSERT INTO awcms_subject_requests
      (tenant_id, subject_tenant_user_id, request_type, status, reason,
       requested_by, decided_by, decided_at)
    VALUES (${tenant}, ${who.userId}, ${requestType}, ${status},
            'Asked by letter.', ${maker}, ${decided ? checker : null},
            ${decided ? new Date() : null})
  `;
}

async function planned(
  key: "identity_access.invitations" | "identity_access.registration_requests",
  tenant: string
): Promise<{ eligibleCount: number; purgeableCount: number }> {
  const { eligibleCount, purgeableCount } = await withTenantOrThrow(
    getWorkerRoleSql(),
    tenant,
    (tx) => planLifecycleDryRun(tx, descriptor(key), tenant, [], new Date())
  );

  return { eligibleCount, purgeableCount };
}

async function purgeDrafts(
  tenant: string,
  batchLimit?: number
): Promise<number> {
  const result = await purgeExpiredFormDrafts(
    getWorkerRoleSql(),
    tenant,
    legalHoldGuardPortAdapter,
    batchLimit === undefined ? {} : { batchLimit }
  );

  return result.purgedCount;
}

function descriptor(key: string) {
  return listModules()
    .flatMap((module) => module.dataLifecycle ?? [])
    .find((found) => found.key === key)!;
}

async function purgeGeneric(
  key: "identity_access.invitations" | "identity_access.registration_requests",
  tenant: string,
  batchLimit?: number
): Promise<number> {
  const found = descriptor(key);
  const result = await runGenericPurgePass(
    getWorkerRoleSql(),
    batchLimit === undefined ? found : { ...found, batchLimit },
    tenant,
    daysAgo(found.defaultRetentionDays),
    "test-2463"
  );

  return result.count;
}

async function purgeAll(tenant: string): Promise<void> {
  await purgeDrafts(tenant);
  await purgeGeneric("identity_access.invitations", tenant);
  await purgeGeneric("identity_access.registration_requests", tenant);
}

const suite = integrationEnabled ? describe : describe.skip;

suite("drafts, invitations, registrations and a restriction", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();

    for (const [id, code] of [
      [T1, "dra2463-a"],
      [T2, "dra2463-b"]
    ] as const) {
      await getAdminSql()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${id}, ${code}, ${code})
      `;
      staff.set(id, [(await person(id)).userId, (await person(id)).userId]);
    }
  });

  test("rows of a restricted person stay, and go after the restriction ends", async () => {
    if (!workerReady()) return;

    const restricted = await person(T1);
    const kept = await rowsOf(T1, restricted);
    const others = await rowsOf(T1, await person(T1));
    const elsewhere = await rowsOf(T2, await person(T2));
    // No account and an address of nobody: purged by age.
    const open = await invitation(T1, null);
    const refused = await registration(T1, null);
    const request = await restrict(T1, restricted.profileId);

    // A request that waits for a decision already counts.
    await purgeAll(T1);
    await purgeAll(T2);

    expect(await state(kept)).toEqual(KEPT);
    expect(await state(others)).toEqual(GONE);
    expect(await state(elsewhere)).toEqual(GONE);
    expect(await exists("invitation", open)).toBe(false);
    expect(await exists("registration", refused)).toBe(false);

    await apply(request);
    await purgeAll(T1);

    expect(await state(kept)).toEqual(KEPT);

    await lift(request);
    await purgeAll(T1);

    expect(await state(kept)).toEqual(GONE);
  });

  test("rows of an account whose erasure has run are not held", async () => {
    if (!workerReady()) return;

    const erased = await person(T1);
    const rows = await rowsOf(T1, erased);

    await erasureCompleted(T1, erased);
    await restrict(T1, erased.profileId);
    await purgeGeneric("identity_access.invitations", T1);
    await purgeGeneric("identity_access.registration_requests", T1);

    expect(await exists("invitation", rows.invitation)).toBe(false);
    expect(await exists("registration", rows.registration)).toBe(false);
  });

  test("no other entry of the request ledger lets the rows go", async () => {
    if (!workerReady()) return;

    const rejected = await person(T1);
    const pending = await person(T1);
    const exported = await person(T1);
    const bystander = await person(T1);
    const kept: Rows[] = [];

    for (const who of [rejected, pending, exported, bystander]) {
      kept.push(await rowsOf(T1, who));
      await restrict(T1, who.profileId);
    }

    await otherRequest(T1, rejected, "erasure", "rejected");
    await otherRequest(T1, pending, "erasure", "pending_approval");
    await otherRequest(T1, exported, "export", "disclosed");
    // A completed erasure, of somebody else than the bystander.
    await erasureCompleted(T1, await person(T1));
    // Proof that the purges ran.
    const others = await rowsOf(T1, await person(T1));

    await purgeAll(T1);

    for (const rows of kept) expect(await state(rows)).toEqual(KEPT);
    expect(await state(others)).toEqual(GONE);
  });

  test("the dry-run plan leaves a restricted person out", async () => {
    if (!workerReady()) return;

    const restricted = await person(T1);
    await rowsOf(T1, restricted);
    await rowsOf(T1, await person(T1));
    await restrict(T1, restricted.profileId);

    for (const key of [
      "identity_access.invitations",
      "identity_access.registration_requests"
    ] as const) {
      expect({ key, ...(await planned(key, T1)) }).toEqual({
        key,
        eligibleCount: 1,
        purgeableCount: 1
      });
    }
  });

  test("a restricted person takes no place in a batch", async () => {
    if (!workerReady()) return;

    const restricted = await person(T1);
    // Older than the other person's rows, so first in every batch.
    const kept = {
      draft: await draft(T1, restricted.userId, OLD_DAYS + 10),
      invitation: await invitation(T1, restricted, OLD_DAYS + 10),
      registration: await registration(T1, restricted, OLD_DAYS + 10)
    };
    const others = await rowsOf(T1, await person(T1));

    await restrict(T1, restricted.profileId);

    expect(await purgeDrafts(T1, 1)).toBe(1);
    expect(await purgeGeneric("identity_access.invitations", T1, 1)).toBe(1);
    expect(
      await purgeGeneric("identity_access.registration_requests", T1, 1)
    ).toBe(1);
    expect(await state(others)).toEqual(GONE);
    expect(await state(kept)).toEqual(KEPT);
  });

  test("a row without an account stays while its address is a restricted person's", async () => {
    if (!workerReady()) return;

    const restricted = await person(T1);
    // Stored mixed case and padded on the row: both sides are normalized.
    const byLogin = await addressRows(
      T1,
      `  ${(await loginOf(restricted)).toUpperCase()} `
    );
    await identifier(T1, restricted, "email", "second@example.test");
    const byEmail = await addressRows(T1, "Second@Example.test");
    // Only email identifiers match; a removed one still counts.
    await identifier(T1, restricted, "other", "handle@example.test");
    const otherType = await addressRows(T1, "handle@example.test");
    await identifier(T1, restricted, "email", "former@example.test");
    await getAdminSql()`
      UPDATE awcms_profile_identifiers SET deleted_at = now()
      WHERE tenant_id = ${T1} AND normalized_value = 'former@example.test'
    `;
    const removed = await addressRows(T1, "former@example.test");
    const nobody = await addressRows(T1, "nobody@example.test");
    const request = await restrict(T1, restricted.profileId);

    await apply(request);
    await purgeAll(T1);

    expect(await left(byLogin)).toEqual([3, 2]);
    expect(await left(byEmail)).toEqual([3, 2]);
    expect(await left(removed)).toEqual([3, 2]);
    expect(await left(otherType)).toEqual([0, 0]);
    expect(await left(nobody)).toEqual([0, 0]);

    await lift(request);
    await purgeAll(T1);

    expect(await left(byLogin)).toEqual([0, 0]);
    expect(await left(byEmail)).toEqual([0, 0]);
    expect(await left(removed)).toEqual([0, 0]);
  });

  test("only an open request of the same tenant holds an address", async () => {
    if (!workerReady()) return;

    const restricted = await person(T1);
    const unrestricted = await person(T1);
    const elsewhere = await addressRows(T2, await loginOf(restricted));
    const others = await addressRows(T1, await loginOf(unrestricted));
    // The marker of an erased row, held by nobody whatever an identifier says.
    await identifier(T1, restricted, "email", "[erased]");
    const erased = [
      await invitation(T1, null, OLD_DAYS, "[erased]"),
      await registration(T1, null, OLD_DAYS, "[erased]")
    ] as const;

    await restrict(T1, restricted.profileId);
    await purgeAll(T1);
    await purgeAll(T2);

    expect(await left(elsewhere)).toEqual([0, 0]);
    expect(await left(others)).toEqual([0, 0]);
    expect(await exists("invitation", erased[0])).toBe(false);
    expect(await exists("registration", erased[1])).toBe(false);
  });

  test("a row matched by address takes no place in a batch or a count", async () => {
    if (!workerReady()) return;

    const restricted = await person(T1);
    const address = await loginOf(restricted);
    const keptInvitation = await invitation(T1, null, OLD_DAYS + 10, address);
    const keptRequest = await registration(T1, null, OLD_DAYS + 10, address);
    const openInvitation = await invitation(T1, null);
    const openRequest = await registration(T1, null);

    await restrict(T1, restricted.profileId);

    for (const key of [
      "identity_access.invitations",
      "identity_access.registration_requests"
    ] as const) {
      expect({ key, ...(await planned(key, T1)) }).toEqual({
        key,
        eligibleCount: 1,
        purgeableCount: 1
      });
      expect(await purgeGeneric(key, T1, 1)).toBe(1);
    }

    expect(await exists("invitation", openInvitation)).toBe(false);
    expect(await exists("registration", openRequest)).toBe(false);
    expect(await exists("invitation", keptInvitation)).toBe(true);
    expect(await exists("registration", keptRequest)).toBe(true);
  });

  test("the dry-run count of drafts leaves a restricted person out", async () => {
    if (!workerReady()) return;

    const restricted = await person(T1);
    await draft(T1, restricted.userId);
    await draft(T1, (await person(T1)).userId);
    await restrict(T1, restricted.profileId);

    expect(
      await countPurgeableFormDrafts(
        getWorkerRoleSql(),
        T1,
        legalHoldGuardPortAdapter,
        daysAgo(30)
      )
    ).toBe(1);
  });

  test("nothing is deleted when the question cannot be answered", async () => {
    if (!workerReady()) return;

    const admin = getAdminSql();
    const rows = await rowsOf(T1, await person(T1));

    await admin`
      REVOKE SELECT (tenant_id, profile_id, status)
      ON awcms_processing_restrictions FROM awcms_worker
    `;

    try {
      await assertRejected(purgeDrafts(T1), "purgeExpiredFormDrafts");
      await assertRejected(
        purgeGeneric("identity_access.invitations", T1),
        "the invitation purge"
      );
      await assertRejected(
        purgeGeneric("identity_access.registration_requests", T1),
        "the registration request purge"
      );
    } finally {
      await admin`
        GRANT SELECT (tenant_id, profile_id, status)
        ON awcms_processing_restrictions TO awcms_worker
      `;
    }

    expect(await state(rows)).toEqual(KEPT);
  });
});
