/**
 * Issue #1901 against a real PostgreSQL: SSO JIT provisioning must not store the
 * login email as the profile name, and the backfill repairs the rows it did.
 *
 * Two halves:
 *
 *   1. `jitProvisionIdentity` writes the IdP's name claim, or a neutral
 *      placeholder, and the address appears nowhere in `awcms_profiles`.
 *   2. `identity-access:sso-jit-display-name:backfill` rewrites ONLY a profile
 *      that is still named exactly like its login identifier, was never edited,
 *      and whose account was created by the JIT path (its SSO link is within
 *      minutes of the identity); it is dry-run by default, audited without any
 *      value, idempotent, keyset-paged past its batch size, and a failing tenant
 *      does not stop the others.
 *
 * Run as the least-privilege application role (`getRuntimeSql()`), under FORCE
 * RLS, the way production runs it.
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
import { jitProvisionIdentity } from "../../src/modules/identity-access/application/tenant-sso";
import type { AuthProviderRow } from "../../src/modules/identity-access/application/auth-provider-directory";
import {
  runSsoJitDisplayNameBackfill,
  JIT_LINK_WINDOW_MINUTES
} from "../../src/modules/identity-access/application/sso-jit-display-name-backfill-job";
import { SSO_PLACEHOLDER_DISPLAY_NAME } from "../../src/modules/identity-access/domain/sso-display-name";
import { neutraliseLoginIdentifierDisplayNames } from "../../src/modules/profile-identity/application/person-profile";

const TENANT_A = "a1901000-0000-4000-8000-00000000000a";
const TENANT_B = "b1901000-0000-4000-8000-00000000000b";
const PROVIDER_A = "a1901000-0000-4000-8000-0000000000a1";
const PROVIDER_B = "b1901000-0000-4000-8000-0000000000b1";

const AUDIT_ACTION = "sso_jit_profile.display_name_neutralised";

const suite = integrationEnabled ? describe : describe.skip;

type SeedOptions = {
  tenantId?: string;
  providerId?: string;
  email: string;
  name: string;
  /** Link the identity to the SSO provider this many minutes after it was created (null: no SSO link). */
  linkOffsetMinutes?: number | null;
  /** Bump the profile's `updated_at` past `created_at`, as a rename would. */
  edited?: boolean;
};

/** Identity id of each seeded profile, for the tests that attach an invitation or a registration to it. */
const identityOf = new Map<string, string>();

async function seedProfile(options: SeedOptions): Promise<string> {
  const admin = getAdminSql();
  const tenantId = options.tenantId ?? TENANT_A;
  const providerId = options.providerId ?? PROVIDER_A;

  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name, verification_status)
    VALUES (${tenantId}, 'person', ${options.name}, 'verified')
    RETURNING id
  `) as { id: string }[];
  const profileId = profile[0]!.id;

  if (options.edited) {
    await admin`
      UPDATE awcms_profiles SET updated_at = created_at + interval '1 second'
      WHERE id = ${profileId}
    `;
  }

  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profileId}, ${options.email}, 'x')
    RETURNING id, created_at
  `) as { id: string; created_at: Date }[];

  identityOf.set(profileId, identity[0]!.id);

  const offset =
    options.linkOffsetMinutes === undefined ? 0 : options.linkOffsetMinutes;

  if (offset !== null) {
    await admin`
      INSERT INTO awcms_external_identities
        (tenant_id, provider_id, identity_id, issuer, subject, linked_at)
      VALUES (${tenantId}, ${providerId}, ${identity[0]!.id},
              'https://idp.example.test', ${`sub-${options.email}`},
              ${identity[0]!.created_at}::timestamptz + make_interval(mins => ${offset}))
    `;
  }

  return profileId;
}

/** An inviter's tenant user, so an invitation row can satisfy its FKs. */
async function seedInviter(tenantId = TENANT_A): Promise<string> {
  const admin = getAdminSql();
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', 'Inviter') RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`inviter-${tenantId}@example.test`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const user = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];

  return user[0]!.id;
}

