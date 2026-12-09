/**
 * A subject-access export must not hand a person somebody ELSE's data
 * (ADR-0094, Issue #1845, contract 4.23.0) — against a real PostgreSQL.
 *
 * The export used to read every column of every row that named the person in ANY
 * of its subject columns, including the ACTOR stamps (`created_by`,
 * `invited_by_tenant_user_id`, `reviewed_by_tenant_user_id`...). So the export
 * of a staff member carried the name and address of the colleague they had
 * invited, the applicant whose registration they had reviewed and the supplier
 * profile they had created: third parties' data, disclosed to somebody with no
 * claim on it.
 *
 * Since 4.23.0 a row that matches ONLY through an `actor` column is exported as
 * METADATA (its id, the matched stamp, its timestamps, and what the descriptor
 * lists in `actorRowColumns`) in `actorStampedRows`, never in `rows`. A row that
 * matches through a `subject` column keeps every column it always had.
 *
 * MUTATION PROOFS (run, not assumed) are listed in
 * `tests/subject-export-actor-rows.test.ts`.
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
import { listModules } from "../../src/modules";
import { buildSubjectPlan } from "../../src/modules/data-lifecycle/domain/subject-data-plan";
import { collectSubjectDataDescriptors } from "../../src/modules/data-lifecycle/domain/subject-data-registry";
import {
  loadColumnTypes,
  readSubjectExport,
  readSubjectRowsByIds,
  type SubjectTableExport
} from "../../src/modules/data-lifecycle/application/subject-data-executor";
import { resolveSubject } from "../../src/modules/data-lifecycle/application/subject-request-service";

const TENANT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const STAFF = "a0000000-0000-4000-8000-000000000001";
const OTHER = "a0000000-0000-4000-8000-000000000002";

// Strings that belong to PEOPLE OTHER THAN the staff member. None may appear
// anywhere in the staff member's export.
const THIRD_PARTY = [
  "colleague-sent@example.test",
  "Colleague Sent",
  "applicant@example.test",
  "An Applicant",
  "Supplier Incorporated",
  "Supplier Inc"
];

let supplierProfileId = "";
let sentInvitationId = "";
let acceptedInvitationId = "";
let reviewedRegistrationId = "";

async function seed(): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${TENANT_A}, 'ar-tenant-a', 'AR Tenant A')
  `;

  for (const user of [
    { id: STAFF, label: "staff" },
    { id: OTHER, label: "other" }
  ]) {
    const profile = (await admin`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${TENANT_A}, 'person', ${`Display ${user.label}`})
      RETURNING id
    `) as { id: string }[];
    const identity = (await admin`
      INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
      VALUES (${TENANT_A}, ${profile[0]!.id}, ${`${user.label}@example.test`}, 'hash')
      RETURNING id
    `) as { id: string }[];
    await admin`
      INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
      VALUES (${user.id}, ${TENANT_A}, ${identity[0]!.id})
    `;
  }

  // A supplier profile the staff member created and last edited.
  const supplier = (await admin`
    INSERT INTO awcms_profiles
      (tenant_id, profile_type, display_name, legal_name, created_by, updated_by)
    VALUES (${TENANT_A}, 'organization', 'Supplier Inc', 'Supplier Incorporated',
            ${STAFF}, ${STAFF})
    RETURNING id
  `) as { id: string }[];
  supplierProfileId = supplier[0]!.id;

  // An invitation the staff member SENT, and one they ACCEPTED (their own).
  const sent = (await admin`
    INSERT INTO awcms_invitations
      (tenant_id, login_identifier, display_name, token_hash, status,
       invited_by_tenant_user_id, expires_at)
    VALUES (${TENANT_A}, 'colleague-sent@example.test', 'Colleague Sent', 'hash-sent',
            'pending', ${STAFF}, now() + interval '7 days')
    RETURNING id
  `) as { id: string }[];
  sentInvitationId = sent[0]!.id;

  const accepted = (await admin`
    INSERT INTO awcms_invitations
      (tenant_id, login_identifier, display_name, token_hash, status,
       invited_by_tenant_user_id, expires_at, accepted_at, accepted_tenant_user_id)
    VALUES (${TENANT_A}, 'staff@example.test', 'Staff Own Name', 'hash-own',
            'accepted', ${OTHER}, now() + interval '7 days', now(), ${STAFF})
    RETURNING id
  `) as { id: string }[];
  acceptedInvitationId = accepted[0]!.id;

  // A registration request the staff member REVIEWED.
  const registration = (await admin`
    INSERT INTO awcms_registration_requests
      (tenant_id, login_identifier, display_name, reviewed_by_tenant_user_id)
    VALUES (${TENANT_A}, 'applicant@example.test', 'An Applicant', ${STAFF})
    RETURNING id
  `) as { id: string }[];
  reviewedRegistrationId = registration[0]!.id;
}

async function exportFor(
  tenantUserId: string,
  rowLimit?: number
): Promise<SubjectTableExport[]> {
  return withTenantOrThrow(getRuntimeSql(), TENANT_A, async (tx) => {
    const resolution = await resolveSubject(tx, TENANT_A, tenantUserId);
    if (!resolution.resolved) throw new Error("subject did not resolve");
    const plan = buildSubjectPlan(
      collectSubjectDataDescriptors(listModules()),
      resolution.subject
    );
    const columnTypes = await loadColumnTypes(
      tx,
      plan.exportEntries.map((entry) => entry.tableName)
    );

    return readSubjectExport(
      tx,
      TENANT_A,
      plan,
      columnTypes,
      rowLimit === undefined ? {} : { rowLimit }
    );
  });
}

function table(tables: SubjectTableExport[], tableName: string) {
  const found = tables.find((candidate) => candidate.tableName === tableName);
  if (!found) throw new Error(`no ${tableName} in the export`);
  return found;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("subject export — actor-stamped rows are metadata only (#1845)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    await seed();
  });

  test("a staff member's export carries NO string that belongs to a third party", async () => {
    const serialised = JSON.stringify(await exportFor(STAFF));

    for (const needle of THIRD_PARTY) {
      expect(serialised).not.toContain(needle);
    }
  });

  test("the invitation the staff member SENT is metadata only; the one they ACCEPTED is whole", async () => {
    const invitations = table(await exportFor(STAFF), "awcms_invitations");

    const own = invitations.rows.find((row) => row.id === acceptedInvitationId);
    expect(own?.login_identifier).toBe("staff@example.test");
    expect(own?.display_name).toBe("Staff Own Name");
    expect(own).not.toHaveProperty("token_hash");

    // The sent one is not in `rows` at all.
    expect(invitations.rows.some((row) => row.id === sentInvitationId)).toBe(
      false
    );
    const sent = invitations.actorStampedRows.find(
      (row) => row.id === sentInvitationId
    );
    expect(sent).toBeDefined();
    expect(Object.keys(sent!)).not.toContain("login_identifier");
    expect(Object.keys(sent!)).not.toContain("display_name");
    expect(Object.keys(sent!)).not.toContain("token_hash");
    expect(sent!.invited_by_tenant_user_id).toBe(STAFF);
  });

  test("the registration request the staff member REVIEWED is metadata only", async () => {
    const registrations = table(
      await exportFor(STAFF),
      "awcms_registration_requests"
    );

    expect(registrations.rows).toEqual([]);
    const reviewed = registrations.actorStampedRows.find(
      (row) => row.id === reviewedRegistrationId
    );
    expect(reviewed).toBeDefined();
    expect(Object.keys(reviewed!)).not.toContain("login_identifier");
    expect(Object.keys(reviewed!)).not.toContain("display_name");
  });

  test("a profile that is not the subject's is its id and type only; the subject's own profile is whole", async () => {
    const profiles = table(await exportFor(STAFF), "awcms_profiles");

    const own = profiles.rows.filter((row) => row.id !== supplierProfileId);
    expect(own).toHaveLength(1);
    expect(own[0]?.display_name).toBe("Display staff");

    expect(profiles.rows.some((row) => row.id === supplierProfileId)).toBe(
      false
    );
    const supplier = profiles.actorStampedRows.find(
      (row) => row.id === supplierProfileId
    );
    expect(supplier).toBeDefined();
    expect(supplier!.profile_type).toBe("organization");
    expect(Object.keys(supplier!).sort()).not.toContain("display_name");
    expect(Object.keys(supplier!)).not.toContain("legal_name");
  });

  test("a machine credential the staff member CREATED for another account is metadata: id, name, instants; no secret, no scope (F-4)", async () => {
    const admin = getAdminSql();
    const created = (await admin`
      INSERT INTO awcms_machine_credentials
        (tenant_id, tenant_user_id, name, token_hash, allowed_permission_keys,
         expires_at, created_by_tenant_user_id)
      VALUES (${TENANT_A}, ${OTHER}, 'ci-deploy-key',
              ${`mc-sha256:${"a".repeat(64)}`},
              ARRAY['identity_access.users.read'], now() + interval '30 days', ${STAFF})
      RETURNING id
    `) as { id: string }[];
    const issuedToStaff = (await admin`
      INSERT INTO awcms_machine_credentials
        (tenant_id, tenant_user_id, name, token_hash, allowed_permission_keys,
         expires_at, created_by_tenant_user_id)
      VALUES (${TENANT_A}, ${STAFF}, 'staff-own-key',
              ${`mc-sha256:${"b".repeat(64)}`},
              ARRAY['identity_access.users.read'], now() + interval '30 days', ${OTHER})
      RETURNING id
    `) as { id: string }[];

    const credentials = table(
      await exportFor(STAFF),
      "awcms_machine_credentials"
    );
    const stamped = credentials.actorStampedRows.find(
      (row) => row.id === created[0]!.id
    );

    expect(stamped).toBeDefined();
    expect(stamped!.name).toBe("ci-deploy-key");
    expect(stamped!.created_at).toBeDefined();
    expect(stamped!.expires_at).toBeDefined();
    expect(stamped!.created_by_tenant_user_id).toBe(STAFF);
    for (const forbidden of [
      "token_hash",
      "allowed_permission_keys",
      "allowed_write_actions",
      "allowed_ip_cidrs",
      "tenant_user_id"
    ]) {
      expect(Object.keys(stamped!), forbidden).not.toContain(forbidden);
    }
    // Not in `rows`: it is the other account's credential, only stamped by staff.
    expect(credentials.rows.some((row) => row.id === created[0]!.id)).toBe(
      false
    );
    // The credential issued TO the staff member is theirs: whole, minus the hash.
    const own = credentials.rows.find((row) => row.id === issuedToStaff[0]!.id);

    expect(own?.name).toBe("staff-own-key");
    expect(own).not.toHaveProperty("token_hash");
    // No secret in what the subject sees of the credentials they only CREATED
    // (the credential issued to them is theirs, minus the hash, and may name its
    // own scope).
    expect(JSON.stringify(credentials.actorStampedRows)).not.toContain(
      "mc-sha256"
    );
    expect(JSON.stringify(credentials.actorStampedRows)).not.toContain(
      "identity_access.users"
    );
    expect(JSON.stringify(credentials)).not.toContain("mc-sha256");
  });

  test("a row naming the person as BOTH subject and actor appears once, whole", async () => {
    const admin = getAdminSql();
    // The staff member accepted an invitation they sent themselves.
    const both = (await admin`
      INSERT INTO awcms_invitations
        (tenant_id, login_identifier, display_name, token_hash, status,
         invited_by_tenant_user_id, expires_at, accepted_at, accepted_tenant_user_id)
      VALUES (${TENANT_A}, 'self@example.test', 'Self Invited', 'hash-both',
              'accepted', ${STAFF}, now() + interval '7 days', now(), ${STAFF})
      RETURNING id
    `) as { id: string }[];

    const invitations = table(await exportFor(STAFF), "awcms_invitations");

    expect(
      invitations.rows.filter((row) => row.id === both[0]!.id)
    ).toHaveLength(1);
    expect(
      invitations.actorStampedRows.some((row) => row.id === both[0]!.id)
    ).toBe(false);
  });

  test("a NULL subject column does not hide an actor-only row (IS DISTINCT FROM, not <>)", async () => {
    // The sent invitation has `accepted_tenant_user_id IS NULL`. A negation
    // written `accepted_tenant_user_id <> $x` is NULL for it and drops the row
    // from the actor-only read, so the export would silently omit what the
    // person did.
    const invitations = table(await exportFor(STAFF), "awcms_invitations");

    expect(
      invitations.actorStampedRows.some((row) => row.id === sentInvitationId)
    ).toBe(true);
  });

  test("a DATE column of somebody else's row does not ride along in an actor-only row (review of #1855)", async () => {
    const admin = getAdminSql();
    // An employment of ANOTHER person whose replaced login was the staff
    // member's: reached only through `last_tenant_user_id` (an actor column).
    const profile = (await admin`
      SELECT i.profile_id AS id FROM awcms_tenant_users tu
      JOIN awcms_identities i ON i.id = tu.identity_id
      WHERE tu.id = ${OTHER}
    `) as { id: string }[];
    await admin`
      INSERT INTO awcms_hr_employments
        (tenant_id, profile_id, employee_no, hired_on, terminated_on,
         tenant_user_id, last_tenant_user_id)
      VALUES (${TENANT_A}, ${profile[0]!.id}, 'EMP-OTHER-77', '2020-02-03',
              '2024-05-06', ${OTHER}, ${STAFF})
    `;

    const employments = table(await exportFor(STAFF), "awcms_hr_employments");
    const serialised = JSON.stringify(employments);

    expect(employments.actorStampedRows).toHaveLength(1);
    expect(Object.keys(employments.actorStampedRows[0]!)).not.toContain(
      "hired_on"
    );
    expect(Object.keys(employments.actorStampedRows[0]!)).not.toContain(
      "terminated_on"
    );
    expect(serialised).not.toContain("EMP-OTHER-77");
    expect(serialised).not.toContain("2020-02-03");
  });

  test("the row cap covers the actor-only read too and is reported", async () => {
    const admin = getAdminSql();
    for (let i = 0; i < 3; i += 1) {
      await admin`
        INSERT INTO awcms_registration_requests
          (tenant_id, login_identifier, display_name, reviewed_by_tenant_user_id)
        VALUES (${TENANT_A}, ${`more-${i}@example.test`}, 'More', ${STAFF})
      `;
    }

    const registrations = table(
      await exportFor(STAFF, 2),
      "awcms_registration_requests"
    );

    expect(registrations.truncated).toBe(true);
    expect(registrations.actorStampedRows.length).toBeLessThanOrEqual(2);
  });

  test("the replay by id returns metadata for an actor-stamped id, never the whole row", async () => {
    const rows = await withTenantOrThrow(
      getRuntimeSql(),
      TENANT_A,
      async (tx) => {
        const resolution = await resolveSubject(tx, TENANT_A, STAFF);
        if (!resolution.resolved) throw new Error("subject did not resolve");
        const plan = buildSubjectPlan(
          collectSubjectDataDescriptors(listModules()),
          resolution.subject
        );
        const entry = plan.exportEntries.find(
          (candidate) => candidate.tableName === "awcms_invitations"
        )!;

        return readSubjectRowsByIds(
          tx,
          TENANT_A,
          entry,
          await loadColumnTypes(tx, [entry.tableName]),
          [sentInvitationId, acceptedInvitationId]
        );
      }
    );

    // Only the accepted one, whole; the sent one comes back as metadata.
    expect(rows.rows.map((row) => row.id)).toEqual([acceptedInvitationId]);
    expect(rows.actorStampedRows.map((row) => row.id)).toEqual([
      sentInvitationId
    ]);
    expect(JSON.stringify(rows)).not.toContain("colleague-sent@example.test");
  });
});
