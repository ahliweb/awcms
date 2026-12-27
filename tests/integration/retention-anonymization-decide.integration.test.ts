/**
 * The CHECKER's half of the 90-day anonymisation sweep — Issue #1834, epic #1397
 * — through the REAL decide route (WORLD 2, see harness.ts): real setup, real
 * login, real session, real ABAC, real transaction, real executor.
 *
 * The sweep (`retention-anonymization-sweep.integration.test.ts`) only OPENS a
 * `pending_approval` request. What matters here is what happens when a person
 * decides it:
 *
 *   1. APPROVING executes ONLY the "Identitas & akun" class: the login address,
 *      the password hash, the person's names and ALL FIVE value columns of every
 *      profile identifier are gone; the `awcms_tenant_users` id is NOT rewritten
 *      (audit and decision logs join on it); the session is deleted; and another
 *      module's table about the same person (a comment) is LEFT ALONE, because
 *      its own retention class decides it.
 *   2. A person's own `full`-scope request still erases the comment too (the
 *      scope narrows the sweep, it does not change ADR-0094).
 *   3. An approval of a proposal that is NO LONGER DUE (reactivated, legal hold,
 *      the last administrator) is refused with 409 and WRITES NOTHING: the
 *      request is still pending and the person is intact.
 *   4. REJECTING needs no re-check, erases nothing and closes the request.
 *
 * MUTATION PROOFS (run, not assumed):
 *
 * - Make `descriptorsForScope` return the full list for `account_class` → test 1
 *   goes RED on "the comment is left alone".
 * - Disable the `isStillDueForRetentionAnonymization` block of decide.ts (`false &&`)
 *   → the three "no longer due" tests go RED (the person is erased).
 * - Revert `IS DISTINCT FROM` to `<>` in `claimPendingErasure` → test 1 goes RED
 *   (a NULL maker can never be decided, the claim answers `not_pending`), and three
 *   more go RED with it.
 *
 * Skipped unless DATABASE_URL is set AND the handler database is migrated
 * (harness.ts §Gating + ensureHandlerDatabaseReady()).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import { accountToldHoursAgo } from "./account-erasure-notice-fixture";
import {
  createCookieJar,
  ensureHandlerDatabaseReady,
  getHandlerAdminSql,
  getHandlerDatabaseClient,
  integrationEnabled,
  invoke,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import {
  generateSessionToken,
  hashSessionToken
} from "../../src/lib/auth/session-token";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { ANONYMIZED_TEXT } from "../../src/modules/data-lifecycle/application/subject-data-executor";

import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as decideRoute } from "../../src/pages/api/v1/data-lifecycle/subject-requests/[id]/decide";

const OWNER_PASSWORD = "integration-test-owner-password";

type Bootstrap = { tenantId: string; token: string; tenantUserId: string };

async function bootstrap(): Promise<Bootstrap> {
  const loginIdentifier = "owner@example.com";

  const setup = await invoke<{ data: { tenantId: string } }>(setupInitialize, {
    method: "POST",
    path: "/api/v1/setup/initialize",
    headers: { "content-type": "application/json" },
    body: {
      tenantName: "Acme",
      tenantCode: "acme",
      officeCode: "hq",
      officeName: "HQ",
      ownerLoginIdentifier: loginIdentifier,
      ownerPassword: OWNER_PASSWORD,
      ownerDisplayName: "Owner"
    }
  });
  expect(setup.status).toBe(200);
  const tenantId = setup.body.data.tenantId;

  const login = await invoke<{ data: { token: string } }>(authLogin, {
    method: "POST",
    path: "/api/v1/auth/login",
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": tenantId
    },
    body: { loginIdentifier, password: OWNER_PASSWORD },
    cookies: createCookieJar()
  });
  expect(login.status).toBe(200);

  const rows = (await getHandlerAdminSql()`
    SELECT tu.id FROM awcms_tenant_users tu
    JOIN awcms_identities i ON i.id = tu.identity_id
    WHERE tu.tenant_id = ${tenantId} AND i.login_identifier = ${loginIdentifier}
  `) as { id: string }[];

  return { tenantId, token: login.body.data.token, tenantUserId: rows[0]!.id };
}

/**
 * The CHECKER: holds `data_lifecycle.subject_erasure.approve` and nothing else.
 * Not the setup owner, who holds both halves of the maker/checker pair and is
 * refused by the SoD rule (`SOD_CONFLICT`), which is the point of the pair.
 */
