/**
 * The erasure REPORT names the machine credentials the erased person CREATED
 * (ADR-0094, Issue #1845, F-4; owner decision of 2026-12-09) — through the REAL
 * decide route (WORLD 2, see harness.ts): real setup, real login, real session,
 * real ABAC, real transaction, real executor.
 *
 * Erasing a person revokes the credentials issued TO them (their own service
 * account) but NOT the ones they issued to somebody else's account: those belong
 * to that account and may keep a job running. The owner chose to leave them
 * live and to SHOW them, so an administrator revokes them by hand:
 *
 *   1. approving returns `credentialsCreatedBySubject` with exactly the live
 *      ones (not revoked, not expired, created BY the subject): id, name,
 *      status, created and expiry instants, and no secret, no permission key,
 *      no token hash, no IP range, no service-account id;
 *   2. those credentials are STILL live afterwards (nothing was revoked on
 *      the subject's behalf), while the ones issued TO the subject were;
 *   3. the audit row carries their ids (never a name), not the response only;
 *   4. a rejection executes nothing and reports an empty list;
 *   5. more than the cap is flagged `truncated`, not silently cut.
 *
 * MUTATION PROOFS (run, not assumed):
 *
 * - Drop `revoked_at IS NULL` or `expires_at > now()` from
 *   `listLiveCredentialsCreatedBy` -> test 1 goes RED (a revoked or expired
 *   credential is listed).
 * - Select `tenant_user_id` instead of `created_by_tenant_user_id` -> test 1
 *   goes RED (the credentials issued TO the person are listed instead).
 * - Remove the call in decide.ts -> tests 1, 2 and 3 go RED.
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
import {
  createLegalHold,
  releaseLegalHold
} from "../../src/modules/data-lifecycle/application/legal-hold-service";
import { grantRolePolicy } from "../../src/modules/identity-access/application/access-policy-writer";
import { CREATED_CREDENTIALS_REPORT_LIMIT } from "../../src/modules/identity-access/application/machine-credential-directory";

import { POST as setupInitialize } from "../../src/pages/api/v1/setup/initialize";
import { POST as authLogin } from "../../src/pages/api/v1/auth/login";
import { POST as decideRoute } from "../../src/pages/api/v1/data-lifecycle/subject-requests/[id]/decide";

const OWNER_PASSWORD = "integration-test-owner-password";
/** The machine-credential directory's own read permission (the names are its data). */
const READ_DIRECTORY = "identity_access.machine_credentials.read";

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
  label = "checker",
  /** `module.activity.action` keys held IN ADDITION to the approval. */
  extraPermissions: readonly string[] = []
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

  for (const key of extraPermissions) {
    const [moduleKey, activityCode, action] = key.split(".");
    const extra = (await sql`
      SELECT id FROM awcms_permissions
      WHERE module_key = ${moduleKey!} AND activity_code = ${activityCode!}
        AND action = ${action!}
    `) as { id: string }[];

    if (extra.length !== 1) throw new Error(`permission ${key} is not seeded`);
    await sql`
      INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
      VALUES (${tenantId}, ${role[0]!.id}, ${extra[0]!.id})
    `;
  }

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

type Subject = { tenantUserId: string };

