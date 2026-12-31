/**
 * Issue #2437, ADR-0208 and ADR-0209: access taken away after a backup stays taken away once
 * the backup is restored and `erasures:replay` has run. A backup is taken, four
 * kinds of access are revoked, the list is exported, the backup is restored into
 * a copy and the command runs against that copy as `awcms_app`. A password and a
 * second factor changed after the backup do not work again either.
 *
 * Gated on `DATABASE_URL`, `psql`, `pg_dump` and `pg_restore`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { hashPassword, verifyPassword } from "../../src/lib/auth/password";
import { hashResetToken } from "../../src/lib/auth/reset-token";
import {
  deleteRecoveryCodesForPrincipal,
  disableLiveFactors,
  insertRecoveryCodeHash
} from "../../src/modules/identity-access/application/principal-mfa-store";
import {
  promotePrincipalCredential,
  setPrincipalCredential
} from "../../src/modules/identity-access/application/principal-store";
import {
  appRoleUrlForDatabase,
  ensureHandlerDatabaseReady,
  integrationEnabled,
  resetHandlerDatabase,
  setupIntegrationDatabase,
  teardownHandlerDatabase,
  teardownIntegrationDatabase
} from "./harness";
import {
  createCrmFixture,
  restoreCrmEnv,
  useCrmEnv
} from "./crm-leads-fixture";

const ROOT = path.join(import.meta.dir, "..", "..");
const LIVE = "revocation_replay_2437";
const fx = createCrmFixture("revoke-2437");
const { admin } = fx;

const tools = ["psql", "pg_dump", "pg_restore"].every((t) => Bun.which(t));
const suite = integrationEnabled && tools ? describe : describe.skip;

let directory = "";
let live: Bun.SQL;
let world: Awaited<ReturnType<typeof fx.buildBase>>;
const ids = {
  outsider: "",
  partner: "",
  expiredGrant: "",
  ownerPolicy: "",
  policy: "",
  extraScope: "",
  keptScope: "",
  lastScope: "",
  credential: "",
  grant: ""
};

const OLD_PASSWORD = "the old password 2437";
const NEW_PASSWORD = "the new password 2437";
/** Who changed what after the backup. */
const people = { password: "", mfa: "", promoted: "", unchanged: "" };
const users = { password: "" };

const liveUrl = () =>
  Object.assign(new URL(process.env.DATABASE_URL!), {
    pathname: `/${LIVE}`
  }).toString();

const baseEnv = () => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: process.env.HOME ?? "/tmp",
  BACKUP_DIR: directory
});

function script(name: string) {
  const result = Bun.spawnSync(
    ["bash", path.join(ROOT, "deploy", "backup", name)],
    { env: { ...baseEnv(), DATABASE_URL: process.env.DATABASE_URL! } }
  );

  expect(result.stderr.toString()).not.toContain("ERROR");
  expect(result.exitCode).toBe(0);
}

const file = (pattern: RegExp) =>
  path.join(
    directory,
    readdirSync(directory)
      .filter((name) => pattern.test(name))
      .sort()
      .at(-1)!
  );

function replayAs(actor: string, ...args: string[]) {
  const result = Bun.spawnSync(
    [
      process.execPath,
      path.join(ROOT, "scripts", "erasure-replay.ts"),
      `--list=${file(/\.erasures\.jsonl$/)}`,
      `--backup=${file(/\.dump$/)}`,
      `--actor=revoke-2437:${actor}`,
      ...args
    ],
    {
      cwd: ROOT,
      env: {
        ...baseEnv(),
        DATABASE_URL: appRoleUrlForDatabase(LIVE),
        ERASURE_REPLAY_OWNER_DATABASE_URL: liveUrl(),
        BACKUP_ALLOW_PLAINTEXT: "1"
      }
    }
  );

  return {
    exitCode: result.exitCode,
    output: result.stdout.toString() + result.stderr.toString()
  };
}

const POLICY = "access_policy_revoked";
const SCOPE = "scope_assignment_revoked";
const MACHINE = "machine_credential_revoked";
const GRANT = "delegated_grant_revoked";
const SIGN_IN = "password_changed";
const FACTOR = "mfa_changed";

const replay = (...args: string[]) =>
  replayAs(world.owner.tenantUserId, ...args);

/** The count line the command prints for one kind. */
const counted = (kind: string, counts: string) => `${kind}: ${counts}`;

