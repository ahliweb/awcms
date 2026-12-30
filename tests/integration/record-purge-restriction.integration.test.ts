/**
 * The deletion by age of newsletter subscribers, data-subject request records
 * and erasure notices waits while the processing of that person's data is
 * restricted (Issue #2463 step 5, ADR-0203), against a real PostgreSQL, on the
 * role the job runs as in production (`awcms_worker`) and with two tenants.
 *
 * MUTATION PROOFS (not run locally; CI only):
 *
 * - Drop the person condition of a descriptor, or of one of its groups ->
 *   "stay, and go" goes RED.
 * - Drop the `isNull` condition of the profile group of the notices -> the
 *   notice of a restricted account goes, RED.
 * - Move the condition after the LIMIT -> "takes no place in a batch" goes RED.
 * - Ask in a separate step that reads a failure as "nobody" -> "nothing is
 *   deleted" goes RED.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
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
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { runGenericPurgePass } from "../../src/modules/data-lifecycle/application/archive-purge-job";

const T1 = "b2463500-0000-4000-8000-00000000000a";
const T2 = "b2463500-0000-4000-8000-00000000000b";

/** Past every retention period used here. */
const OLD_DAYS = 4000;

const KEYS = [
  "newsletter.subscribers",
  "data_lifecycle.subject_requests",
  "data_lifecycle.erasure_notices"
] as const;

type Key = (typeof KEYS)[number];

const TABLES: Record<Key, string> = {
  "newsletter.subscribers": "awcms_newsletter_subscribers",
  "data_lifecycle.subject_requests": "awcms_subject_requests",
  "data_lifecycle.erasure_notices": "awcms_data_lifecycle_erasure_notices"
};

type Person = { userId: string; profileId: string; login: string };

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

function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

