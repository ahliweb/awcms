/**
 * Issue #2437, ADR-0208: access taken away after a backup stays taken away once
 * the backup is restored and `erasures:replay` has run. A backup is taken, four
 * kinds of access are revoked, the list is exported, the backup is restored into
 * a copy and the command runs against that copy as `awcms_app`.
 *
 * Gated on `DATABASE_URL`, `psql`, `pg_dump` and `pg_restore`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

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
  policy: "",
  extraScope: "",
  keptScope: "",
  lastScope: "",
  credential: "",
  grant: ""
};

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

function replay(...args: string[]) {
  const result = Bun.spawnSync(
    [
      process.execPath,
      path.join(ROOT, "scripts", "erasure-replay.ts"),
      `--list=${file(/\.erasures\.jsonl$/)}`,
      `--backup=${file(/\.dump$/)}`,
      `--actor=revoke-2437:${world.owner.tenantUserId}`,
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

/** The count line the command prints for one kind. */
const counted = (kind: string, counts: string) => `${kind}: ${counts}`;

/** What the restored copy lets the people do. */
async function access(): Promise<Record<string, unknown>> {
  const [row] = (await live`
    SELECT
      (SELECT status FROM awcms_access_policies WHERE id = ${ids.policy}) AS policy,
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

async function seedUser(name: string): Promise<string> {
  const [row] = (await admin()`
    WITH profile AS (
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${world.tenantId}, 'person', ${name}) RETURNING id
    ), identity AS (
      INSERT INTO awcms_identities
        (tenant_id, profile_id, login_identifier, password_hash)
      SELECT ${world.tenantId}::uuid, id, ${`${name}@example.test`}, 'hash'
      FROM profile RETURNING id
    )
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    SELECT ${world.tenantId}::uuid, id FROM identity RETURNING id
  `) as { id: string }[];

  return row!.id;
}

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

  ids.policy = policy!.id;
  ids.credential = credential!.id;
  ids.grant = grant!.id;
  ids.extraScope = await seedScope(member);
  ids.keptScope = await seedScope(member);
  ids.lastScope = await seedScope(single);
}

async function revokeAccess(): Promise<void> {
  const actor = world.owner.tenantUserId;

  await admin()`
    UPDATE awcms_access_policies
    SET status = 'revoked', revoked_at = now()
    WHERE id = ${ids.policy}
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
  extra_scope: "active",
  kept_scope: "active",
  last_scope: "active",
  credential_revoked: false,
  grant_revoked: false
};

// The last limit of a person stays, and is left for the operator.
const REPLAYED = {
  policy: "revoked",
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

    // The name of a backup holds whole seconds.
    await Bun.sleep(1100);
    script("backup-postgres.sh");
    await Bun.sleep(1100);
    await revokeAccess();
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

  test("a dry run names what it would revoke and changes nothing", async () => {
    if (!world) return;
    const run = replay();

    expect(run.output).toContain(counted(POLICY, "would_revoke=1"));
    expect(run.output).toContain(
      counted(SCOPE, "would_revoke=1 would_widen=1")
    );
    expect(run.output).toContain(counted(MACHINE, "would_revoke=1"));
    expect(run.output).toContain(counted(GRANT, "would_revoke=1"));
    expect(run.output).toContain("last scope limit");
    expect(run.exitCode).toBe(2);
    expect(await access()).toEqual(ACTIVE);
  });

  test("apply revokes, and a second run changes nothing", async () => {
    if (!world) return;
    const run = replay("--apply");

    expect(run.output).not.toContain("failed");
    expect(run.output).toContain(counted(POLICY, "revoked=1"));
    expect(run.exitCode).toBe(2);
    expect(await access()).toEqual(REPLAYED);

    const again = replay("--apply");

    expect(again.output).toContain(counted(POLICY, "already=1"));
    expect(again.output).toContain(counted(SCOPE, "already=1 would_widen=1"));
    expect(again.output).toContain(counted(MACHINE, "already=1"));
    expect(again.output).toContain(counted(GRANT, "already=1"));
    expect(await access()).toEqual(REPLAYED);

    const [audits] = (await live`
      SELECT count(*)::int AS n FROM awcms_audit_events
      WHERE action = 'access.revocation_replayed'
    `) as { n: number }[];

    expect(audits!.n).toBe(4);
  });
});