/** What the restored copy lets the people do. */
async function access(): Promise<Record<string, unknown>> {
  const [row] = (await live`
    SELECT
      (SELECT status FROM awcms_access_policies WHERE id = ${ids.policy}) AS policy,
      (SELECT status FROM awcms_access_policies
        WHERE id = ${ids.ownerPolicy}) AS owner_policy,
      (SELECT status FROM awcms_business_scope_assignments
        WHERE id = ${ids.extraScope}) AS extra_scope,
      (SELECT status FROM awcms_business_scope_assignments
        WHERE id = ${ids.keptScope}) AS kept_scope,
      (SELECT status FROM awcms_business_scope_assignments
        WHERE id = ${ids.lastScope}) AS last_scope,
      (SELECT revoked_at IS NOT NULL FROM awcms_machine_credentials
        WHERE id = ${ids.credential}) AS credential_revoked,
      (SELECT revoked_at IS NOT NULL FROM awcms_delegated_access_grants
        WHERE id = ${ids.grant}) AS grant_revoked
  `) as Record<string, unknown>[];

  return { ...row! };
}

async function seedUser(
  name: string,
  tenantId: string = world.tenantId
): Promise<string> {
  const [row] = (await admin()`
    WITH profile AS (
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${tenantId}, 'person', ${name}) RETURNING id
    ), identity AS (
      INSERT INTO awcms_identities
        (tenant_id, profile_id, login_identifier, password_hash)
      SELECT ${tenantId}::uuid, id, ${`${name}@example.test`}, 'hash'
      FROM profile RETURNING id
    )
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    SELECT ${tenantId}::uuid, id FROM identity RETURNING id
  `) as { id: string }[];

  return row!.id;
}

/** A person with the old password, a live second factor and one recovery code. */
async function seedPerson(
  name: string,
  promoted = true
): Promise<{ principalId: string; tenantUserId: string }> {
  const tenantUserId = await seedUser(name);
  const hash = await hashPassword(OLD_PASSWORD);

  return admin().begin(async (tx) => {
    await tx`SELECT set_config('app.current_tenant_id', ${world.tenantId}, true)`;
    const [principal] = (await tx`
      INSERT INTO awcms_principals (email_normalized, password_hash)
      VALUES (${`${name}@example.test`}, ${promoted ? hash : null})
      RETURNING id
    `) as { id: string }[];

    await tx`
      UPDATE awcms_identities
      SET principal_id = ${principal!.id}, password_hash = ${hash}
      WHERE login_identifier = ${`${name}@example.test`}
    `;
    await tx`
      INSERT INTO awcms_principal_mfa_factors
        (principal_id, secret_ciphertext, status, activated_at)
      VALUES (${principal!.id}, 'not-used', 'active', now())
    `;
    await insertRecoveryCodeHash(tx, principal!.id, `code-${name}`);

    return { principalId: principal!.id, tenantUserId };
  });
}

/** As the application: in a transaction of the tenant. */
const inTenant = <T>(fn: (tx: Bun.SQL) => Promise<T>, sql = admin()) =>
  sql.begin(async (tx) => {
    await tx`SELECT set_config('app.current_tenant_id', ${world.tenantId}, true)`;
    return fn(tx);
  });

async function changeCredentials(): Promise<void> {
  // Twice: each change is an entry of its own.
  for (const password of ["one in between 2437", NEW_PASSWORD]) {
    const hash = await hashPassword(password);

    await inTenant((tx) => setPrincipalCredential(tx, people.password, hash));
  }
  await inTenant(async (tx) => {
    await disableLiveFactors(tx, people.mfa, new Date(), null);
    await deleteRecoveryCodesForPrincipal(tx, people.mfa);
  });

  // The first sign-in copies the unchanged hash: not a change.
  const same = await hashPassword(OLD_PASSWORD);

  await inTenant((tx) => promotePrincipalCredential(tx, people.promoted, same));

  // The backup does not know this person.
  const later = await seedPerson("after-backup");

  await inTenant((tx) => setPrincipalCredential(tx, later.principalId, same));
}

/** What still works in the restored copy. */
async function credentials(principalId: string) {
  const [row] = (await live`
    SELECT p.password_hash,
      (SELECT count(*)::int FROM awcms_principal_mfa_factors f
        WHERE f.principal_id = p.id AND f.status = 'active') AS factors,
      (SELECT count(*)::int FROM awcms_principal_mfa_recovery_codes c
        WHERE c.principal_id = p.id) AS codes
    FROM awcms_principals p WHERE p.id = ${principalId}
  `) as { password_hash: string | null; factors: number; codes: number }[];

  return {
    oldPassword:
      row!.password_hash !== null &&
      (await verifyPassword(OLD_PASSWORD, row!.password_hash)),
    // An empty one would make sign-in accept the hash of the identity.
    empty: row!.password_hash === null,
    factors: row!.factors,
    codes: row!.codes
  };
}

