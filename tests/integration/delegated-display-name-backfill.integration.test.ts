/**
 * Issue #1908 against a real PostgreSQL: profiles that the delegated-access
 * redemption named after the partner's email are repaired by the display-name
 * backfill (`identity-access:sso-jit-display-name:backfill`, source
 * `delegated`), under the same safeguards as the SSO JIT source (#1901).
 *
 * Run as the least-privilege application role (`getRuntimeSql()`), under FORCE
 * RLS, the way production runs it.
 *
 * MUTATION PROOFS (run, not assumed):
 * - Drop `AND tu.principal_kind = 'delegated'` from the delegated selection ->
 *   "never touches an ordinary member" goes RED.
 * - Drop `AND p.updated_at = p.created_at` from it -> "never touches a profile
 *   that was edited" goes RED.
 * - Drop the invitation `NOT EXISTS` -> "never touches an account with an
 *   invitation or registration trace" goes RED.
 * - Drop `AND p.deleted_at IS NULL` -> the soft-deleted test goes RED.
 * - Loosen `lower(btrim(p.display_name)) = lower(btrim(i.login_identifier))` to
 *   `true` -> "never touches a name a human chose" goes RED.
 * - Make the delegated query ignore `source` (always run it) ->
 *   "a source filter limits which creation path is repaired" goes RED.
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
import {
  DISPLAY_NAME_BACKFILL_AUDIT_ACTIONS,
  runSsoJitDisplayNameBackfill
} from "../../src/modules/identity-access/application/sso-jit-display-name-backfill-job";
import { SSO_PLACEHOLDER_DISPLAY_NAME } from "../../src/modules/identity-access/domain/sso-display-name";

const TENANT_A = "a1908000-0000-4000-8000-00000000000a";
const TENANT_B = "b1908000-0000-4000-8000-00000000000b";
const PROVIDER_A = "a1908000-0000-4000-8000-0000000000a1";

const DELEGATED_ACTION = DISPLAY_NAME_BACKFILL_AUDIT_ACTIONS.delegated;

const suite = integrationEnabled ? describe : describe.skip;

type SeedOptions = {
  tenantId?: string;
  email: string;
  name: string;
  principalKind?: "user" | "delegated";
  status?: "active" | "inactive";
  /** Bump `updated_at` past `created_at`, as a rename would. */
  edited?: boolean;
  deleted?: boolean;
  profileType?: "person" | "organization";
  /** Also give the identity an SSO link at its creation instant (the JIT signature). */
  ssoLink?: boolean;
};

const identityOf = new Map<string, string>();