/** A person deactivated 120 days ago (a retention proposal re-checks that it is still due). */
async function seedPerson(
  tenantId: string,
  label: string,
  deactivatedDaysAgo: number | null
): Promise<string> {
  const admin = getHandlerAdminSql();
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`Name of ${label}`}) RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`${label}@example.test`}, 'x') RETURNING id
  `) as { id: string }[];
  const user = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];

  if (deactivatedDaysAgo !== null) {
    await admin.begin(async (tx) => {
      await tx.unsafe("SET LOCAL session_replication_role = replica");
      await tx`
        UPDATE awcms_tenant_users
        SET status = 'inactive',
            deactivated_at = now() - make_interval(days => ${deactivatedDaysAgo}::int)
        WHERE id = ${user[0]!.id}
      `;
    });
  }

  return user[0]!.id;
}

async function seedCredential(
  tenantId: string,
  input: {
    name: string;
    forAccount: string;
    createdBy: string;
    revokedBy?: string;
    expired?: boolean;
  }
): Promise<string> {
  const admin = getHandlerAdminSql();
  const hash = `mc-sha256:${crypto.randomUUID().replaceAll("-", "").repeat(2)}`;
  const rows = (await admin`
    INSERT INTO awcms_machine_credentials
      (tenant_id, tenant_user_id, name, token_hash, allowed_permission_keys,
       created_at, expires_at, created_by_tenant_user_id, revoked_at,
       revoked_by_tenant_user_id)
    VALUES (${tenantId}, ${input.forAccount}, ${input.name}, ${hash},
            ARRAY['identity_access.users.read'],
            now() - interval '10 days',
            CASE WHEN ${input.expired === true} THEN now() - interval '5 days'
                 ELSE now() + interval '30 days' END,
            ${input.createdBy},
            CASE WHEN ${input.revokedBy ?? null}::uuid IS NULL THEN NULL ELSE now() END,
            ${input.revokedBy ?? null})
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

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

type Report = {
  id: string;
  name: string;
  status: string;
  createdAt: string;
  expiresAt: string;
};

function decide(
  checker: Bootstrap,
  requestId: string,
  decision: "approve" | "reject"
) {
  return invoke<{
    data?: {
      request: { status: string };
      credentialsCreatedBySubject: Partial<Report>[];
      credentialsCreatedBySubjectCount: number;
      credentialsCreatedBySubjectTruncated: boolean;
      credentialsCreatedBySubjectDetail: boolean;
    };
    error?: { code: string };
  }>(decideRoute, {
    method: "POST",
    path: `/api/v1/data-lifecycle/subject-requests/${requestId}/decide`,
    headers: {
      "content-type": "application/json",
      "x-awcms-tenant-id": checker.tenantId,
      authorization: `Bearer ${checker.token}`,
      "idempotency-key": crypto.randomUUID()
    },
    params: { id: requestId },
    body: { decision, reason: "Decided by the integration test checker." }
  });
}