/** The people a restore asks for a new second factor. */
async function reenrollmentMarks(): Promise<string[]> {
  const rows = (await live`
    SELECT id FROM awcms_principals
    WHERE mfa_reenrollment_required_at IS NOT NULL
  `) as { id: string }[];

  return rows.map((row) => row.id);
}

const INTACT = { oldPassword: true, empty: false, factors: 1, codes: 1 };

async function seedScope(holder: string): Promise<string> {
  const [row] = (await admin()`
    INSERT INTO awcms_business_scope_assignments
      (tenant_id, tenant_user_id, scope_type, scope_id,
       granted_by_tenant_user_id)
    VALUES (${world.tenantId}, ${holder}, 'office', ${crypto.randomUUID()},
            ${world.owner.tenantUserId})
    RETURNING id
  `) as { id: string }[];

  return row!.id;
}

async function seedAccess(): Promise<void> {
  const member = await seedUser("member");
  const single = await seedUser("single");
  const [role] = (await admin()`
    INSERT INTO awcms_roles (tenant_id, role_code, role_name)
    VALUES (${world.tenantId}, 'revoke_replay', 'Replay') RETURNING id
  `) as { id: string }[];
  const [policy] = (await admin()`
    INSERT INTO awcms_access_policies
      (tenant_id, tenant_user_id, role_id, scope_id)
    VALUES (${world.tenantId}, ${member}, ${role!.id}, ${world.tenantId})
    RETURNING id
  `) as { id: string }[];
  const [credential] = (await admin()`
    INSERT INTO awcms_machine_credentials
      (tenant_id, tenant_user_id, name, token_hash, allowed_permission_keys,
       expires_at, created_by_tenant_user_id)
    VALUES (${world.tenantId}, ${member}, 'replay',
            ${`mc-sha256:${"a".repeat(64)}`},
            ARRAY['crm_leads.leads.read'], now() + interval '7 days',
            ${world.owner.tenantUserId})
    RETURNING id
  `) as { id: string }[];
  const [partner] = (await admin()`
    INSERT INTO awcms_tenants (tenant_code, tenant_name)
    VALUES ('revoke-partner', 'Invented Partner') RETURNING id
  `) as { id: string }[];

  await admin()`
    INSERT INTO awcms_partners
      (tenant_id, partner_tenant_id, partner_code, display_name)
    VALUES (${world.tenantId}, ${partner!.id}, 'revoke-partner',
            'Invented Partner')
  `;
  await admin()`
    INSERT INTO awcms_partner_managed_tenants
      (tenant_id, partner_tenant_id, engaged_by_tenant_user_id)
    VALUES (${world.tenantId}, ${partner!.id}, ${world.owner.tenantUserId})
  `;
  const [grant] = (await admin()`
    INSERT INTO awcms_delegated_access_grants
      (tenant_id, partner_tenant_id, role_id, approved_by_tenant_user_id,
       purpose, access_code_hash, expires_at)
    VALUES (${world.tenantId}, ${partner!.id}, ${role!.id},
            ${world.owner.tenantUserId}, 'support', 'replay-code',
            now() + interval '7 days')
    RETURNING id
  `) as { id: string }[];

  const [expiring] = (await admin()`
    INSERT INTO awcms_delegated_access_grants
      (tenant_id, partner_tenant_id, role_id, approved_by_tenant_user_id,
       purpose, access_code_hash, expires_at)
    VALUES (${world.tenantId}, ${partner!.id}, ${role!.id},
            ${world.owner.tenantUserId}, 'support', 'replay-code-expiring',
            now() + interval '7 days')
    RETURNING id
  `) as { id: string }[];
  const [ownerPolicy] = (await admin()`
    SELECT p.id FROM awcms_access_policies p
    JOIN awcms_roles r ON r.id = p.role_id
    WHERE p.tenant_id = ${world.tenantId} AND r.role_code = 'owner'
      AND p.tenant_user_id = ${world.owner.tenantUserId}
  `) as { id: string }[];

  ids.outsider = await seedUser("outsider", partner!.id);
  ids.partner = partner!.id;
  ids.expiredGrant = expiring!.id;
  ids.ownerPolicy = ownerPolicy!.id;
  ids.policy = policy!.id;
  ids.credential = credential!.id;
  ids.grant = grant!.id;
  ids.extraScope = await seedScope(member);
  ids.keptScope = await seedScope(member);
  ids.lastScope = await seedScope(single);
}