async function seedInvitation(
  inviterTenantUserId: string,
  loginIdentifier: string,
  status: "pending" | "revoked" = "pending"
): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_invitations
      (tenant_id, login_identifier, display_name, token_hash, status,
       invited_by_tenant_user_id, expires_at, revoked_at)
    VALUES (${TENANT_A}, ${loginIdentifier}, 'Chosen by the inviter',
            ${`hash-${loginIdentifier}-${status}`}, ${status}, ${inviterTenantUserId},
            now() + interval '7 days',
            ${status === "revoked" ? new Date() : null})
  `;
}

async function seedRegistration(
  loginIdentifier: string,
  createdIdentityId: string | null
): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_registration_requests
      (tenant_id, login_identifier, display_name, status, created_identity_id)
    VALUES (${TENANT_A}, ${loginIdentifier}, 'Typed by the applicant',
            ${createdIdentityId ? "approved" : "rejected"}, ${createdIdentityId})
  `;
}

async function displayName(profileId: string): Promise<string> {
  const rows = (await getAdminSql()`
    SELECT display_name FROM awcms_profiles WHERE id = ${profileId}
  `) as { display_name: string }[];

  return rows[0]!.display_name;
}

async function auditCount(tenantId?: string): Promise<number> {
  const rows = (await getAdminSql()`
    SELECT count(*)::int AS n FROM awcms_audit_events
    WHERE action = ${AUDIT_ACTION}
      AND (${tenantId ?? null}::uuid IS NULL OR tenant_id = ${tenantId ?? null}::uuid)
  `) as { n: number }[];

  return rows[0]!.n;
}

function providerRow(): AuthProviderRow {
  return {
    id: PROVIDER_A,
    provider_key: "okta",
    provider_type: "oidc",
    display_name: "Okta",
    issuer_url: "https://idp.example.test",
    client_id: "client",
    client_secret_ciphertext: null,
    client_secret_env_var: "SSO_TEST_SECRET",
    scopes: "openid email profile",
    allowed_email_domains: ["example.test"],
    enabled: true,
    created_at: new Date(),
    updated_at: new Date()
  };
}

async function provision(
  email: string,
  nameClaims?: { name?: unknown; givenName?: unknown; familyName?: unknown }
): Promise<{ identityId: string }> {
  const result = await withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
    jitProvisionIdentity(tx, {
      tenantId: TENANT_A,
      providerId: PROVIDER_A,
      provider: providerRow(),
      issuer: "https://idp.example.test",
      subject: `sub-${email}`,
      email,
      emailVerified: true,
      nameClaims,
      now: new Date()
    })
  );

  if (!result.ok) {
    throw new Error("JIT provisioning was refused");
  }

  return { identityId: result.identityId };
}

async function profileNameForIdentity(identityId: string): Promise<string> {
  const rows = (await getAdminSql()`
    SELECT p.display_name FROM awcms_profiles p
    JOIN awcms_identities i ON i.profile_id = p.id
    WHERE i.id = ${identityId}
  `) as { display_name: string }[];

  return rows[0]!.display_name;
}

