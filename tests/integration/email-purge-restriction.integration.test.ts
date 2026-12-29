/**
 * The purge of the email queue keeps the mail of a person whose processing is
 * restricted, matched by address (Issue #2463, ADR-0203), against a real
 * PostgreSQL, on the role the job runs as in production (`awcms_worker`) and
 * with two tenants.
 *
 * MUTATION PROOFS each test is written against (not run locally; CI only):
 *
 * - Drop either address condition of a DELETE -> "stays, and goes afterwards"
 *   goes RED for that source of address.
 * - Move a condition after the LIMIT -> "takes no place in a batch" goes RED.
 * - Ask in a separate step that reads a failure as "nobody" -> "nothing is
 *   deleted when the question cannot be answered" goes RED.
 * - Drop the restrictive policy of sql/1280 -> "the worker sees email
 *   identifiers only" goes RED.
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
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { legalHoldGuardPortAdapter } from "../../src/modules/data-lifecycle/application/legal-hold-guard-port-adapter";
import { purgeEmailQueue } from "../../src/modules/email/application/email-queue-purge";

const T1 = "b2463100-0000-4000-8000-00000000000a";
const T2 = "b2463100-0000-4000-8000-00000000000b";

/** Past the retention of messages and attempts. */
const OLD_DAYS = 400;

type Person = { profileId: string; login: string };
type Mail = { message: string; attempt: string };

let counter = 0;
const staff = new Map<string, string>();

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

async function profile(tenant: string): Promise<string> {
  counter += 1;

  return insertedId(
    await getAdminSql()`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${tenant}, 'person', ${`Person ${counter}`}) RETURNING id
    `
  );
}

/** A person with a login, stored with capitals to prove the comparison. */
async function person(
  tenant: string,
  login?: string
): Promise<Person & { userId: string }> {
  const admin = getAdminSql();
  const profileId = await profile(tenant);
  const address = login ?? `Login-${counter}@Example.test`;
  const identityId = await insertedId(
    await admin`
      INSERT INTO awcms_identities
        (tenant_id, profile_id, login_identifier, password_hash)
      VALUES (${tenant}, ${profileId}, ${address}, 'hash')
      RETURNING id
    `
  );
  const userId = await insertedId(
    await admin`
      INSERT INTO awcms_tenant_users (tenant_id, identity_id)
      VALUES (${tenant}, ${identityId}) RETURNING id
    `
  );

  return { profileId, login: address.toLowerCase(), userId };
}

async function identifier(
  tenant: string,
  profileId: string,
  type: string,
  value: string
): Promise<void> {
  counter += 1;

  await getAdminSql()`
    INSERT INTO awcms_profile_identifiers
      (tenant_id, profile_id, identifier_type, normalized_value, value_hash,
       masked_value)
    VALUES (${tenant}, ${profileId}, ${type}, ${value}, ${`h-${counter}`},
            '***')
  `;
}

/** One ended, old message to `address` with one attempt. */
async function oldMail(
  tenant: string,
  address: string,
  days: number = OLD_DAYS
): Promise<Mail> {
  const admin = getAdminSql();
  const at = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const message = await insertedId(
    await admin`
      INSERT INTO awcms_email_messages
        (tenant_id, category, to_address, to_address_hash, to_address_masked,
         subject, status, created_at, updated_at)
      VALUES (${tenant}, 'test.notice', ${address}, 'hash', '***', 'Subject',
              'sent', ${at}, ${at})
      RETURNING id
    `
  );
  const attempt = await insertedId(
    await admin`
      INSERT INTO awcms_email_delivery_attempts
        (tenant_id, message_id, attempt_no, outcome, attempted_at)
      VALUES (${tenant}, ${message}, 1, 'success', ${at})
      RETURNING id
    `
  );

  return { message, attempt };
}

/** How many of the two rows of `mail` still exist. */
async function remaining(mail: Mail): Promise<number> {
  const rows = (await getAdminSql()`
    SELECT
      (SELECT count(*) FROM awcms_email_messages WHERE id = ${mail.message})::int
      + (SELECT count(*) FROM awcms_email_delivery_attempts
         WHERE id = ${mail.attempt})::int AS total
  `) as { total: number }[];

  return rows[0]!.total;
}