async function revokeAccess(): Promise<void> {
  const actor = world.owner.tenantUserId;

  for (const id of [ids.policy, ids.ownerPolicy]) {
    await admin()`
      UPDATE awcms_access_policies
      SET status = 'revoked', revoked_at = now()
      WHERE id = ${id}
    `;
  }
  // As the expiry sweep of sql/142 writes it: not a revocation to repeat.
  await admin()`
    UPDATE awcms_delegated_access_grants
    SET revoked_at = now(), revoke_reason = 'expired'
    WHERE id = ${ids.expiredGrant}
  `;
  for (const id of [ids.extraScope, ids.lastScope]) {
    await admin()`
      UPDATE awcms_business_scope_assignments
      SET status = 'revoked', revoked_at = now(),
          revoked_by_tenant_user_id = ${actor}
      WHERE id = ${id}
    `;
  }
  await admin()`
    UPDATE awcms_machine_credentials
    SET revoked_at = now(), revoked_by_tenant_user_id = ${actor}
    WHERE id = ${ids.credential}
  `;
  await admin()`
    UPDATE awcms_delegated_access_grants
    SET revoked_at = now(), revoked_by_tenant_user_id = ${actor}
    WHERE id = ${ids.grant}
  `;
}

const ACTIVE = {
  policy: "active",
  owner_policy: "active",
  extra_scope: "active",
  kept_scope: "active",
  last_scope: "active",
  credential_revoked: false,
  grant_revoked: false
};

// The last limit of a person stays, and is left for the operator.
const REPLAYED = {
  policy: "revoked",
  owner_policy: "revoked",
  extra_scope: "revoked",
  kept_scope: "active",
  last_scope: "active",
  credential_revoked: true,
  grant_revoked: true
};