async function seed(options: SeedOptions): Promise<string> {
  const admin = getAdminSql();
  const tenantId = options.tenantId ?? TENANT_A;

  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, ${options.profileType ?? "person"}, ${options.name})
    RETURNING id
  `) as { id: string }[];
  const profileId = profile[0]!.id;

  if (options.edited) {
    await admin`
      UPDATE awcms_profiles SET updated_at = created_at + interval '1 second'
      WHERE id = ${profileId}
    `;
  }

  if (options.deleted) {
    await admin`
      UPDATE awcms_profiles SET deleted_at = now() WHERE id = ${profileId}
    `;
  }

  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profileId}, ${options.email}, 'x')
    RETURNING id
  `) as { id: string }[];

  identityOf.set(profileId, identity[0]!.id);

  await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id, status, principal_kind)
    VALUES (${tenantId}, ${identity[0]!.id}, ${options.status ?? "active"},
            ${options.principalKind ?? "delegated"})
  `;

  if (options.ssoLink) {
    await admin`
      INSERT INTO awcms_external_identities
        (tenant_id, provider_id, identity_id, issuer, subject, linked_at)
      SELECT ${tenantId}, ${PROVIDER_A}, id, 'https://idp.example.test',
             ${`sub-${options.email}`}, created_at
      FROM awcms_identities WHERE id = ${identity[0]!.id}
    `;
  }

  return profileId;
}

async function displayName(profileId: string): Promise<string> {
  const rows = (await getAdminSql()`
    SELECT display_name FROM awcms_profiles WHERE id = ${profileId}
  `) as { display_name: string }[];

  return rows[0]!.display_name;
}

async function auditRows(
  action: string
): Promise<{ resource_id: string; attributes: unknown; message: string }[]> {
  return (await getAdminSql()`
    SELECT resource_id, attributes, message FROM awcms_audit_events
    WHERE action = ${action}
  `) as { resource_id: string; attributes: unknown; message: string }[];
}

/**
 * Runs the job as a dry-run AND as a commit and asserts both report the same
 * total. The write itself re-asserts the safeguards, so a commit alone cannot
 * tell a selection that is too loose from one that is right (the write would
 * refuse the extra rows); the dry-run count is what exposes the selection.
 */
async function expectTotal(expected: number): Promise<void> {
  const dry = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
    commit: false
  });
  expect(dry.totalAffected).toBe(expected);

  const committed = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
    commit: true
  });
  expect(committed.totalAffected).toBe(expected);
}

suite("delegated-access profile display name backfill (Issue #1908)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    const admin = getAdminSql();

    await admin`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${TENANT_A}, 'dlg-a', 'Delegated A'), (${TENANT_B}, 'dlg-b', 'Delegated B')
    `;
    await admin`
      INSERT INTO awcms_auth_providers
        (id, tenant_id, provider_key, display_name, issuer_url, client_id, client_secret_env_var, enabled)
      VALUES (${PROVIDER_A}, ${TENANT_A}, 'okta', 'Okta', 'https://idp.example.test', 'c', 'SSO_TEST_SECRET', true)
    `;
  });

  test("dry-run reports the delegated rows and writes nothing", async () => {
    const id = await seed({
      email: "partner@example.test",
      name: "partner@example.test"
    });

    const dry = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
      commit: false
    });

    expect(dry.committed).toBe(false);
    expect(dry.totalAffected).toBe(1);
    expect(dry.tenants.find((t) => t.tenantId === TENANT_A)?.bySource).toEqual({
      "sso-jit": 0,
      delegated: 1
    });
    expect(await displayName(id)).toBe("partner@example.test");
    expect((await auditRows(DELEGATED_ACTION)).length).toBe(0);
  });

  test("--commit rewrites a delegated profile named after its email, compared case-folded and trimmed", async () => {
    const exact = await seed({
      email: "a@example.test",
      name: "a@example.test"
    });
    const folded = await seed({
      email: "B@Example.test",
      name: "  b@example.TEST "
    });

    const result = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
      commit: true
    });

    expect(result.totalAffected).toBe(2);
    expect(await displayName(exact)).toBe(SSO_PLACEHOLDER_DISPLAY_NAME);
    expect(await displayName(folded)).toBe(SSO_PLACEHOLDER_DISPLAY_NAME);
  });

  test("repairs a membership whose grant has already been revoked (inactive)", async () => {
    const id = await seed({
      email: "gone@example.test",
      name: "gone@example.test",
      status: "inactive"
    });

    await runSsoJitDisplayNameBackfill(getRuntimeSql(), { commit: true });

    expect(await displayName(id)).toBe(SSO_PLACEHOLDER_DISPLAY_NAME);
  });

  test("never touches an ordinary member whose name happens to be their email", async () => {
    const ordinary = await seed({
      email: "staff@example.test",
      name: "staff@example.test",
      principalKind: "user"
    });

    await expectTotal(0);
    expect(await displayName(ordinary)).toBe("staff@example.test");
  });

  test("never touches a profile that was edited, even to the same address", async () => {
    const id = await seed({
      email: "edited@example.test",
      name: "edited@example.test",
      edited: true
    });

    await expectTotal(0);
    expect(await displayName(id)).toBe("edited@example.test");
  });

  test("never touches a name a human chose", async () => {
    const id = await seed({
      email: "named@example.test",
      name: "Siti Nurhaliza"
    });

    await expectTotal(0);
    expect(await displayName(id)).toBe("Siti Nurhaliza");
  });

  test("never touches a soft-deleted profile or an organization profile", async () => {
    const deleted = await seed({
      email: "del@example.test",
      name: "del@example.test",
      deleted: true
    });
    const org = await seed({
      email: "org@example.test",
      name: "org@example.test",
      profileType: "organization"
    });

    await expectTotal(0);
    expect(await displayName(deleted)).toBe("del@example.test");
    expect(await displayName(org)).toBe("org@example.test");
  });

  test("never touches an account with an invitation or registration trace", async () => {
    const admin = getAdminSql();
    const inviterProfile = (await admin`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${TENANT_A}, 'person', 'Inviter') RETURNING id
    `) as { id: string }[];
    const inviterIdentity = (await admin`
      INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
      VALUES (${TENANT_A}, ${inviterProfile[0]!.id}, 'inviter@example.test', 'x')
      RETURNING id
    `) as { id: string }[];
    const inviter = (await admin`
      INSERT INTO awcms_tenant_users (tenant_id, identity_id)
      VALUES (${TENANT_A}, ${inviterIdentity[0]!.id}) RETURNING id
    `) as { id: string }[];

    const invited = await seed({
      email: "invited@example.test",
      name: "invited@example.test"
    });
    const registered = await seed({
      email: "reg@example.test",
      name: "reg@example.test"
    });
    const viaRequest = await seed({
      email: "req@example.test",
      name: "req@example.test"
    });

    await admin`
      INSERT INTO awcms_invitations
        (tenant_id, login_identifier, display_name, token_hash, status,
         invited_by_tenant_user_id, expires_at)
      VALUES (${TENANT_A}, 'invited@example.test', 'Chosen by the inviter',
              'hash-invited', 'pending', ${inviter[0]!.id}, now() + interval '7 days')
    `;
    await admin`
      INSERT INTO awcms_registration_requests
        (tenant_id, login_identifier, display_name, status, created_identity_id)
      VALUES (${TENANT_A}, 'reg@example.test', 'Typed by the applicant',
              'approved', ${identityOf.get(registered)!})
    `;
    await admin`
      INSERT INTO awcms_registration_requests
        (tenant_id, login_identifier, display_name, status)
      VALUES (${TENANT_A}, ' REQ@example.test ', 'Typed by the applicant', 'rejected')
    `;

    await expectTotal(0);
    expect(await displayName(invited)).toBe("invited@example.test");
    expect(await displayName(registered)).toBe("reg@example.test");
    expect(await displayName(viaRequest)).toBe("req@example.test");
  });

  test("a source filter limits which creation path is repaired", async () => {
    const delegated = await seed({
      email: "d@example.test",
      name: "d@example.test"
    });
    const jit = await seed({
      email: "j@example.test",
      name: "j@example.test",
      principalKind: "user",
      ssoLink: true
    });

    const onlyJit = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
      commit: true,
      sources: ["sso-jit"]
    });
    expect(onlyJit.totalAffected).toBe(1);
    expect(await displayName(jit)).toBe(SSO_PLACEHOLDER_DISPLAY_NAME);
    expect(await displayName(delegated)).toBe("d@example.test");

    const onlyDelegated = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
      commit: true,
      sources: ["delegated"]
    });
    expect(onlyDelegated.totalAffected).toBe(1);
    expect(await displayName(delegated)).toBe(SSO_PLACEHOLDER_DISPLAY_NAME);
  });

  test("by default both sources are repaired in one run", async () => {
    await seed({ email: "d@example.test", name: "d@example.test" });
    await seed({
      email: "j@example.test",
      name: "j@example.test",
      principalKind: "user",
      ssoLink: true
    });

    const result = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
      commit: true
    });

    expect(result.totalAffected).toBe(2);
    expect(
      result.tenants.find((t) => t.tenantId === TENANT_A)?.bySource
    ).toEqual({
      "sso-jit": 1,
      delegated: 1
    });
  });

  test("audits one value-free row per rewrite under the delegated action", async () => {
    const id = await seed({
      email: "audit@example.test",
      name: "audit@example.test"
    });

    await runSsoJitDisplayNameBackfill(getRuntimeSql(), { commit: true });

    const rows = await auditRows(DELEGATED_ACTION);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.resource_id).toBe(id);
    expect(JSON.stringify(rows[0])).not.toContain("example.test");
    expect(JSON.stringify(rows[0])).not.toContain(SSO_PLACEHOLDER_DISPLAY_NAME);
  });

  test("a second commit is a no-op and writes no further audit rows", async () => {
    await seed({ email: "once@example.test", name: "once@example.test" });

    await runSsoJitDisplayNameBackfill(getRuntimeSql(), { commit: true });
    const again = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
      commit: true
    });

    expect(again.totalAffected).toBe(0);
    expect((await auditRows(DELEGATED_ACTION)).length).toBe(1);
  });

  test("--tenant limits the pass, and suspended tenants need --include-suspended", async () => {
    const inA = await seed({ email: "a@example.test", name: "a@example.test" });
    const inB = await seed({
      tenantId: TENANT_B,
      email: "b@example.test",
      name: "b@example.test"
    });

    const onlyB = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
      commit: true,
      tenantCode: "dlg-b"
    });
    expect(onlyB.totalAffected).toBe(1);
    expect(await displayName(inA)).toBe("a@example.test");
    expect(await displayName(inB)).toBe(SSO_PLACEHOLDER_DISPLAY_NAME);

    await getAdminSql()`UPDATE awcms_tenants SET status = 'suspended' WHERE id = ${TENANT_A}`;
    const skipped = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
      commit: true
    });
    expect(skipped.totalAffected).toBe(0);
    expect(await displayName(inA)).toBe("a@example.test");

    await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
      commit: true,
      includeSuspended: true
    });
    expect(await displayName(inA)).toBe(SSO_PLACEHOLDER_DISPLAY_NAME);
  });

  test("reaches every row above the batch size (no starvation)", async () => {
    const admin = getAdminSql();

    await admin`
      WITH p AS (
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        SELECT ${TENANT_A}, 'person', 'bulk' || g || '@example.test'
        FROM generate_series(1, 450) g
        RETURNING id, display_name
      ),
      i AS (
        INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
        SELECT ${TENANT_A}, p.id, p.display_name, 'x' FROM p
        RETURNING id
      )
      INSERT INTO awcms_tenant_users (tenant_id, identity_id, principal_kind)
      SELECT ${TENANT_A}, i.id, 'delegated' FROM i
    `;

    const dry = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
      commit: false
    });
    expect(dry.totalAffected).toBe(450);

    const result = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
      commit: true
    });
    expect(result.totalAffected).toBe(450);

    const left = (await admin`
      SELECT count(*)::int AS n FROM awcms_profiles
      WHERE tenant_id = ${TENANT_A} AND display_name LIKE '%@%'
    `) as { n: number }[];
    expect(left[0]!.n).toBe(0);
    expect((await auditRows(DELEGATED_ACTION)).length).toBe(450);
  });
});