async function restrict(tenant: string, profileId: string): Promise<string> {
  return insertedId(
    await getAdminSql()`
      INSERT INTO awcms_processing_restrictions
        (tenant_id, profile_id, received_at, request_note, recorded_by)
      VALUES (${tenant}, ${profileId}, now(), 'Asked by letter.',
              ${staff.get(tenant)!})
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

async function purge(tenant: string, batchLimit?: number): Promise<void> {
  await purgeEmailQueue(
    getWorkerRoleSql(),
    tenant,
    legalHoldGuardPortAdapter,
    batchLimit === undefined ? {} : { batchLimit }
  );
}

const suite = integrationEnabled ? describe : describe.skip;

suite("the email queue purge and a processing restriction", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();

    for (const [id, code] of [
      [T1, "mail2463-a"],
      [T2, "mail2463-b"]
    ] as const) {
      await getAdminSql()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${id}, ${code}, ${code})
      `;
      staff.set(id, (await person(id)).userId);
    }
  });

  test("mail to a login or email identifier stays, and goes afterwards", async () => {
    if (!workerReady()) return;

    const restricted = await person(T1);
    const contact = await profile(T1);
    await identifier(T1, restricted.profileId, "email", "second@example.test");
    // A person without an account has identifiers only.
    await identifier(T1, contact, "email", "contact@example.test");

    const byLogin = await oldMail(T1, restricted.login);
    const byIdentifier = await oldMail(T1, "second@example.test");
    const byContact = await oldMail(T1, "contact@example.test");
    const others = await oldMail(T1, (await person(T1)).login);
    // The same address in another tenant is another person's.
    const elsewhere = await oldMail(T2, "second@example.test");

    const request = await restrict(T1, restricted.profileId);
    await restrict(T1, contact);

    // A request that waits for a decision already counts.
    await purge(T1);
    await purge(T2);

    expect(await remaining(byLogin)).toBe(2);
    expect(await remaining(byIdentifier)).toBe(2);
    expect(await remaining(byContact)).toBe(2);
    expect(await remaining(others)).toBe(0);
    expect(await remaining(elsewhere)).toBe(0);

    await apply(request);
    await purge(T1);

    expect(await remaining(byLogin)).toBe(2);
    expect(await remaining(byIdentifier)).toBe(2);

    await lift(request);
    await purge(T1);

    expect(await remaining(byLogin)).toBe(0);
    expect(await remaining(byIdentifier)).toBe(0);
    expect(await remaining(byContact)).toBe(2);
  });

  test("an erased address holds nothing", async () => {
    if (!workerReady()) return;

    const who = await person(T1);
    await identifier(T1, who.profileId, "email", "[erased]");
    const mail = await oldMail(T1, "[erased]");

    await restrict(T1, who.profileId);
    await purge(T1);

    expect(await remaining(mail)).toBe(0);
  });

  test("a restricted person takes no place in a batch", async () => {
    if (!workerReady()) return;

    const restricted = await person(T1);
    // The oldest rows are the restricted person's.
    const kept = await oldMail(T1, restricted.login, OLD_DAYS + 10);
    const others = await oldMail(T1, (await person(T1)).login);

    await restrict(T1, restricted.profileId);
    await purge(T1, 1);

    expect(await remaining(kept)).toBe(2);
    expect(await remaining(others)).toBe(0);
  });

  test("nothing is deleted when the question cannot be answered", async () => {
    if (!workerReady()) return;

    const mail = await oldMail(T1, (await person(T1)).login);
    const admin = getAdminSql();
    const columns =
      "(tenant_id, profile_id, identifier_type, normalized_value)";

    await admin.unsafe(
      `REVOKE SELECT ${columns} ON awcms_profile_identifiers FROM awcms_worker`
    );

    try {
      await assertRejected(purge(T1), "purgeEmailQueue");

      expect(await remaining(mail)).toBe(2);
    } finally {
      await admin.unsafe(
        `GRANT SELECT ${columns} ON awcms_profile_identifiers TO awcms_worker`
      );
    }
  });

  test("the worker sees email identifiers only", async () => {
    if (!workerReady()) return;

    const who = await person(T1);
    await identifier(T1, who.profileId, "email", "seen@example.test");
    await identifier(T1, who.profileId, "phone", "+10000000000");
    await identifier(T1, who.profileId, "national_id", "synthetic-id-1");

    const seen = await withTenantOrThrow(
      getWorkerRoleSql(),
      T1,
      async (tx) =>
        (await tx`
          SELECT identifier_type FROM awcms_profile_identifiers
        `) as { identifier_type: string }[],
      { workClass: "maintenance" }
    );

    expect(seen.map((row) => row.identifier_type)).toEqual(["email"]);
  });
});