async function credentialState(id: string): Promise<boolean> {
  const rows = (await getHandlerAdminSql()`
    SELECT revoked_at IS NOT NULL AS revoked
    FROM awcms_machine_credentials WHERE id = ${id}
  `) as { revoked: boolean }[];

  return rows[0]!.revoked;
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

suite(
  "the erasure report names the credentials the person created (#1845)",
  () => {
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

    test("approving lists exactly the LIVE credentials the subject created, with no secret; they stay live while the ones issued to the subject are revoked; the audit row carries their ids", async () => {
      if (skipUnlessHandlerReady()) return;

      const owner = await bootstrap();
      const checker = await seedChecker(owner.tenantId, "checker", [
        READ_DIRECTORY
      ]);
      const subjectId = await seedPerson(owner.tenantId, "leaver", 120);
      const serviceAccount = await seedPerson(owner.tenantId, "service", null);
      const tenantId = owner.tenantId;

      const live = await seedCredential(tenantId, {
        name: "ci-deploy-key",
        forAccount: serviceAccount,
        createdBy: subjectId
      });
      const revoked = await seedCredential(tenantId, {
        name: "old-revoked-key",
        forAccount: serviceAccount,
        createdBy: subjectId,
        revokedBy: owner.tenantUserId
      });
      const expired = await seedCredential(tenantId, {
        name: "old-expired-key",
        forAccount: serviceAccount,
        createdBy: subjectId,
        expired: true
      });
      const bySomeoneElse = await seedCredential(tenantId, {
        name: "somebody-elses-key",
        forAccount: serviceAccount,
        createdBy: owner.tenantUserId
      });
      const issuedToSubject = await seedCredential(tenantId, {
        name: "subjects-own-account-key",
        forAccount: subjectId,
        createdBy: owner.tenantUserId
      });
      const subjectForSelf = await seedCredential(tenantId, {
        name: "self-issued-key",
        forAccount: subjectId,
        createdBy: subjectId
      });

      const requestId = await openProposal(tenantId, {
        tenantUserId: subjectId
      });
      const result = await decide(checker, requestId, "approve");

      expect(result.status).toBe(200);
      expect(result.body.data!.request.status).toBe("completed");

      const reported = result.body.data!.credentialsCreatedBySubject;

      // NON-VACUOUS: the one live credential is there, and ONLY that one.
      expect(reported.map((credential) => credential.id)).toEqual([live]);
      expect(reported[0]!.name).toBe("ci-deploy-key");
      expect(reported[0]!.status).toBe("active");
      expect(Object.keys(reported[0]!).sort()).toEqual(
        ["createdAt", "expiresAt", "id", "name", "status"].sort()
      );
      expect(result.body.data!.credentialsCreatedBySubjectTruncated).toBe(
        false
      );
      expect(result.body.data!.credentialsCreatedBySubjectCount).toBe(1);
      expect(result.body.data!.credentialsCreatedBySubjectDetail).toBe(true);

      const serialised = JSON.stringify(result.body);

      for (const secret of [
        "mc-sha256",
        "identity_access.users",
        serviceAccount,
        "token_hash"
      ]) {
        expect(serialised).not.toContain(secret);
      }

      // The owner chose NOT to revoke what the subject created for another account.
      expect(await credentialState(live)).toBe(false);
      expect(await credentialState(bySomeoneElse)).toBe(false);
      expect(await credentialState(expired)).toBe(false);
      expect(await credentialState(revoked)).toBe(true);
      // The credentials issued TO the subject are revoked by the erasure itself.
      expect(await credentialState(issuedToSubject)).toBe(true);
      expect(await credentialState(subjectForSelf)).toBe(true);

      // The revoker of what the erasure revoked is the person who APPROVED it
      // (the table refuses `revoked_at` without one: before #1845 this very UPDATE
      // aborted the whole approval with SQLSTATE 23514).
      const revokers = (await getHandlerAdminSql()`
      SELECT id, revoked_by_tenant_user_id AS by
      FROM awcms_machine_credentials
      WHERE id IN (${issuedToSubject}, ${subjectForSelf})
    `) as { id: string; by: string }[];

      expect(revokers).toHaveLength(2);
      for (const row of revokers) expect(row.by).toBe(checker.tenantUserId);

      const audit = (await getHandlerAdminSql()`
      SELECT attributes FROM awcms_audit_events
      WHERE tenant_id = ${tenantId} AND action = 'subject_erasure.approved'
      ORDER BY created_at DESC LIMIT 1
    `) as {
        attributes: {
          stillLiveCreatedIds: string[];
          stillLiveCreatedTruncated: boolean;
        };
      }[];

      expect(audit[0]!.attributes.stillLiveCreatedIds).toEqual([live]);
      expect(audit[0]!.attributes.stillLiveCreatedTruncated).toBe(false);
      expect(JSON.stringify(audit[0]!.attributes)).not.toContain(
        "ci-deploy-key"
      );
    });

    test("WITHOUT the directory's read permission the approver gets ids and the count, never a name or an instant (LOW-4 of #1914); a replay keeps ids only even for a caller who may read", async () => {
      if (skipUnlessHandlerReady()) return;

      const owner = await bootstrap();
      const approverOnly = await seedChecker(owner.tenantId, "approver");
      const subjectId = await seedPerson(owner.tenantId, "leaver", 120);
      const serviceAccount = await seedPerson(owner.tenantId, "service", null);
      const live = await seedCredential(owner.tenantId, {
        name: "ci-deploy-key",
        forAccount: serviceAccount,
        createdBy: subjectId
      });
      const requestId = await openProposal(owner.tenantId, {
        tenantUserId: subjectId
      });
      const result = await decide(approverOnly, requestId, "approve");

      expect(result.status).toBe(200);
      // NON-VACUOUS: there IS a credential left, and the approver learns so.
      expect(result.body.data!.credentialsCreatedBySubject).toEqual([
        { id: live }
      ]);
      expect(result.body.data!.credentialsCreatedBySubjectCount).toBe(1);
      expect(result.body.data!.credentialsCreatedBySubjectDetail).toBe(false);

      const serialised = JSON.stringify(result.body);

      for (const leaked of ["ci-deploy-key", "expiresAt", "createdAt"]) {
        expect(serialised, leaked).not.toContain(leaked);
      }
    });

    test("the stored idempotency record never holds a name, so a replay by a caller who may read still gets ids only", async () => {
      if (skipUnlessHandlerReady()) return;

      const owner = await bootstrap();
      const checker = await seedChecker(owner.tenantId, "checker", [
        READ_DIRECTORY
      ]);
      const subjectId = await seedPerson(owner.tenantId, "leaver", 120);
      const serviceAccount = await seedPerson(owner.tenantId, "service", null);

      await seedCredential(owner.tenantId, {
        name: "ci-deploy-key",
        forAccount: serviceAccount,
        createdBy: subjectId
      });

      const requestId = await openProposal(owner.tenantId, {
        tenantUserId: subjectId
      });
      const key = crypto.randomUUID();
      const call = () =>
        invoke<{
          data?: {
            credentialsCreatedBySubject: { id: string; name?: string }[];
            credentialsCreatedBySubjectDetail: boolean;
          };
        }>(decideRoute, {
          method: "POST",
          path: `/api/v1/data-lifecycle/subject-requests/${requestId}/decide`,
          headers: {
            "content-type": "application/json",
            "x-awcms-tenant-id": checker.tenantId,
            authorization: `Bearer ${checker.token}`,
            "idempotency-key": key
          },
          params: { id: requestId },
          body: {
            decision: "approve",
            reason: "Decided by the integration test checker."
          }
        });
      const first = await call();

      expect(first.body.data!.credentialsCreatedBySubject[0]!.name).toBe(
        "ci-deploy-key"
      );

      const stored = (await getHandlerAdminSql()`
        SELECT response_body::text AS body FROM awcms_idempotency_keys
        WHERE tenant_id = ${checker.tenantId} AND idempotency_key = ${key}
      `) as { body: string }[];

      expect(stored).toHaveLength(1);
      expect(stored[0]!.body).not.toContain("ci-deploy-key");

      const replay = await call();

      expect(replay.status).toBe(200);
      expect(replay.body.data!.credentialsCreatedBySubjectDetail).toBe(false);
      expect(JSON.stringify(replay.body)).not.toContain("ci-deploy-key");
    });

    test("a rejection executes nothing and reports an empty list", async () => {
      if (skipUnlessHandlerReady()) return;

      const owner = await bootstrap();
      const checker = await seedChecker(owner.tenantId);
      const subjectId = await seedPerson(owner.tenantId, "stayer", 120);
      const serviceAccount = await seedPerson(owner.tenantId, "service", null);
      const live = await seedCredential(owner.tenantId, {
        name: "kept-key",
        forAccount: serviceAccount,
        createdBy: subjectId
      });
      const requestId = await openProposal(owner.tenantId, {
        tenantUserId: subjectId
      });
      const result = await decide(checker, requestId, "reject");

      expect(result.status).toBe(200);
      expect(result.body.data!.credentialsCreatedBySubject).toEqual([]);
      expect(await credentialState(live)).toBe(false);
    });

    test("more than the cap is flagged truncated, oldest first, not silently cut", async () => {
      if (skipUnlessHandlerReady()) return;

      const owner = await bootstrap();
      const checker = await seedChecker(owner.tenantId);
      const subjectId = await seedPerson(owner.tenantId, "prolific", 120);
      const serviceAccount = await seedPerson(owner.tenantId, "service", null);

      for (let n = 0; n < CREATED_CREDENTIALS_REPORT_LIMIT + 3; n += 1) {
        await seedCredential(owner.tenantId, {
          name: `key-${String(n).padStart(3, "0")}`,
          forAccount: serviceAccount,
          createdBy: subjectId
        });
      }

      const requestId = await openProposal(owner.tenantId, {
        tenantUserId: subjectId
      });
      const result = await decide(checker, requestId, "approve");

      expect(result.status).toBe(200);
      expect(result.body.data!.credentialsCreatedBySubject).toHaveLength(
        CREATED_CREDENTIALS_REPORT_LIMIT
      );
      expect(result.body.data!.credentialsCreatedBySubjectTruncated).toBe(true);
    });

    test("a legal hold on the person's WhatsApp data refuses the approval, which works after its release (#2341)", async () => {
      if (skipUnlessHandlerReady()) return;

      const owner = await bootstrap();
      const checker = await seedChecker(owner.tenantId);
      const subjectId = await seedPerson(owner.tenantId, "patient", null);
      const { tenantId } = owner;
      const admin = getHandlerAdminSql();
      const inTenant = <T>(fn: (tx: Bun.TransactionSQL) => Promise<T>) =>
        withTenantOrThrow(getHandlerDatabaseClient(), tenantId, fn);

      await admin`
        INSERT INTO awcms_whatsapp_messages
          (tenant_id, template_key, purpose, recipient, recipient_hash,
           recipient_masked, body, variables, idempotency_key, profile_id)
        SELECT ${tenantId}, 'fixture.hello', 'transactional', '+6281234567890',
               'k1:fixture', '+*********7890', 'Hello', '{}'::jsonb, 'fixture-1',
               i.profile_id
        FROM awcms_tenant_users tu
        JOIN awcms_identities i ON i.id = tu.identity_id
        WHERE tu.id = ${subjectId}
      `;
      const created = await inTenant((tx) =>
        createLegalHold(tx, tenantId, owner.tenantUserId, {
          descriptorKey: "whatsapp_delivery.messages",
          scopeDescription: "Preserve data for an ongoing legal matter.",
          reason: "Litigation hold opened 2026-12 - do not purge.",
          authorityReference: "Court order 2026-12-CV-001",
          endsAt: null
        })
      );

      if (!created.ok) throw new Error(JSON.stringify(created));

      const [request] = (await admin`
        INSERT INTO awcms_subject_requests
          (tenant_id, subject_tenant_user_id, request_type, status, reason, requested_by)
        VALUES (${tenantId}, ${subjectId}, 'erasure', 'pending_approval',
                'The person asked for it', ${owner.tenantUserId})
        RETURNING id
      `) as { id: string }[];
      const state = async () =>
        (
          (await admin`
            SELECT r.status, m.status AS message, m.recipient,
                   p.display_name AS name
            FROM awcms_subject_requests r
            JOIN awcms_tenant_users tu ON tu.id = r.subject_tenant_user_id
            JOIN awcms_identities i ON i.id = tu.identity_id
            JOIN awcms_profiles p ON p.id = i.profile_id
            JOIN awcms_whatsapp_messages m ON m.profile_id = p.id
            WHERE r.id = ${request!.id}
          `) as Record<string, string>[]
        )[0];

      const refused = await decide(checker, request!.id, "approve");

      expect(refused.status).toBe(409);
      expect(refused.body.error!.code).toBe("ERASURE_BLOCKED");
      expect(await state()).toEqual({
        status: "pending_approval",
        message: "queued",
        recipient: "+6281234567890",
        name: "Name of patient"
      });
      const attempts = (await admin`
        SELECT actor_tenant_user_id AS actor, attributes
        FROM awcms_audit_events
        WHERE tenant_id = ${tenantId} AND action = 'subject_erasure.blocked'
      `) as { actor: string; attributes: Record<string, unknown> }[];
      expect(attempts).toHaveLength(1);
      expect(attempts[0]!.actor).toBe(checker.tenantUserId);
      expect(attempts[0]!.attributes).toMatchObject({
        blockedBy: "whatsapp_delivery.legal_hold"
      });

      await inTenant((tx) =>
        releaseLegalHold(tx, tenantId, owner.tenantUserId, created.hold.id, {
          releaseReason: "The matter is closed and the data may go."
        })
      );

      expect((await decide(checker, request!.id, "approve")).status).toBe(200);
      expect(await state()).toEqual({
        status: "completed",
        message: "cancelled",
        recipient: "[erased]",
        name: "[erased]"
      });
    });
  }
);