async function seedChecker(
  tenantId: string,
  label = "checker"
): Promise<Bootstrap> {
  const sql = getHandlerAdminSql();
  const profile = (await sql`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${label}) RETURNING id
  `) as { id: string }[];
  const identity = (await sql`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`${label}@example.com`}, 'x') RETURNING id
  `) as { id: string }[];
  const user = (await sql`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];
  const token = generateSessionToken();

  await sql`
    INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
    VALUES (${tenantId}, ${identity[0]!.id}, ${hashSessionToken(token)}, now() + interval '8 hours')
  `;

  const role = (await sql`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${tenantId}, ${`retention-${label}`}, 'Retention checker') RETURNING id
  `) as { id: string }[];
  const permission = (await sql`
    SELECT id FROM awcms_permissions
    WHERE module_key = 'data_lifecycle' AND activity_code = 'subject_erasure' AND action = 'approve'
  `) as { id: string }[];

  await sql`
    INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
    VALUES (${tenantId}, ${role[0]!.id}, ${permission[0]!.id})
  `;

  await withTenantOrThrow(getHandlerDatabaseClient(), tenantId, (tx) =>
    grantRolePolicy(tx, tenantId, {
      tenantUserId: user[0]!.id,
      roleId: role[0]!.id,
      grantedByTenantUserId: null,
      reason: "retention checker fixture"
    })
  );

  return { tenantId, token, tenantUserId: user[0]!.id };
}

type Subject = {
  tenantUserId: string;
  identityId: string;
  profileId: string;
  loginIdentifier: string;
  displayName: string;
};

/** A person deactivated `days` ago, with every kind of record the class holds, plus a comment from another module. */
async function seedSubject(
  tenantId: string,
  label: string,
  days: number
): Promise<Subject> {
  const admin = getHandlerAdminSql();
  const loginIdentifier = `${label}@example.test`;
  const displayName = `Name of ${label}`;

  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name, legal_name)
    VALUES (${tenantId}, 'person', ${displayName}, ${`Legal ${label}`})
    RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${loginIdentifier}, 'argon-hash-of-subject')
    RETURNING id
  `) as { id: string }[];
  const user = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id, public_byline_name)
    VALUES (${tenantId}, ${identity[0]!.id}, ${`Byline ${label}`})
    RETURNING id
  `) as { id: string }[];

  // An e-mail identifier (plaintext columns only) and a national id (all five
  // value columns, including the ciphertext and the keyed hash of ADR-0182).
  await admin`
    INSERT INTO awcms_profile_identifiers
      (tenant_id, profile_id, identifier_type, normalized_value, value_hash, masked_value)
    VALUES (${tenantId}, ${profile[0]!.id}, 'email', ${loginIdentifier},
            ${`hash-email-${label}`}, 'p***@e***')
  `;
  await admin`
    INSERT INTO awcms_profile_identifiers
      (tenant_id, profile_id, identifier_type, normalized_value, value_hash, masked_value,
       value_encrypted, value_hash_keyed)
    VALUES (${tenantId}, ${profile[0]!.id}, 'national_id', '3201010101010001',
            ${`hash-nik-${label}`}, '3201********0001',
            'v2:k1:AAAA:BBBB:CCCC', ${`k1:${new Bun.CryptoHasher("sha256").update(label).digest("hex")}`})
  `;

  await admin`
    INSERT INTO awcms_sessions (tenant_id, identity_id, token_hash, expires_at)
    VALUES (${tenantId}, ${identity[0]!.id}, ${`sess-${label}`}, now() + interval '1 day')
  `;

  const thread = (await admin`
    INSERT INTO awcms_comments_threads (tenant_id, resource_type, resource_id, locale, url)
    VALUES (${tenantId}, 'blog_post', ${crypto.randomUUID()}, 'en', 'https://example.test/p')
    RETURNING id
  `) as { id: string }[];
  await admin`
    INSERT INTO awcms_comments_comments
      (tenant_id, thread_id, body_text, author_kind, author_user_id, author_display_name,
       author_email_masked, status)
    VALUES (${tenantId}, ${thread[0]!.id}, 'a published thought', 'registered', ${user[0]!.id},
            ${displayName}, 'p***@e***', 'approved')
  `;

  // Deactivate and back-date the clock the way only a superuser can (the
  // trigger would stamp "now"); the CHECK stays in force.
  await admin.begin(async (tx) => {
    await tx.unsafe("SET LOCAL session_replication_role = replica");
    await tx`
      UPDATE awcms_tenant_users
      SET status = 'inactive', deactivated_at = now() - make_interval(days => ${days}::int)
      WHERE id = ${user[0]!.id}
    `;
  });

  return {
    tenantUserId: user[0]!.id,
    identityId: identity[0]!.id,
    profileId: profile[0]!.id,
    loginIdentifier,
    displayName
  };
}

/** What the sweep opens: pending, no maker, account-class scope. */
async function openProposal(
  tenantId: string,
  subject: Subject
): Promise<string> {
  const rows = (await getHandlerAdminSql()`
    INSERT INTO awcms_subject_requests
      (tenant_id, subject_tenant_user_id, request_type, status, reason, origin, scope)
    VALUES (${tenantId}, ${subject.tenantUserId}, 'erasure', 'pending_approval',
            'Retention policy proposal', 'retention_sweep', 'account_class')
    RETURNING id
  `) as { id: string }[];

  // The person was told in time (Issue #2405).
  await accountToldHoursAgo(getHandlerAdminSql(), subject.tenantUserId);

  return rows[0]!.id;
}

function decide(
  owner: Bootstrap,
  requestId: string,
  decision: "approve" | "reject"
) {
  return invoke<{
    data?: {
      request: { status: string; origin: string; scope: string };
      erasedTables: { tableName: string; rowsAffected: number }[];
      skippedColumns: string[];
    };
    error?: { code: string };
  }>(decideRoute, {
    method: "POST",
    path: `/api/v1/data-lifecycle/subject-requests/${requestId}/decide`,
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": owner.tenantId,
      authorization: `Bearer ${owner.token}`,
      "idempotency-key": crypto.randomUUID()
    },
    params: { id: requestId },
    body: { decision, reason: "Decided by the integration test checker." }
  });
}

type Stamped = {
  supplierProfileId: string;
  invitationId: string;
  acceptedInvitationId: string;
  registrationId: string;
  emailId: string;
};

/**
 * Rows that merely carry the subject's id as an ACTOR stamp, which belong to
 * other people and must survive the subject's erasure intact (Issue #1834):
 * a supplier profile the subject created and last edited (with an identifier the
 * subject soft-deleted), an invitation the subject SENT to a new colleague, a
 * registration request the subject REVIEWED, and a message the subject sent. Plus
 * ONE invitation the subject ACCEPTED, the positive control that the erasure
 * still reaches rows that really are the subject's.
 */
async function seedStamped(
  tenantId: string,
  subject: Subject
): Promise<Stamped> {
  const admin = getHandlerAdminSql();
  const supplier = (await admin`
    INSERT INTO awcms_profiles
      (tenant_id, profile_type, display_name, legal_name, created_by, updated_by)
    VALUES (${tenantId}, 'organization', 'Supplier Inc', 'Supplier Incorporated',
            ${subject.tenantUserId}, ${subject.tenantUserId})
    RETURNING id
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_profile_identifiers
      (tenant_id, profile_id, identifier_type, normalized_value, value_hash, masked_value,
       deleted_at, deleted_by)
    VALUES (${tenantId}, ${supplier[0]!.id}, 'email', 'sales@supplier.test',
            'hash-supplier-email', 's***@s***', now(), ${subject.tenantUserId})
  `;

  const invitation = (await admin`
    INSERT INTO awcms_invitations
      (tenant_id, login_identifier, display_name, token_hash, invited_by_tenant_user_id, expires_at)
    VALUES (${tenantId}, 'colleague@example.test', 'New Colleague', 'invite-token-colleague',
            ${subject.tenantUserId}, now() + interval '7 days')
    RETURNING id
  `) as { id: string }[];

  const accepted = (await admin`
    INSERT INTO awcms_invitations
      (tenant_id, login_identifier, display_name, token_hash, invited_by_tenant_user_id,
       expires_at, status, accepted_at, accepted_tenant_user_id)
    VALUES (${tenantId}, ${subject.loginIdentifier}, ${subject.displayName}, 'invite-token-own',
            ${subject.tenantUserId}, now() + interval '7 days', 'accepted', now(),
            ${subject.tenantUserId})
    RETURNING id
  `) as { id: string }[];

  const registration = (await admin`
    INSERT INTO awcms_registration_requests
      (tenant_id, login_identifier, display_name, reviewed_by_tenant_user_id)
    VALUES (${tenantId}, 'applicant@example.test', 'An Applicant', ${subject.tenantUserId})
    RETURNING id
  `) as { id: string }[];

  const email = (await admin`
    INSERT INTO awcms_email_messages
      (tenant_id, category, to_address, to_address_hash, to_address_masked, subject, created_by)
    VALUES (${tenantId}, 'system.notice', 'recipient@example.test', 'hash-recipient',
            'r***@e***', 'Hello', ${subject.tenantUserId})
    RETURNING id
  `) as { id: string }[];

  return {
    supplierProfileId: supplier[0]!.id,
    invitationId: invitation[0]!.id,
    acceptedInvitationId: accepted[0]!.id,
    registrationId: registration[0]!.id,
    emailId: email[0]!.id
  };
}

async function stampedSnapshot(stamped: Stamped): Promise<unknown> {
  const admin = getHandlerAdminSql();
  const rows = await Promise.all([
    admin`SELECT display_name, legal_name FROM awcms_profiles WHERE id = ${stamped.supplierProfileId}`,
    admin`SELECT normalized_value, value_hash, masked_value, value_encrypted, value_hash_keyed
          FROM awcms_profile_identifiers WHERE profile_id = ${stamped.supplierProfileId}`,
    admin`SELECT login_identifier, display_name, token_hash FROM awcms_invitations WHERE id = ${stamped.invitationId}`,
    admin`SELECT login_identifier, display_name FROM awcms_registration_requests WHERE id = ${stamped.registrationId}`,
    admin`SELECT to_address, to_address_hash, variables FROM awcms_email_messages WHERE id = ${stamped.emailId}`
  ]);

  return rows.map((row) => [...row]);
}

async function acceptedInvitationLogin(stamped: Stamped): Promise<string> {
  const rows = (await getHandlerAdminSql()`
    SELECT login_identifier FROM awcms_invitations WHERE id = ${stamped.acceptedInvitationId}
  `) as { login_identifier: string }[];

  return rows[0]!.login_identifier;
}

type Snapshot = {
  loginIdentifier: string;
  passwordHash: string;
  displayName: string;
  legalName: string;
  byline: string | null;
  identifiers: {
    identifier_type: string;
    normalized_value: string;
    value_hash: string;
    masked_value: string;
    value_encrypted: string | null;
    value_hash_keyed: string | null;
  }[];
  sessions: number;
  commentAuthor: string | null;
  membershipExists: boolean;
};

async function snapshot(subject: Subject): Promise<Snapshot> {
  const admin = getHandlerAdminSql();
  const person = (await admin`
    SELECT i.login_identifier, i.password_hash, p.display_name, p.legal_name,
           tu.public_byline_name
    FROM awcms_tenant_users tu
    JOIN awcms_identities i ON i.id = tu.identity_id
    JOIN awcms_profiles p ON p.id = i.profile_id
    WHERE tu.id = ${subject.tenantUserId}
  `) as {
    login_identifier: string;
    password_hash: string;
    display_name: string;
    legal_name: string;
    public_byline_name: string | null;
  }[];
  const identifiers = (await admin`
    SELECT identifier_type, normalized_value, value_hash, masked_value,
           value_encrypted, value_hash_keyed
    FROM awcms_profile_identifiers WHERE profile_id = ${subject.profileId}
    ORDER BY identifier_type
  `) as Snapshot["identifiers"];
  const sessions = (await admin`
    SELECT count(*)::int AS n FROM awcms_sessions WHERE identity_id = ${subject.identityId}
  `) as { n: number }[];
  const comment = (await admin`
    SELECT author_display_name FROM awcms_comments_comments
    WHERE author_user_id = ${subject.tenantUserId}
  `) as { author_display_name: string | null }[];

  return {
    loginIdentifier: person[0]!.login_identifier,
    passwordHash: person[0]!.password_hash,
    displayName: person[0]!.display_name,
    legalName: person[0]!.legal_name,
    byline: person[0]!.public_byline_name,
    identifiers,
    sessions: sessions[0]!.n,
    commentAuthor: comment[0]?.author_display_name ?? null,
    membershipExists: person.length === 1
  };
}

async function requestStatus(requestId: string): Promise<string> {
  const rows = (await getHandlerAdminSql()`
    SELECT status FROM awcms_subject_requests WHERE id = ${requestId}
  `) as { status: string }[];

  return rows[0]!.status;
}

const suite = integrationEnabled ? describe : describe.skip;

let handlerReady = false;

function skipUnlessHandlerReady(): boolean {
  if (handlerReady) return false;
  console.warn(
    "[skip] handler database is not migrated — run 'bun run db:migrate' against DATABASE_URL. See ensureHandlerDatabaseReady()."
  );
  return true;
}

suite("approving a retention-sweep proposal (#1834)", () => {
  beforeAll(async () => {
    handlerReady = await ensureHandlerDatabaseReady();
  });

  afterAll(async () => {
    await teardownHandlerDatabase();
  });

  beforeEach(async () => {
    if (!handlerReady) return;
    await resetHandlerDatabase();
  });

  test("approval anonymises the identity and profile class only, never rewrites the membership id, and leaves another module's rows alone", async () => {
    if (skipUnlessHandlerReady()) return;

    const owner = await bootstrap();
    const checker = await seedChecker(owner.tenantId);
    const subject = await seedSubject(owner.tenantId, "leaver", 120);
    const requestId = await openProposal(owner.tenantId, subject);

    const before = await snapshot(subject);
    // NON-VACUOUS: the fixture really holds what the assertions below look for.
    expect(before.loginIdentifier).toBe(subject.loginIdentifier);
    expect(before.identifiers).toHaveLength(2);
    expect(before.sessions).toBe(1);
    expect(before.commentAuthor).toBe(subject.displayName);

    const result = await decide(checker, requestId, "approve");

    expect(result.status).toBe(200);
    expect(result.body.data!.request.status).toBe("completed");
    expect(result.body.data!.request.origin).toBe("retention_sweep");
    expect(result.body.data!.request.scope).toBe("account_class");
    expect(result.body.data!.skippedColumns).toEqual([]);

    const after = await snapshot(subject);

    // The account: address and credential.
    expect(after.loginIdentifier.startsWith(ANONYMIZED_TEXT)).toBe(true);
    expect(after.loginIdentifier).not.toContain("example.test");
    expect(after.passwordHash.startsWith(ANONYMIZED_TEXT)).toBe(true);
    expect(after.byline).toBe(ANONYMIZED_TEXT);

    // The profile: both names.
    expect(after.displayName).toBe(ANONYMIZED_TEXT);
    expect(after.legalName).toBe(ANONYMIZED_TEXT);

    // EVERY identifier, ALL FIVE value columns (ADR-0182 release N).
    expect(after.identifiers).toHaveLength(2);
    for (const identifier of after.identifiers) {
      expect(identifier.normalized_value.startsWith(ANONYMIZED_TEXT)).toBe(
        true
      );
      expect(identifier.value_hash.startsWith(ANONYMIZED_TEXT)).toBe(true);
      expect(identifier.masked_value).toBe(ANONYMIZED_TEXT);
    }
    const nationalId = after.identifiers.find(
      (identifier) => identifier.identifier_type === "national_id"
    )!;
    expect(nationalId.value_encrypted).toBe(ANONYMIZED_TEXT);
    expect(nationalId.value_hash_keyed!.startsWith(`${ANONYMIZED_TEXT}:`)).toBe(
      true
    );
    // Nothing of the original value survives in any column of any identifier.
    expect(JSON.stringify(after.identifiers)).not.toContain("3201010101010001");
    expect(JSON.stringify(after.identifiers)).not.toContain("AAAA");

    // The membership id is NOT rewritten, and the row still exists (audit and
    // decision logs join on it).
    expect(after.membershipExists).toBe(true);

    // A session is a credential of the account class: gone.
    expect(after.sessions).toBe(0);

    // SCOPE: the comment belongs to another class. It is untouched.
    expect(after.commentAuthor).toBe(subject.displayName);

    expect(await requestStatus(requestId)).toBe("completed");

    // The audit row says what KIND of request this was and what the approval
    // touched: a sweep proposal has no maker, so without these it would not say.
    const audit = (await getHandlerAdminSql()`
      SELECT attributes FROM awcms_audit_events
      WHERE tenant_id = ${owner.tenantId} AND action = 'subject_erasure.approved'
    `) as {
      attributes: {
        origin: string;
        scope: string;
        requestedBy: string | null;
        erasedTables: { tableName: string; rowsAffected: number }[];
      };
    }[];

    expect(audit).toHaveLength(1);
    expect(audit[0]!.attributes.origin).toBe("retention_sweep");
    expect(audit[0]!.attributes.scope).toBe("account_class");
    expect(audit[0]!.attributes.requestedBy).toBeNull();
    expect(
      audit[0]!.attributes.erasedTables.map((table) => table.tableName)
    ).toContain("awcms_identities");
    // The audit names tables and counts, never a value of any row.
    expect(JSON.stringify(audit[0]!.attributes)).not.toContain(
      subject.loginIdentifier
    );
  });

  test("a person's OWN request is still full scope: the same approval also detaches the comment", async () => {
    if (skipUnlessHandlerReady()) return;

    const owner = await bootstrap();
    const checker = await seedChecker(owner.tenantId);
    const subject = await seedSubject(owner.tenantId, "asked", 5);
    const maker = await seedSubject(owner.tenantId, "maker", 5);

    const rows = (await getHandlerAdminSql()`
      INSERT INTO awcms_subject_requests
        (tenant_id, subject_tenant_user_id, request_type, status, reason, requested_by)
      VALUES (${owner.tenantId}, ${subject.tenantUserId}, 'erasure', 'pending_approval',
              'asked to be forgotten', ${maker.tenantUserId})
      RETURNING id, origin, scope
    `) as { id: string; origin: string; scope: string }[];
    expect(rows[0]!.origin).toBe("manual");
    expect(rows[0]!.scope).toBe("full");

    const result = await decide(checker, rows[0]!.id, "approve");
    expect(result.status).toBe(200);

    const after = await snapshot(subject);
    expect(after.loginIdentifier.startsWith(ANONYMIZED_TEXT)).toBe(true);
    // The whole plan ran: the comment's author name is gone too.
    expect(after.commentAuthor).toBe(ANONYMIZED_TEXT);
  });

  test("a proposal for an account that was REACTIVATED is refused with 409, writes nothing, and stays pending", async () => {
    if (skipUnlessHandlerReady()) return;

    const owner = await bootstrap();
    const checker = await seedChecker(owner.tenantId);
    const subject = await seedSubject(owner.tenantId, "returned", 120);
    const requestId = await openProposal(owner.tenantId, subject);

    await getHandlerAdminSql()`
      UPDATE awcms_tenant_users SET status = 'active' WHERE id = ${subject.tenantUserId}
    `;

    const before = await snapshot(subject);
    const result = await decide(checker, requestId, "approve");

    expect(result.status).toBe(409);
    expect(result.body.error!.code).toBe("SUBJECT_NOT_DUE");
    expect(await snapshot(subject)).toEqual(before);
    expect(await requestStatus(requestId)).toBe("pending_approval");
  });

  test("a proposal for an account under a legal hold that reaches the class is refused with 409 and writes nothing", async () => {
    if (skipUnlessHandlerReady()) return;

    const owner = await bootstrap();
    const checker = await seedChecker(owner.tenantId);
    const subject = await seedSubject(owner.tenantId, "held", 120);
    const requestId = await openProposal(owner.tenantId, subject);

    await getHandlerAdminSql()`
      INSERT INTO awcms_data_lifecycle_legal_holds
        (tenant_id, descriptor_key, scope_description, reason, authority_reference, requested_by)
      VALUES (${owner.tenantId}, 'identity_access.sessions', 'scope', 'investigation open',
              'case-1', ${owner.tenantUserId})
    `;

    const before = await snapshot(subject);
    const result = await decide(checker, requestId, "approve");

    expect(result.status).toBe(409);
    expect(result.body.error!.code).toBe("SUBJECT_NOT_DUE");
    expect(await snapshot(subject)).toEqual(before);
    expect(await requestStatus(requestId)).toBe("pending_approval");
  });

  test("a proposal for an account that is the LAST administrator is refused with 409 and writes nothing; with another active administrator it is approved", async () => {
    if (skipUnlessHandlerReady()) return;

    const owner = await bootstrap();
    const checker = await seedChecker(owner.tenantId);
    const subject = await seedSubject(owner.tenantId, "heir", 120);
    const requestId = await openProposal(owner.tenantId, subject);

    const role = (await getHandlerAdminSql()`
      SELECT id FROM awcms_roles
      WHERE tenant_id = ${owner.tenantId} AND is_system = true AND role_code = 'owner'
    `) as { id: string }[];
    await getHandlerAdminSql()`
      INSERT INTO awcms_access_policies
        (tenant_id, subject_type, tenant_user_id, role_id, scope_type, scope_id)
      VALUES (${owner.tenantId}, 'tenant_user', ${subject.tenantUserId}, ${role[0]!.id}, 'tenant', ${owner.tenantId})
    `;

    // The setup owner is the other administrator. While it is ACTIVE the subject
    // is not the last one.
    // Deactivate it: now the subject (inactive, holding the system role) is the
    // only administrator there is, active or not.
    await getHandlerAdminSql()`
      UPDATE awcms_tenant_users SET status = 'inactive' WHERE id = ${owner.tenantUserId}
    `;

    const before = await snapshot(subject);
    const refused = await decide(checker, requestId, "approve");

    expect(refused.status).toBe(409);
    expect(refused.body.error!.code).toBe("SUBJECT_NOT_DUE");
    expect(await snapshot(subject)).toEqual(before);
    expect(await requestStatus(requestId)).toBe("pending_approval");

    // The other administrator comes back: the subject is no longer the last.
    await getHandlerAdminSql()`
      UPDATE awcms_tenant_users SET status = 'active' WHERE id = ${owner.tenantUserId}
    `;

    const approved = await decide(checker, requestId, "approve");
    expect(approved.status).toBe(200);
    expect(
      (await snapshot(subject)).loginIdentifier.startsWith(ANONYMIZED_TEXT)
    ).toBe(true);
  });

  test("rejecting needs no re-check: it closes the request and erases nothing, even for an account that is no longer due", async () => {
    if (skipUnlessHandlerReady()) return;

    const owner = await bootstrap();
    const checker = await seedChecker(owner.tenantId);
    const subject = await seedSubject(owner.tenantId, "spared", 120);
    const requestId = await openProposal(owner.tenantId, subject);

    await getHandlerAdminSql()`
      UPDATE awcms_tenant_users SET status = 'active' WHERE id = ${subject.tenantUserId}
    `;

    const before = await snapshot(subject);
    const result = await decide(checker, requestId, "reject");

    expect(result.status).toBe(200);
    expect(result.body.data!.request.status).toBe("rejected");
    expect(await snapshot(subject)).toEqual(before);
    expect(await requestStatus(requestId)).toBe("rejected");
  });

  test("a proposal that was already decided cannot be decided again (and a second approval erases nothing twice)", async () => {
    if (skipUnlessHandlerReady()) return;

    const owner = await bootstrap();
    const checker = await seedChecker(owner.tenantId);
    const subject = await seedSubject(owner.tenantId, "twice", 120);
    const requestId = await openProposal(owner.tenantId, subject);

    expect((await decide(checker, requestId, "approve")).status).toBe(200);

    const second = await decide(checker, requestId, "approve");
    expect(second.status).toBe(409);
    expect(second.body.error!.code).toBe("REQUEST_NOT_PENDING");
  });

  test("rows that merely carry the subject's id as an ACTOR stamp belong to other people and survive an account_class approval intact", async () => {
    if (skipUnlessHandlerReady()) return;

    const owner = await bootstrap();
    const checker = await seedChecker(owner.tenantId);
    const subject = await seedSubject(owner.tenantId, "staff", 120);
    const stamped = await seedStamped(owner.tenantId, subject);
    const requestId = await openProposal(owner.tenantId, subject);

    const before = await stampedSnapshot(stamped);
    // NON-VACUOUS: the fixture really holds the other people's data.
    expect(JSON.stringify(before)).toContain("Supplier Inc");
    expect(JSON.stringify(before)).toContain("colleague@example.test");

    const result = await decide(checker, requestId, "approve");
    expect(result.status).toBe(200);

    // Intact: the supplier (and its identifier), the colleague's invitation, the
    // applicant's request, the recipient's address.
    expect(await stampedSnapshot(stamped)).toEqual(before);

    // The positive control: the invitation the subject ACCEPTED is theirs.
    expect(
      (await acceptedInvitationLogin(stamped)).startsWith(ANONYMIZED_TEXT)
    ).toBe(true);
    expect(
      (await snapshot(subject)).loginIdentifier.startsWith(ANONYMIZED_TEXT)
    ).toBe(true);
  });

  test("the same holds for a person's own FULL-scope erasure (the executor bug was not specific to the sweep)", async () => {
    if (skipUnlessHandlerReady()) return;

    const owner = await bootstrap();
    const checker = await seedChecker(owner.tenantId);
    const subject = await seedSubject(owner.tenantId, "leaver", 5);
    const maker = await seedSubject(owner.tenantId, "asker", 5);
    const stamped = await seedStamped(owner.tenantId, subject);

    const rows = (await getHandlerAdminSql()`
      INSERT INTO awcms_subject_requests
        (tenant_id, subject_tenant_user_id, request_type, status, reason, requested_by)
      VALUES (${owner.tenantId}, ${subject.tenantUserId}, 'erasure', 'pending_approval',
              'asked to be forgotten', ${maker.tenantUserId})
      RETURNING id
    `) as { id: string }[];

    const before = await stampedSnapshot(stamped);
    const result = await decide(checker, rows[0]!.id, "approve");

    expect(result.status).toBe(200);
    expect(await stampedSnapshot(stamped)).toEqual(before);
    expect(
      (await acceptedInvitationLogin(stamped)).startsWith(ANONYMIZED_TEXT)
    ).toBe(true);
    // The subject's own rows were still erased, in full scope too.
    expect(
      (await snapshot(subject)).loginIdentifier.startsWith(ANONYMIZED_TEXT)
    ).toBe(true);
  });

  test("the person a sweep proposal is ABOUT cannot decide it (approve or reject): 409 SOD_SUBJECT_IS_CHECKER, nothing written, still pending", async () => {
    if (skipUnlessHandlerReady()) return;

    const owner = await bootstrap();
    const checker = await seedChecker(owner.tenantId);
    const rows = (await getHandlerAdminSql()`
      INSERT INTO awcms_subject_requests
        (tenant_id, subject_tenant_user_id, request_type, status, reason, origin, scope)
      VALUES (${owner.tenantId}, ${checker.tenantUserId}, 'erasure', 'pending_approval',
              'Retention policy proposal', 'retention_sweep', 'account_class')
      RETURNING id
    `) as { id: string }[];

    for (const decision of ["approve", "reject"] as const) {
      const result = await decide(checker, rows[0]!.id, decision);

      expect(result.status).toBe(409);
      expect(result.body.error!.code).toBe("SOD_SUBJECT_IS_CHECKER");
      expect(await requestStatus(rows[0]!.id)).toBe("pending_approval");
    }

    // Somebody ELSE can still decide it (here: reject, which writes nothing).
    const other = await seedChecker(owner.tenantId, "checker-two");
    const decided = await decide(other, rows[0]!.id, "reject");

    expect(decided.status).toBe(200);
    expect(await requestStatus(rows[0]!.id)).toBe("rejected");
  });
});