async function person(tenant: string): Promise<Person> {
  counter += 1;

  const admin = getAdminSql();
  const login = `p-${counter}@example.test`;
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
      VALUES (${tenant}, ${profileId}, ${login}, 'hash')
      RETURNING id
    `
  );
  const userId = await insertedId(
    await admin`
      INSERT INTO awcms_tenant_users (tenant_id, identity_id)
      VALUES (${tenant}, ${identityId}) RETURNING id
    `
  );

  return { userId, profileId, login };
}

/** One row of each pending and unsubscribed group of the subscribers. */
async function subscriber(
  tenant: string,
  address: string,
  status: "pending" | "unsubscribed" = "pending"
): Promise<string> {
  counter += 1;

  const at = daysAgo(OLD_DAYS);

  return insertedId(
    await getAdminSql()`
      INSERT INTO awcms_newsletter_subscribers
        (tenant_id, email, email_normalized, status, unsubscribe_token_hash,
         unsubscribed_at, created_at, updated_at)
      VALUES (${tenant}, ${address}, ${address.toLowerCase()}, ${status},
              ${`u-${counter}`}, ${status === "unsubscribed" ? at : null},
              ${at}, ${at})
      RETURNING id
    `
  );
}

async function disclosedRequest(tenant: string, who: Person): Promise<string> {
  const at = daysAgo(OLD_DAYS);

  return insertedId(
    await getAdminSql()`
      INSERT INTO awcms_subject_requests
        (tenant_id, subject_tenant_user_id, request_type, status, reason,
         requested_by, created_at)
      VALUES (${tenant}, ${who.userId}, 'export', 'disclosed',
              'Asked by letter.', ${staff.get(tenant)![0]}, ${at})
      RETURNING id
    `
  );
}

async function notice(
  tenant: string,
  who: Person,
  about: "profile" | "account"
): Promise<string> {
  const at = daysAgo(OLD_DAYS);

  return insertedId(
    await getAdminSql()`
      INSERT INTO awcms_data_lifecycle_erasure_notices
        (tenant_id, profile_id, tenant_user_id, episode_started_at,
         before_outcome, before_recorded_at, created_at)
      VALUES (${tenant}, ${about === "profile" ? who.profileId : null},
              ${about === "account" ? who.userId : null}, ${at},
              'no_address', ${at}, ${at})
      RETURNING id
    `
  );
}

/** Every kind of row about one person, by table. */
async function rowsOf(
  tenant: string,
  who: Person
): Promise<Record<Key, string[]>> {
  return {
    "newsletter.subscribers": [await subscriber(tenant, who.login)],
    "data_lifecycle.subject_requests": [await disclosedRequest(tenant, who)],
    "data_lifecycle.erasure_notices": [
      await notice(tenant, who, "profile"),
      await notice(tenant, who, "account")
    ]
  };
}

/** How many of the rows are left, per table. */
async function left(rows: Record<Key, string[]>): Promise<Record<Key, number>> {
  const found = {} as Record<Key, number>;

  for (const key of KEYS) {
    found[key] = 0;

    for (const id of rows[key]) {
      const present = (await getAdminSql().unsafe(
        `SELECT 1 FROM ${TABLES[key]} WHERE id = $1`,
        [id]
      )) as unknown[];

      found[key] += present.length;
    }
  }

  return found;
}

const KEPT: Record<Key, number> = {
  "newsletter.subscribers": 1,
  "data_lifecycle.subject_requests": 1,
  "data_lifecycle.erasure_notices": 2
};
const GONE: Record<Key, number> = {
  "newsletter.subscribers": 0,
  "data_lifecycle.subject_requests": 0,
  "data_lifecycle.erasure_notices": 0
};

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

async function lift(id: string): Promise<void> {
  await getAdminSql()`
    UPDATE awcms_processing_restrictions
    SET status = 'applied', decided_by = recorded_by, decided_at = now(),
        decision_reason = 'The request is complete.'
    WHERE id = ${id}
  `;
  await getAdminSql()`
    UPDATE awcms_processing_restrictions
    SET status = 'lifted', lifted_by = recorded_by, lifted_at = now(),
        lift_cause = 'person_ended', lift_reason = 'Ended by letter.'
    WHERE id = ${id}
  `;
}

/** The archive cursor is not the subject here, so the pass runs without it. */
async function purge(
  key: Key,
  tenant: string,
  batchLimit?: number
): Promise<number> {
  const found = listModules()
    .flatMap((module) => module.dataLifecycle ?? [])
    .find((descriptor) => descriptor.key === key)!;
  const result = await runGenericPurgePass(
    getWorkerRoleSql(),
    {
      ...found,
      archive: { archivable: false, rationale: "test" },
      batchLimit: batchLimit ?? found.batchLimit
    },
    tenant,
    daysAgo(found.defaultRetentionDays),
    "test-2463"
  );

  return result.count;
}

async function purgeAll(tenant: string): Promise<void> {
  for (const key of KEYS) await purge(key, tenant);
}

const suite = integrationEnabled ? describe : describe.skip;

suite("record purges and a restriction", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();

    for (const [tenant, code] of [
      [T1, "rp2463-a"],
      [T2, "rp2463-b"]
    ] as const) {
      await getAdminSql()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenant}, ${code}, ${code})
      `;
      staff.set(tenant, [
        (await person(tenant)).userId,
        (await person(tenant)).userId
      ]);
    }
  });

  test("the rows of a restricted person stay, and go once the restriction ends", async () => {
    if (!workerReady()) return;

    const held = await person(T1);
    const other = await person(T1);
    const abroad = await person(T2);
    const heldRows = await rowsOf(T1, held);
    const otherRows = await rowsOf(T1, other);
    const abroadRows = await rowsOf(T2, abroad);
    const request = await restrict(T1, held.profileId);

    await purgeAll(T1);
    await purgeAll(T2);

    expect(await left(heldRows)).toEqual(KEPT);
    expect(await left(otherRows)).toEqual(GONE);
    expect(await left(abroadRows)).toEqual(GONE);

    await lift(request);
    await purgeAll(T1);

    expect(await left(heldRows)).toEqual(GONE);
  });

  test("an unsubscribed address of a restricted person stays too", async () => {
    if (!workerReady()) return;

    const held = await person(T1);

    await subscriber(T1, held.login.toUpperCase(), "unsubscribed");

    const request = await restrict(T1, held.profileId);

    expect(await purge("newsletter.subscribers", T1)).toBe(0);

    await lift(request);

    expect(await purge("newsletter.subscribers", T1)).toBe(1);
  });

  test("a restricted person's older row takes no place in a batch", async () => {
    if (!workerReady()) return;

    const held = await person(T1);
    const other = await person(T1);
    const heldRows = await rowsOf(T1, held);
    const otherRows = await rowsOf(T1, other);

    await restrict(T1, held.profileId);

    for (const key of KEYS) {
      for (let row = 0; row < otherRows[key].length; row += 1) {
        expect(await purge(key, T1, 1), key).toBe(1);
      }
      expect(await purge(key, T1, 1), key).toBe(0);
    }

    expect(await left(heldRows)).toEqual(KEPT);
    expect(await left(otherRows)).toEqual(GONE);
  });

  test("nothing is deleted when the question cannot be answered", async () => {
    if (!workerReady()) return;

    const who = await person(T1);
    const rows = await rowsOf(T1, who);

    await getAdminSql()`
      REVOKE SELECT (tenant_id, profile_id, status)
      ON awcms_processing_restrictions FROM awcms_worker
    `;

    try {
      for (const key of KEYS) {
        await assertRejected(purge(key, T1), key);
        resetDatabaseCircuitBreakerForTests();
      }
    } finally {
      await getAdminSql()`
        GRANT SELECT (tenant_id, profile_id, status)
        ON awcms_processing_restrictions TO awcms_worker
      `;
    }

    expect(await left(rows)).toEqual(KEPT);
  });
});