suite("erasures:replay repeats revocations (Issue #2437)", () => {
  beforeAll(async () => {
    if (!(await ensureHandlerDatabaseReady())) return;

    // Gives awcms_app its login.
    await setupIntegrationDatabase();
    useCrmEnv();
    await resetHandlerDatabase();
    world = await fx.buildBase("revoke-2437");
    directory = mkdtempSync(path.join(tmpdir(), "revoke-"));
    await seedAccess();

    const person = await seedPerson("password-changed");

    people.password = person.principalId;
    users.password = person.tenantUserId;
    people.mfa = (await seedPerson("mfa-changed")).principalId;
    people.promoted = (await seedPerson("promoted", false)).principalId;
    people.unchanged = (await seedPerson("unchanged")).principalId;

    // The name of a backup holds whole seconds.
    await Bun.sleep(1100);
    script("backup-postgres.sh");
    await Bun.sleep(1100);
    await revokeAccess();
    await changeCredentials();
    script("export-erasures.sh");

    await admin().unsafe(`DROP DATABASE IF EXISTS ${LIVE} WITH (FORCE)`);
    await admin().unsafe(`CREATE DATABASE ${LIVE}`);
    const restored = Bun.spawnSync(
      ["pg_restore", `--dbname=${liveUrl()}`, file(/\.dump$/)],
      { env: baseEnv() }
    );
    expect(restored.exitCode).toBe(0);
    live = new Bun.SQL(liveUrl());
  }, 300_000);

  afterAll(async () => {
    if (!world) return;
    await live?.close();
    await admin().unsafe(`DROP DATABASE IF EXISTS ${LIVE} WITH (FORCE)`);
    rmSync(directory, { recursive: true, force: true });
    restoreCrmEnv();
    await teardownHandlerDatabase();
    await teardownIntegrationDatabase();
  });

  test("the backfill lists the revocations once, without expiries", async () => {
    if (!world) return;
    const listed = async () =>
      [
        ...((await admin()`
          SELECT target_id FROM awcms_executed_erasures
          WHERE tenant_id = ${world.tenantId} AND right(kind, 8) = '_revoked'
        `) as { target_id: string }[])
      ]
        .map((row) => row.target_id)
        .sort();
    const revoked = [
      ids.policy,
      ids.ownerPolicy,
      ids.extraScope,
      ids.lastScope,
      ids.credential,
      ids.grant
    ].sort();

    // Written by the triggers.
    expect(await listed()).toEqual(revoked);

    await admin()`
      DELETE FROM awcms_executed_erasures WHERE right(kind, 8) = '_revoked'
    `;
    const migration = readFileSync(
      path.join(
        ROOT,
        "sql",
        "1331_awcms_executed_erasures_revocations_backfill.sql"
      ),
      "utf8"
    );
    await admin().unsafe(migration);
    await admin().unsafe(migration);

    expect(await listed()).toEqual(revoked);
  });

  test("a change without a tenant is refused, so none goes unrecorded", async () => {
    if (!world) return;
    const attempt = admin()`
      UPDATE awcms_principals SET password_hash = 'x'
      WHERE id = ${people.unchanged}
    `;

    expect(
      await attempt.then(
        () => "written",
        (e) => e.errno
      )
    ).toBe("42501");
  });

  test("the migration links an account that has no principal, with a repeatable id", async () => {
    if (!world) return;
    const links = await Bun.file(
      path.join(ROOT, "sql/1372_awcms_identities_link_remaining_principals.sql")
    ).text();
    const undo = new Error("undo");
    let rows: { id: string; principal_id: string }[] = [];

    await seedUser("unlinked");
    await seedUser("unlinked", ids.partner);
    await admin()
      .begin(async (tx) => {
        await tx.unsafe(links);
        rows = await tx`
          SELECT id, principal_id FROM awcms_identities
          WHERE login_identifier = 'unlinked@example.test'
          ORDER BY id::text
        `;
        throw undo;
      })
      .catch((error) => {
        if (error !== undo) throw error;
      });

    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.principal_id)).toEqual([
      rows[0]!.id,
      rows[0]!.id
    ]);

    // Two accounts of one tenant with one address: a person decides.
    await seedUser("UNLINKED");

    const refused = admin().begin((tx) => tx.unsafe(links));

    expect(
      await refused.then(
        () => "linked",
        (error) => String(error.message)
      )
    ).toContain("more than one account of one tenant");
  });

  test("a backup from before the triggers is reported as open", async () => {
    if (!world) return;
    const openOf = (output: string) =>
      Number(/^open: (\d+)$/m.exec(output)?.[1]);
    const recorded = replay();
    const migration = "1370_awcms_executed_erasures_credential_changes.sql";
    const applied = (at: string) => live`
      UPDATE awcms_schema_migrations SET executed_at = ${at}::timestamptz
      WHERE migration_name = ${migration}
    `;
    const [row] = (await live`
      SELECT executed_at::text AS at FROM awcms_schema_migrations
      WHERE migration_name = ${migration}
    `) as { at: string }[];

    await applied("infinity");
    const older = replay();
    await applied(row!.at);

    expect(recorded.output).not.toContain("older than sql/1370");
    expect(older.output).toContain("older than sql/1370");
    expect(openOf(older.output)).toBe(openOf(recorded.output) + 1);
    expect(older.exitCode).toBe(2);
  });

  test("a dry run names what it would revoke and changes nothing", async () => {
    if (!world) return;
    const run = replay();

    expect(run.output).toContain(counted(POLICY, "would_revoke=2"));
    expect(run.output).toContain(
      counted(SCOPE, "would_revoke=1 would_widen=1")
    );
    expect(run.output).toContain(counted(MACHINE, "would_revoke=1"));
    expect(run.output).toContain(counted(GRANT, "would_revoke=1"));
    expect(run.output).toContain("last scope limit");
    expect(run.output).toContain(counted(SIGN_IN, "would_revoke=2 manual=1"));
    expect(run.output).toContain(
      counted(FACTOR, "would_revoke=1 already=4 manual=1")
    );
    expect(run.output).toContain("not in the restored database under this id");
    expect(run.exitCode).toBe(2);
    expect(await access()).toEqual(ACTIVE);
    expect(await credentials(people.password)).toEqual(INTACT);
    expect(await credentials(people.mfa)).toEqual(INTACT);
    expect(await reenrollmentMarks()).toEqual([]);
  });

  test("a user of another tenant cannot be the actor", async () => {
    if (!world) return;
    const run = replayAs(ids.outsider, "--apply");

    expect(run.output).toContain(counted(POLICY, "actor_not_allowed=2"));
    expect(run.output).toContain(counted(SCOPE, "actor_not_allowed=2"));
    expect(run.output).toContain(counted(MACHINE, "actor_not_allowed=1"));
    expect(run.output).toContain(counted(GRANT, "actor_not_allowed=1"));
    expect(run.exitCode).toBe(2);
    expect(await access()).toEqual(ACTIVE);
  });

  test("apply revokes, and a second run changes nothing", async () => {
    if (!world) return;
    const run = replay("--apply");

    expect(run.output).not.toContain("failed");
    expect(run.output).not.toContain("holds no revocation");
    expect(run.output).toContain("has no active user with the owner role");
    expect(run.output).toContain(counted(POLICY, "revoked=2"));
    expect(run.output).toContain(counted(SIGN_IN, "revoked=2 manual=1"));
    expect(run.output).toContain(counted(FACTOR, "revoked=1"));
    expect(run.exitCode).toBe(2);
    expect(await access()).toEqual(REPLAYED);
    expect(await credentials(people.password)).toEqual({
      ...INTACT,
      oldPassword: false
    });
    expect(await credentials(people.mfa)).toEqual({
      oldPassword: false,
      empty: false,
      factors: 0,
      codes: 0
    });
    expect(await credentials(people.unchanged)).toEqual(INTACT);
    // Only the change of the second factor asks for a new one (ADR-0209).
    expect(await reenrollmentMarks()).toEqual([people.mfa]);
    expect(await credentials(people.promoted)).toMatchObject({
      empty: true,
      factors: 1
    });

    // The person sets a password again. A second run leaves it alone.
    const hash = await hashPassword(NEW_PASSWORD);

    await inTenant(
      (tx) => setPrincipalCredential(tx, people.password, hash),
      live
    );

    const again = replay("--apply");

    expect(again.output).toContain(counted(POLICY, "already=2"));
    expect(again.output).toContain(counted(SCOPE, "already=1 would_widen=1"));
    expect(again.output).toContain(counted(MACHINE, "already=1"));
    expect(again.output).toContain(counted(GRANT, "already=1"));
    expect(again.output).toContain(counted(SIGN_IN, "already=2"));
    // With the four codes issued before the backup.
    expect(again.output).toContain(counted(FACTOR, "already=5"));
    expect(await access()).toEqual(REPLAYED);

    const [kept] = (await live`
      SELECT password_hash FROM awcms_principals WHERE id = ${people.password}
    `) as { password_hash: string }[];

    expect(kept!.password_hash).toBe(hash);

    const [audits] = (await live`
      SELECT count(*)::int AS n FROM awcms_audit_events
      WHERE action = 'access.revocation_replayed'
    `) as { n: number }[];

    expect(audits!.n).toBe(5);
  });

  test("the operator can print a one-time reset link, and it is audited", async () => {
    if (!world) return;
    const link = (user: string, appUrl = "https://awcms.example.test") => {
      const result = Bun.spawnSync(
        [
          process.execPath,
          path.join(ROOT, "scripts", "identity-reset-link.ts"),
          "--tenant=revoke-2437",
          `--user=${user}`
        ],
        {
          cwd: ROOT,
          env: {
            ...baseEnv(),
            DATABASE_URL: appRoleUrlForDatabase(LIVE),
            APP_URL: appUrl,
            AUTH_URL_PARAM_ENCRYPTION_KEY: ""
          }
        }
      );

      return { exitCode: result.exitCode, output: result.stdout.toString() };
    };
    const issued = link(users.password);
    const token = /reset-password\?token=([^&\s]+)&tenantId=/.exec(
      issued.output
    )?.[1];

    expect(issued.exitCode).toBe(0);

    const [row] = (await live`
      SELECT used_at IS NULL AND expires_at > now() AS usable
      FROM awcms_password_reset_tokens
      WHERE token_hash = ${hashResetToken(decodeURIComponent(token!))}
    `) as { usable: boolean }[];
    const [audit] = (await live`
      SELECT attributes::text AS attributes FROM awcms_audit_events
      WHERE action = 'password_reset_link_issued'
    `) as { attributes: string }[];

    expect(row!.usable).toBe(true);
    expect(audit!.attributes).toContain(users.password);
    expect(audit!.attributes).not.toContain(token!);

    // An account of another tenant gets none.
    const foreign = link(ids.outsider);

    expect(foreign.exitCode).toBe(1);
    expect(foreign.output).toBe("");

    // Without the public address the link would point at a local one.
    const noAddress = link(users.password, "");

    expect(noAddress.exitCode).toBe(1);
    expect(noAddress.output).toBe("");
  });
});