suite("SSO JIT profile display name (Issue #1901)", () => {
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
      VALUES (${TENANT_A}, 'sso-a', 'SSO A'), (${TENANT_B}, 'sso-b', 'SSO B')
    `;
    await admin`
      INSERT INTO awcms_auth_providers
        (id, tenant_id, provider_key, display_name, issuer_url, client_id, client_secret_env_var, enabled)
      VALUES
        (${PROVIDER_A}, ${TENANT_A}, 'okta', 'Okta', 'https://idp.example.test', 'c', 'SSO_TEST_SECRET', true),
        (${PROVIDER_B}, ${TENANT_B}, 'okta', 'Okta', 'https://idp.example.test', 'c', 'SSO_TEST_SECRET', true)
    `;
    await admin`
      INSERT INTO awcms_tenant_auth_policies
        (tenant_id, sso_enabled, jit_provisioning_enabled)
      VALUES (${TENANT_A}, true, true)
    `;
  });

  describe("JIT provisioning", () => {
    test("without a name claim the profile gets the placeholder and the address is stored nowhere in profiles", async () => {
      const { identityId } = await provision("jit.nobody@example.test");

      expect(await profileNameForIdentity(identityId)).toBe(
        SSO_PLACEHOLDER_DISPLAY_NAME
      );

      const leaked = (await getAdminSql()`
        SELECT count(*)::int AS n FROM awcms_profiles
        WHERE display_name ILIKE '%@%' OR display_name ILIKE '%jit.nobody%'
      `) as { n: number }[];
      expect(leaked[0]!.n).toBe(0);

      // The address is still the LOGIN identifier: only the display name changed.
      const login = (await getAdminSql()`
        SELECT login_identifier FROM awcms_identities WHERE id = ${identityId}
      `) as { login_identifier: string }[];
      expect(login[0]!.login_identifier).toBe("jit.nobody@example.test");
    });

    test("a name claim becomes the display name", async () => {
      const { identityId } = await provision("ada@example.test", {
        name: "  Ada Lovelace "
      });

      expect(await profileNameForIdentity(identityId)).toBe("Ada Lovelace");
    });

    test("given_name and family_name are used when there is no name claim", async () => {
      const { identityId } = await provision("grace@example.test", {
        givenName: "Grace",
        familyName: "Hopper"
      });

      expect(await profileNameForIdentity(identityId)).toBe("Grace Hopper");
    });

    test("a name claim shaped like an email is not stored: the placeholder is", async () => {
      const { identityId } = await provision("alan@example.test", {
        name: "alan@example.test"
      });

      expect(await profileNameForIdentity(identityId)).toBe(
        SSO_PLACEHOLDER_DISPLAY_NAME
      );
    });

    test("the profile a JIT user gets is eligible for NO backfill (new rows are born clean)", async () => {
      await provision("clean@example.test");

      const dry = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
        commit: false
      });

      expect(dry.totalAffected).toBe(0);
    });
  });

  describe("backfill", () => {
    test("dry-run reports what would change and writes nothing", async () => {
      const jit = await seedProfile({
        email: "ada@example.test",
        name: "ada@example.test"
      });
      const jitB = await seedProfile({
        tenantId: TENANT_B,
        providerId: PROVIDER_B,
        email: "bo@example.test",
        name: "bo@example.test"
      });

      const result = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
        commit: false
      });

      expect(result.committed).toBe(false);
      expect(result.totalAffected).toBe(2);
      expect(await displayName(jit)).toBe("ada@example.test");
      expect(await displayName(jitB)).toBe("bo@example.test");
      expect(await auditCount()).toBe(0);
    });

    test("--commit rewrites exactly the JIT-shaped rows, compared case-folded and trimmed", async () => {
      const exact = await seedProfile({
        email: "ada@example.test",
        name: "ada@example.test"
      });
      const folded = await seedProfile({
        email: "grace@example.test",
        name: "  Grace@Example.TEST "
      });

      const result = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
        commit: true
      });

      expect(result.totalAffected).toBe(2);
      expect(await displayName(exact)).toBe(SSO_PLACEHOLDER_DISPLAY_NAME);
      expect(await displayName(folded)).toBe(SSO_PLACEHOLDER_DISPLAY_NAME);
    });

    test("never touches a profile a human named, however it got there", async () => {
      const human = await seedProfile({
        email: "bob@example.test",
        name: "Bob Builder"
      });
      // Same name as the identifier, but the account existed days before the SSO
      // link: an invitation, a registration form or an admin named it.
      const linkedLater = await seedProfile({
        email: "carol@example.test",
        name: "carol@example.test",
        linkOffsetMinutes: JIT_LINK_WINDOW_MINUTES * 60 * 24
      });
      const linkedEarlier = await seedProfile({
        email: "dave@example.test",
        name: "dave@example.test",
        linkOffsetMinutes: -(JIT_LINK_WINDOW_MINUTES + 1)
      });
      // A person who typed their own address in, later: edited, so chosen.
      const edited = await seedProfile({
        email: "erin@example.test",
        name: "erin@example.test",
        edited: true
      });
      // No SSO link at all: self-registration, delegated access, an operator.
      const noLink = await seedProfile({
        email: "frank@example.test",
        name: "frank@example.test",
        linkOffsetMinutes: null
      });
      const target = await seedProfile({
        email: "gina@example.test",
        name: "gina@example.test"
      });

      // The dry run applies the same selection, so it must not over-report
      // either: an operator reads that count before typing `--commit`.
      const dry = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
        commit: false
      });
      expect(dry.totalAffected).toBe(1);

      const result = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
        commit: true
      });

      expect(result.totalAffected).toBe(1);
      expect(await displayName(human)).toBe("Bob Builder");
      expect(await displayName(linkedLater)).toBe("carol@example.test");
      expect(await displayName(linkedEarlier)).toBe("dave@example.test");
      expect(await displayName(edited)).toBe("erin@example.test");
      expect(await displayName(noLink)).toBe("frank@example.test");
      expect(await displayName(target)).toBe(SSO_PLACEHOLDER_DISPLAY_NAME);
    });

    test("never touches an account that came from an invitation or a self-registration, even inside the link window", async () => {
      const inviter = await seedInviter();
      const link9 = 9; // inside the 10-minute window: the window alone would take it

      const invited = await seedProfile({
        email: "ina@example.test",
        name: "ina@example.test",
        linkOffsetMinutes: link9
      });
      await seedInvitation(inviter, "ina@example.test");

      // A revoked offer and a different spelling of the same address still count.
      const revoked = await seedProfile({
        email: "rev@example.test",
        name: "rev@example.test",
        linkOffsetMinutes: link9
      });
      await seedInvitation(inviter, "  REV@Example.TEST ", "revoked");

      const registered = await seedProfile({
        email: "reg@example.test",
        name: "reg@example.test",
        linkOffsetMinutes: link9
      });
      await seedRegistration("reg@example.test", null);

      // Approved under a DIFFERENT address spelling than the login one: the
      // request names the identity it created.
      const approved = await seedProfile({
        email: "app@example.test",
        name: "app@example.test",
        linkOffsetMinutes: link9
      });
      await seedRegistration(
        "someone-else@example.test",
        identityOf.get(approved)!
      );

      const jit = await seedProfile({
        email: "jit@example.test",
        name: "jit@example.test",
        linkOffsetMinutes: link9
      });

      const dry = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
        commit: false
      });
      expect(dry.totalAffected).toBe(1);

      await runSsoJitDisplayNameBackfill(getRuntimeSql(), { commit: true });

      expect(await displayName(invited)).toBe("ina@example.test");
      expect(await displayName(revoked)).toBe("rev@example.test");
      expect(await displayName(registered)).toBe("reg@example.test");
      expect(await displayName(approved)).toBe("app@example.test");
      expect(await displayName(jit)).toBe(SSO_PLACEHOLDER_DISPLAY_NAME);
    });

    test("a soft-deleted profile is left alone, by the job and by the writer", async () => {
      const id = await seedProfile({
        email: "gone@example.test",
        name: "gone@example.test"
      });
      await getAdminSql()`
        UPDATE awcms_profiles SET deleted_at = now() WHERE id = ${id}
      `;

      const dry = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
        commit: false
      });
      expect(dry.totalAffected).toBe(0);

      const written = await withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
        neutraliseLoginIdentifierDisplayNames(tx, TENANT_A, [id], "X")
      );
      expect(written).toEqual([]);
      expect(await displayName(id)).toBe("gone@example.test");
    });

    test("only active tenants by default; --include-suspended adds suspended ones; inactive are never visited", async () => {
      const admin = getAdminSql();
      const inA = await seedProfile({
        email: "ada@example.test",
        name: "ada@example.test"
      });
      const inB = await seedProfile({
        tenantId: TENANT_B,
        providerId: PROVIDER_B,
        email: "bo@example.test",
        name: "bo@example.test"
      });
      await admin`UPDATE awcms_tenants SET status = 'suspended' WHERE id = ${TENANT_B}`;

      const byDefault = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
        commit: true
      });
      expect(byDefault.totalAffected).toBe(1);
      expect(await displayName(inA)).toBe(SSO_PLACEHOLDER_DISPLAY_NAME);
      expect(await displayName(inB)).toBe("bo@example.test");

      const dry = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
        commit: false,
        includeSuspended: true
      });
      expect(dry.totalAffected).toBe(1);
      expect(await displayName(inB)).toBe("bo@example.test");

      await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
        commit: true,
        includeSuspended: true
      });
      expect(await displayName(inB)).toBe(SSO_PLACEHOLDER_DISPLAY_NAME);

      // Inactive stays out even with the flag.
      const inC = await seedProfile({
        email: "cy@example.test",
        name: "cy@example.test"
      });
      await admin`UPDATE awcms_tenants SET status = 'inactive' WHERE id = ${TENANT_A}`;
      const withFlag = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
        commit: true,
        includeSuspended: true
      });
      expect(
        withFlag.tenants.find((t) => t.tenantId === TENANT_A)
      ).toBeUndefined();
      expect(await displayName(inC)).toBe("cy@example.test");
    });

    test("a second commit is a no-op and writes no further audit rows", async () => {
      await seedProfile({
        email: "ada@example.test",
        name: "ada@example.test"
      });

      const first = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
        commit: true
      });
      const second = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
        commit: true
      });

      expect(first.totalAffected).toBe(1);
      expect(second.totalAffected).toBe(0);
      expect(await auditCount()).toBe(1);
    });

    test("audits one row per rewrite, and no row carries any value", async () => {
      const id = await seedProfile({
        email: "ada@example.test",
        name: "ada@example.test"
      });

      await runSsoJitDisplayNameBackfill(getRuntimeSql(), { commit: true });

      const rows = (await getAdminSql()`
        SELECT resource_type, resource_id, message, attributes::text AS attributes
        FROM awcms_audit_events WHERE action = ${AUDIT_ACTION}
      `) as {
        resource_type: string;
        resource_id: string;
        message: string;
        attributes: string;
      }[];

      expect(rows).toHaveLength(1);
      expect(rows[0]!.resource_type).toBe("profile");
      expect(rows[0]!.resource_id).toBe(id);
      for (const text of [rows[0]!.message, rows[0]!.attributes]) {
        expect(text).not.toContain("@");
        expect(text).not.toContain("ada");
        expect(text).not.toContain("example.test");
      }
    });

    test("--tenant limits the pass to one tenant", async () => {
      const inA = await seedProfile({
        email: "ada@example.test",
        name: "ada@example.test"
      });
      const inB = await seedProfile({
        tenantId: TENANT_B,
        providerId: PROVIDER_B,
        email: "bo@example.test",
        name: "bo@example.test"
      });

      const result = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
        commit: true,
        tenantCode: "sso-b"
      });

      expect(result.totalAffected).toBe(1);
      expect(await displayName(inA)).toBe("ada@example.test");
      expect(await displayName(inB)).toBe(SSO_PLACEHOLDER_DISPLAY_NAME);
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
          RETURNING id, login_identifier
        )
        INSERT INTO awcms_external_identities
          (tenant_id, provider_id, identity_id, issuer, subject)
        SELECT ${TENANT_A}, ${PROVIDER_A}, i.id, 'https://idp.example.test', i.login_identifier
        FROM i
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
      expect(await auditCount(TENANT_A)).toBe(450);
    });

    test("a tenant whose pass fails is reported and rolled back, and the others still run", async () => {
      const admin = getAdminSql();
      const inA = await seedProfile({
        email: "ada@example.test",
        name: "ada@example.test"
      });
      const inB = await seedProfile({
        tenantId: TENANT_B,
        providerId: PROVIDER_B,
        email: "bo@example.test",
        name: "bo@example.test"
      });

      // Make tenant A's audit insert fail: the rewrite and its audit row must
      // commit together, so A's profile has to roll back with it.
      await admin.unsafe(`
        CREATE OR REPLACE FUNCTION public.t1901_fail() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'forced audit failure'; END $$ LANGUAGE plpgsql
      `);
      await admin.unsafe(`
        CREATE TRIGGER t1901_fail BEFORE INSERT ON awcms_audit_events
        FOR EACH ROW WHEN (NEW.tenant_id = '${TENANT_A}')
        EXECUTE FUNCTION public.t1901_fail()
      `);

      try {
        const result = await runSsoJitDisplayNameBackfill(getRuntimeSql(), {
          commit: true
        });

        expect(result.failedTenants).toBe(1);
        const failed = result.tenants.find((t) => t.tenantId === TENANT_A)!;
        expect(failed.error).toBeTruthy();
        // The SQLSTATE of the forced `RAISE EXCEPTION` (P0001), and nothing
        // else of the error: the report must never carry a message or a value.
        expect(failed.sqlState).toBe("P0001");
        expect(JSON.stringify(failed)).not.toContain("forced audit failure");
        expect(
          result.tenants.find((t) => t.tenantId === TENANT_B)?.error
        ).toBeUndefined();
        expect(await displayName(inA)).toBe("ada@example.test");
        expect(await displayName(inB)).toBe(SSO_PLACEHOLDER_DISPLAY_NAME);
      } finally {
        await admin.unsafe(
          `DROP TRIGGER IF EXISTS t1901_fail ON awcms_audit_events`
        );
        await admin.unsafe(`DROP FUNCTION IF EXISTS public.t1901_fail()`);
      }
    });
  });

  describe("the write guard (neutraliseLoginIdentifierDisplayNames)", () => {
    test("a profile renamed between the SELECT and the UPDATE is left alone", async () => {
      const id = await seedProfile({
        email: "ada@example.test",
        name: "ada@example.test"
      });
      await getAdminSql()`
        UPDATE awcms_profiles
        SET display_name = 'Ada L.', updated_at = now() + interval '1 second'
        WHERE id = ${id}
      `;

      const written = await withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
        neutraliseLoginIdentifierDisplayNames(tx, TENANT_A, [id], "X")
      );

      expect(written).toEqual([]);
      expect(await displayName(id)).toBe("Ada L.");
    });

    test("a never-edited profile whose name is NOT the address is left alone", async () => {
      const id = await seedProfile({
        email: "ada@example.test",
        name: "Ada Lovelace"
      });

      const written = await withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
        neutraliseLoginIdentifierDisplayNames(tx, TENANT_A, [id], "X")
      );

      expect(written).toEqual([]);
      expect(await displayName(id)).toBe("Ada Lovelace");
    });

    test("an edited profile whose name still equals the address is left alone", async () => {
      const id = await seedProfile({
        email: "ada@example.test",
        name: "ada@example.test",
        edited: true
      });

      const written = await withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
        neutraliseLoginIdentifierDisplayNames(tx, TENANT_A, [id], "X")
      );

      expect(written).toEqual([]);
      expect(await displayName(id)).toBe("ada@example.test");
    });

    test("a profile of another tenant is out of reach", async () => {
      const inB = await seedProfile({
        tenantId: TENANT_B,
        providerId: PROVIDER_B,
        email: "bo@example.test",
        name: "bo@example.test"
      });

      const written = await withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
        neutraliseLoginIdentifierDisplayNames(tx, TENANT_A, [inB], "X")
      );

      expect(written).toEqual([]);
      expect(await displayName(inB)).toBe("bo@example.test");
    });

    test("an organization profile is never rewritten", async () => {
      const admin = getAdminSql();
      const org = (await admin`
        INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
        VALUES (${TENANT_A}, 'organization', 'org@example.test') RETURNING id
      `) as { id: string }[];
      await admin`
        INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
        VALUES (${TENANT_A}, ${org[0]!.id}, 'org@example.test', 'x')
      `;

      const written = await withTenantOrThrow(getRuntimeSql(), TENANT_A, (tx) =>
        neutraliseLoginIdentifierDisplayNames(tx, TENANT_A, [org[0]!.id], "X")
      );

      expect(written).toEqual([]);
    });
  });
});
