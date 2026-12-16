/**
 * The `crm-leads:contacts:rekey` job against a real PostgreSQL (Issue #1683,
 * ADR-0153 section 5, sql/954).
 *
 * Every connection that exercises the job logs in AS `awcms_crm_lead_rekey` (the
 * dedicated role of the job), never `SET ROLE` from a superuser: the guard
 * trigger reads `current_user`, the floors are per role, and the role's grants
 * are the point. The fixture is written by the superuser of the throwaway
 * database with triggers and foreign keys off; every assertion runs with the
 * guards ON.
 *
 * What each test would catch if a control were broken (shown red in the PR):
 *
 * - the exception removed from `awcms_crm_lead_contact_points_guard` (sql/954)
 *   -> "rekeys every live contact point ..." (the role is refused its UPDATE).
 * - the exception widened to any role -> "no other role may edit a live
 *   contact value" (the superuser's UPDATE succeeds).
 * - the guard no longer refusing a changed `value_masked` for the role, or the
 *   column grant widened -> "the role is bounded to the two value columns".
 * - the selection dropped -> "is idempotent and resumable"; the
 *   compare-and-swap dropped -> tests/crm-leads-contact-rekey.test.ts.
 * - the tenant predicate dropped from the batch -> "one tenant per transaction".
 * - the audit policy of sql/954 widened or removed -> "the audit insert is
 *   bound".
 * - the lock dropped from the batch SELECT (or the compare-and-swap) -> "a
 *   revoke or erase that waits on the batch's lock".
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
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import {
  CRM_LEAD_REKEY_FLOOR_POLICIES,
  checkCrmLeadRekeyRole
} from "../../scripts/lib/crm-lead-rekey-readiness";
import { pinPolicyExpression } from "../../scripts/security-readiness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import {
  decryptFieldToString,
  encryptField,
  keyedHash,
  keyedHashCandidates,
  keyedHashPrimary,
  parseKeyRing,
  type KeyRing
} from "../../src/lib/security/field-encryption";
import {
  countContactPointKeyIds,
  rekeyContactPointsBatch,
  rekeyContactPointsForTenant,
  rekeyContactPointsInTransaction
} from "../../src/modules/crm-leads/application/contact-point-rekey";
import { lookupByContact } from "../../src/modules/crm-leads/application/lead-directory";
import type { CrmLeadsRings } from "../../src/modules/crm-leads/domain/crm-leads-config";
import {
  CONTACT_POINT_AAD_PURPOSE,
  contactPointHashPurpose,
  type ContactPointKind
} from "../../src/modules/crm-leads/domain/crm-leads-constants";

const suite = integrationEnabled ? describe : describe.skip;

const ROLE = "awcms_crm_lead_rekey";
const PASSWORD = "integration_crm_lead_rekey_job_password";

const T1 = "e1683000-0000-4000-8000-00000000000a";
const T2 = "e1683000-0000-4000-8000-00000000000b";

function material(seed: number): string {
  return Buffer.from(
    Array.from({ length: 32 }, (_, index) => (index * seed + 5) % 251)
  ).toString("base64");
}

function ring(entries: [string, number][]): KeyRing {
  const parsed = parseKeyRing(
    entries.map(([id, seed]) => `${id}:${material(seed)}`).join(","),
    "TEST_RING",
    { exactBytes: 32, strictBase64: true }
  );

  if (!parsed.ok) throw new Error(parsed.reason);

  return parsed;
}

// The ring BEFORE the rotation (what wrote the fixture) and AFTER it (the new
// key first, the old one still readable).
const OLD: CrmLeadsRings = {
  encryption: ring([["k1", 7]]),
  hash: ring([["h1", 11]])
};
const NEW: CrmLeadsRings = {
  encryption: ring([
    ["k2", 13],
    ["k1", 7]
  ]),
  hash: ring([
    ["h2", 17],
    ["h1", 11]
  ])
};

let jobSql: Bun.SQL | undefined;
let jobUrl = "";

const sql = () => jobSql!;

type PointSpec = {
  tenant?: string;
  lead?: string;
  kind?: ContactPointKind;
  platform?: string | null;
  value: string;
  revoked?: boolean;
  erased?: boolean;
  rings?: CrmLeadsRings;
  /** Overrides, for the corrupt-row cases. */
  encrypted?: string;
  hash?: string;
};

const leads: Record<string, string> = {};

async function seedTenant(tenant: string, code: string): Promise<void> {
  await getAdminSql()`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name, status)
    VALUES (${tenant}, ${code}, ${code}, 'active')
  `;
}

/** A lead row with the guards and foreign keys off (the fixture is not what is under test). */
async function seedLead(tenant: string, name: string): Promise<string> {
  const key = `${tenant}:${name}`;

  if (leads[key]) return leads[key]!;

  const id = crypto.randomUUID();

  await getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`
      INSERT INTO awcms_crm_leads
        (id, tenant_id, pipeline_id, revision_id, stage_key, stage_category)
      VALUES (${id}, ${tenant}, ${crypto.randomUUID()}, ${crypto.randomUUID()},
              'new', 'new')
    `;
  });
  leads[key] = id;

  return id;
}

/** One contact point written exactly as the web process writes it, under `rings` (default: the old ones). */
async function seedPoint(spec: PointSpec): Promise<string> {
  const tenant = spec.tenant ?? T1;
  const lead = spec.lead ?? (await seedLead(tenant, "default"));
  const kind = spec.kind ?? "email";
  const platform = spec.platform ?? null;
  const rings = spec.rings ?? OLD;
  const id = crypto.randomUUID();
  const domain = {
    purpose: contactPointHashPurpose(kind, platform),
    tenantId: tenant
  };
  const encrypted =
    spec.encrypted ??
    encryptField(
      spec.value,
      { purpose: CONTACT_POINT_AAD_PURPOSE, tenantId: tenant, rowId: id },
      rings.encryption
    );
  const hash = spec.hash ?? keyedHashPrimary(spec.value, domain, rings.hash);
  const masked = `masked-${spec.value.slice(-3)}`;

  if (spec.erased) {
    await getAdminSql()`
      INSERT INTO awcms_crm_lead_contact_points
        (id, tenant_id, lead_id, kind, platform, erased_at)
      VALUES (${id}, ${tenant}, ${lead}, ${kind}, ${platform}, now())
    `;

    return id;
  }

  await getAdminSql()`
    INSERT INTO awcms_crm_lead_contact_points
      (id, tenant_id, lead_id, kind, platform, value_encrypted, value_hash,
       value_masked, revoked_at)
    VALUES (${id}, ${tenant}, ${lead}, ${kind}, ${platform}, ${encrypted},
            ${hash}, ${masked}, ${spec.revoked ? new Date() : null})
  `;

  return id;
}

type PointRow = {
  id: string;
  lead_id: string;
  kind: string;
  platform: string | null;
  value_encrypted: string | null;
  value_hash: string | null;
  value_masked: string | null;
  revoked_at: Date | null;
  erased_at: Date | null;
};

async function point(id: string): Promise<PointRow> {
  const rows = (await getAdminSql()`
    SELECT id, lead_id, kind, platform, value_encrypted, value_hash,
           value_masked, revoked_at, erased_at
    FROM awcms_crm_lead_contact_points WHERE id = ${id}
  `) as PointRow[];

  return rows[0]!;
}

/** Decrypts a stored point under `rings`, the way the module would read it. */
function plaintextOf(row: PointRow, tenant: string, rings: CrmLeadsRings) {
  return decryptFieldToString(
    row.value_encrypted!,
    { purpose: CONTACT_POINT_AAD_PURPOSE, tenantId: tenant, rowId: row.id },
    rings.encryption
  );
}

/** The module's own exact-hash lookup of a contact value, inside the tenant, under `rings`. */
async function lookup(
  tenant: string,
  normalized: string,
  rings: CrmLeadsRings
): Promise<{ leadId: string; contactPointId: string }[]> {
  return getAdminSql().begin(async (tx) => {
    await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

    return lookupByContact(
      tx as unknown as Parameters<typeof lookupByContact>[0],
      tenant,
      { kind: "email", platform: null, normalized },
      rings
    );
  }) as Promise<{ leadId: string; contactPointId: string }[]>;
}

async function connectAs(role: string): Promise<{ sql: Bun.SQL; url: string }> {
  const database = (
    (await getAdminSql()`SELECT current_database() AS name`) as {
      name: string;
    }[]
  )[0]!.name;
  const url = new URL(process.env.DATABASE_URL!);

  url.username = role;
  url.password = PASSWORD;
  url.pathname = `/${database}`;

  await getAdminSql().unsafe(`ALTER ROLE ${role} LOGIN PASSWORD '${PASSWORD}'`);

  return { sql: new Bun.SQL(url.toString(), { max: 4 }), url: url.toString() };
}

/** Run `work` as the job role in `tenant`, in a committed transaction. */
function asJobInTenant<T>(
  tenant: string,
  work: (tx: Bun.TransactionSQL) => Promise<T>
): Promise<T> {
  return sql().begin(async (tx) => {
    await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

    return work(tx);
  }) as Promise<T>;
}

type AuditRow = {
  module_key: string;
  action: string;
  resource_type: string;
  resource_id: string | null;
  severity: string;
  message: string;
  actor_tenant_user_id: string | null;
  attributes: Record<string, number>;
  correlation_id: string | null;
};

async function auditRows(tenant: string): Promise<AuditRow[]> {
  return (await getAdminSql()`
    SELECT module_key, action, resource_type, resource_id, severity, message,
           actor_tenant_user_id, attributes, correlation_id
    FROM awcms_audit_events
    WHERE tenant_id = ${tenant} AND module_key = 'crm_leads'
      AND action = 'contact_points_rekey'
    ORDER BY created_at, id
  `) as AuditRow[];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function rejected(promise: Promise<unknown>, expected: RegExp) {
  const error = await assertRejected(promise, String(expected));

  resetDatabaseCircuitBreakerForTests();
  expect(error.message).toMatch(expected);
}

const RING_ENV = {
  CRM_LEADS_ENCRYPTION_KEYS: `k2:${material(13)},k1:${material(7)}`,
  CRM_LEADS_HASH_KEYS: `h2:${material(17)},h1:${material(11)}`
};

/** Runs the real entrypoint as a subprocess with ONLY the job's own login (and the rings) in its environment. */
async function runScript(
  args: string[],
  env: Record<string, string> = {}
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(
    [process.execPath, "scripts/crm-leads-contacts-rekey.ts", ...args],
    {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        CRM_LEADS_REKEY_DATABASE_URL: jobUrl,
        ...RING_ENV,
        ...env
      },
      stdout: "pipe",
      stderr: "pipe"
    }
  );
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text()
  ]);
  const code = await proc.exited;

  return { code, stdout, stderr };
}

suite("crm-leads:contacts:rekey (Issue #1683, sql/954)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();

    const job = await connectAs(ROLE);

    jobSql = job.sql;
    jobUrl = job.url;
  });

  afterAll(async () => {
    await jobSql?.close({ timeout: 1 });
    jobSql = undefined;
    // Back to the shipped state (sql/954: NOLOGIN, passwordless).
    await getAdminSql().unsafe(`ALTER ROLE ${ROLE} NOLOGIN PASSWORD NULL`);
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();

    for (const key of Object.keys(leads)) delete leads[key];

    await seedTenant(T1, "rekey-one");
    await seedTenant(T2, "rekey-two");
  });

  test("rekeys every live contact point of every kind onto the active keys and changes nothing a user reads", async () => {
    const email = await seedPoint({ value: "ada@example.test" });
    const phone = await seedPoint({ kind: "phone", value: "+628111000111" });
    const platformId = await seedPoint({
      kind: "platform_id",
      platform: "telegram",
      value: "424242"
    });
    const revoked = await seedPoint({
      value: "old@example.test",
      revoked: true
    });
    const before = await Promise.all(
      [email, phone, platformId, revoked].map(point)
    );
    const outcome = await rekeyContactPointsForTenant(sql(), T1, NEW);

    expect(outcome).toMatchObject({
      converted: 4,
      undecryptable: 0,
      hashMismatch: 0,
      blockedDuplicates: 0,
      raced: 0,
      complete: true
    });

    for (const [index, id] of [email, phone, platformId, revoked].entries()) {
      const was = before[index]!;
      const now = await point(id);
      const value = plaintextOf(was, T1, OLD);

      // Same value under the NEW ring, the new key ids, a new IV (a new
      // ciphertext), the keyed hash of the same value under the active key.
      expect(plaintextOf(now, T1, NEW)).toBe(value);
      expect(now.value_encrypted!.split(":")[1]).toBe("k2");
      expect(now.value_encrypted).not.toBe(was.value_encrypted);
      expect(now.value_hash!.split(":")[0]).toBe("h2");
      expect(now.value_hash).toBe(
        keyedHashPrimary(
          value,
          {
            purpose: contactPointHashPurpose(
              now.kind as ContactPointKind,
              now.platform
            ),
            tenantId: T1
          },
          NEW.hash
        )
      );
      // Nothing the user sees, and nothing that places the row, moved.
      expect(now.value_masked).toBe(was.value_masked);
      expect(now.kind).toBe(was.kind);
      expect(now.platform).toBe(was.platform);
      expect(now.lead_id).toBe(was.lead_id);
      expect(now.revoked_at?.getTime() ?? null).toBe(
        was.revoked_at?.getTime() ?? null
      );
    }

    // The lookup of the module still finds the lead by the contact value, under
    // the rotated ring, and only through the NEW hash (the old key is not
    // needed any more to find it).
    const lead = (await point(email)).lead_id;
    const found = await lookup(T1, "ada@example.test", NEW);

    expect(found.map((row) => row.leadId)).toEqual([lead]);

    const onlyNewKey: CrmLeadsRings = {
      encryption: ring([["k2", 13]]),
      hash: ring([["h2", 17]])
    };
    const afterRetire = await lookup(T1, "ada@example.test", onlyNewKey);

    expect(afterRetire).toHaveLength(1);
    expect(await countContactPointKeyIds(sql(), T1)).toEqual({
      encryption: { k2: 4 },
      hash: { h2: 4 }
    });
  });

  test("is idempotent and resumable: a second run changes nothing and a half rotated ring is finished", async () => {
    const ids: string[] = [];

    for (let index = 0; index < 5; index += 1) {
      ids.push(
        await seedPoint({
          lead: await seedLead(T1, `lead-${index}`),
          value: `person${index}@example.test`
        })
      );
    }

    // A row already on the new keys (written after the rotation): never touched.
    const fresh = await seedPoint({
      lead: await seedLead(T1, "fresh"),
      value: "fresh@example.test",
      rings: NEW
    });
    const freshBefore = await point(fresh);
    const first = await rekeyContactPointsForTenant(sql(), T1, NEW);
    const afterFirst = await Promise.all(ids.map(point));
    const second = await rekeyContactPointsForTenant(sql(), T1, NEW);
    const afterSecond = await Promise.all(ids.map(point));

    expect(first.converted).toBe(5);
    expect(second.converted).toBe(0);
    expect(second.scanned).toBe(0);
    expect(afterSecond.map((row) => row.value_encrypted)).toEqual(
      afterFirst.map((row) => row.value_encrypted)
    );
    expect(await point(fresh)).toEqual(freshBefore);
  });

  test("a keyset cursor and a small batch walk every row once, with the bound reported", async () => {
    for (let index = 0; index < 5; index += 1) {
      await seedPoint({
        lead: await seedLead(T1, `lead-${index}`),
        value: `person${index}@example.test`
      });
    }

    const first = await rekeyContactPointsBatch(sql(), T1, NEW, { limit: 2 });

    expect(first).toMatchObject({ converted: 2, scanned: 2, complete: false });

    const bounded = await rekeyContactPointsForTenant(sql(), T1, NEW, {
      limit: 2,
      maxBatches: 1
    });

    // One batch of two rows is not the end of the tenant: it must say so.
    expect(bounded).toMatchObject({
      converted: 2,
      complete: false,
      batches: 1
    });

    const rest = await rekeyContactPointsForTenant(sql(), T1, NEW, {
      limit: 2
    });

    expect(rest).toMatchObject({ converted: 1, complete: true });
    expect(await countContactPointKeyIds(sql(), T1)).toEqual({
      encryption: { k2: 5 },
      hash: { h2: 5 }
    });
  });

  test("one tenant per transaction: another tenant's rows are neither read nor written", async () => {
    const mine = await seedPoint({ value: "mine@example.test" });
    const theirs = await seedPoint({
      tenant: T2,
      value: "theirs@example.test"
    });
    const theirsBefore = await point(theirs);

    await rekeyContactPointsForTenant(sql(), T1, NEW);

    expect((await point(mine)).value_hash!.startsWith("h2:")).toBe(true);
    expect(await point(theirs)).toEqual(theirsBefore);

    // And inside tenant one the role cannot see tenant two's rows even when it
    // names them (RLS FORCE), nor update them.
    const crossTenant = await sql().begin(async (tx) => {
      await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;

      const seen = (await tx`
        SELECT count(*)::int AS n FROM awcms_crm_lead_contact_points
        WHERE tenant_id = ${T2}
      `) as { n: number }[];
      const touched = (await tx`
        UPDATE awcms_crm_lead_contact_points SET value_hash = value_hash
        WHERE tenant_id = ${T2} RETURNING id
      `) as { id: string }[];

      return { seen: seen[0]!.n, touched: touched.length };
    });

    expect(crossTenant).toEqual({ seen: 0, touched: 0 });

    await rekeyContactPointsForTenant(sql(), T2, NEW);

    expect(plaintextOf(await point(theirs), T2, NEW)).toBe(
      "theirs@example.test"
    );
  });

  test("an erased contact point stays erased and is never selected", async () => {
    const erased = await seedPoint({
      value: "gone@example.test",
      erased: true
    });
    const live = await seedPoint({
      lead: await seedLead(T1, "other"),
      value: "kept@example.test"
    });
    const outcome = await rekeyContactPointsForTenant(sql(), T1, NEW);
    const row = await point(erased);

    expect(outcome.converted).toBe(1);
    expect(row.value_encrypted).toBeNull();
    expect(row.value_hash).toBeNull();
    expect(row.erased_at).not.toBeNull();
    expect((await point(live)).value_hash!.startsWith("h2:")).toBe(true);
  });

  test("a row it cannot decrypt, or whose hash does not match its ciphertext, is reported and left untouched", async () => {
    // Written under a key that is in neither ring any more.
    const lost = await seedPoint({
      lead: await seedLead(T1, "lost"),
      value: "lost@example.test",
      rings: {
        encryption: ring([["k9", 19]]),
        hash: OLD.hash
      }
    });
    // A ciphertext moved from another row (the AAD binds the row id).
    const donor = await seedPoint({
      lead: await seedLead(T1, "donor"),
      value: "donor@example.test"
    });
    const moved = await seedPoint({
      lead: await seedLead(T1, "moved"),
      value: "moved@example.test",
      encrypted: (await point(donor)).value_encrypted!
    });
    // A hash that is the hash of ANOTHER value under its own (known) key.
    const wrongHash = await seedPoint({
      lead: await seedLead(T1, "wrong"),
      value: "right@example.test",
      hash: keyedHash(
        "someone-else@example.test",
        {
          purpose: contactPointHashPurpose("email", null),
          tenantId: T1
        },
        OLD.hash.keys[0]!
      )
    });
    const good = await seedPoint({
      lead: await seedLead(T1, "good"),
      value: "good@example.test"
    });
    const untouched = await Promise.all([lost, moved, wrongHash].map(point));
    const outcome = await rekeyContactPointsForTenant(sql(), T1, NEW);

    // `donor` is a normal row; `moved` carries its ciphertext under another id.
    expect(outcome).toMatchObject({
      converted: 2,
      undecryptable: 2,
      hashMismatch: 1
    });
    expect(await Promise.all([lost, moved, wrongHash].map(point))).toEqual(
      untouched
    );
    expect((await point(good)).value_hash!.startsWith("h2:")).toBe(true);
    expect((await point(donor)).value_hash!.startsWith("h2:")).toBe(true);
  });

  test("a value that already sits twice on one lead blocks the older copy instead of tripping the unique index", async () => {
    const lead = await seedLead(T1, "twice");
    // The same address added again after the rotation: a hash under another key
    // never collides with the old one, so both rows are live.
    const older = await seedPoint({ lead, value: "twice@example.test" });
    const newer = await seedPoint({
      lead,
      value: "twice@example.test",
      rings: NEW
    });
    const olderBefore = await point(older);
    const outcome = await rekeyContactPointsForTenant(sql(), T1, NEW);

    expect(outcome).toMatchObject({ blockedDuplicates: 1, converted: 0 });
    expect(await point(older)).toEqual(olderBefore);
    expect((await point(newer)).value_hash!.startsWith("h2:")).toBe(true);

    // Revoking the older copy (what a person does) lets the rotation finish.
    await getAdminSql()`
      UPDATE awcms_crm_lead_contact_points SET revoked_at = now() WHERE id = ${older}
    `;

    const after = await rekeyContactPointsForTenant(sql(), T1, NEW);

    expect(after).toMatchObject({ blockedDuplicates: 0, converted: 1 });
    expect((await point(older)).value_hash!.startsWith("h2:")).toBe(true);
  });

  test("a dry run decrypts and checks every due row and writes nothing", async () => {
    const id = await seedPoint({ value: "dry@example.test" });
    const lost = await seedPoint({
      lead: await seedLead(T1, "lost"),
      value: "lost@example.test",
      rings: { encryption: ring([["k9", 19]]), hash: OLD.hash }
    });
    const before = await Promise.all([id, lost].map(point));
    const outcome = await rekeyContactPointsForTenant(sql(), T1, NEW, {
      dryRun: true
    });

    expect(outcome).toMatchObject({ converted: 1, undecryptable: 1 });
    expect(await Promise.all([id, lost].map(point))).toEqual(before);
  });

  test("the role is bounded to the two value columns of a live row, and the guard still binds everybody else", async () => {
    const id = await seedPoint({ value: "bounds@example.test" });
    const erased = await seedPoint({
      lead: await seedLead(T1, "erased"),
      value: "x@example.test",
      erased: true
    });
    const row = await point(id);
    const inTenant = <T>(
      work: (tx: Bun.TransactionSQL) => Promise<T>
    ): Promise<T> =>
      sql().begin(async (tx) => {
        await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;

        return work(tx);
      }) as Promise<T>;

    // Not a column it holds.
    await rejected(
      inTenant((tx) =>
        tx`UPDATE awcms_crm_lead_contact_points SET value_masked = 'x' WHERE id = ${id}`.then()
      ),
      /permission denied/
    );
    await rejected(
      inTenant((tx) =>
        tx`UPDATE awcms_crm_lead_contact_points SET revoked_at = NULL WHERE id = ${id}`.then()
      ),
      /permission denied/
    );
    // No INSERT, no DELETE, nothing on another table.
    await rejected(
      inTenant((tx) =>
        tx`DELETE FROM awcms_crm_lead_contact_points WHERE id = ${id}`.then()
      ),
      /permission denied/
    );
    await rejected(
      inTenant((tx) => tx`SELECT id FROM awcms_crm_leads LIMIT 1`.then()),
      /permission denied/
    );
    await rejected(
      inTenant((tx) =>
        tx`SELECT value_masked FROM awcms_crm_lead_contact_points LIMIT 1`.then()
      ),
      /permission denied/
    );
    // Plaintext, or anything that is not a v2 envelope, is refused by the guard.
    await rejected(
      inTenant((tx) =>
        tx`UPDATE awcms_crm_lead_contact_points SET value_encrypted = 'bounds@example.test' WHERE id = ${id}`.then()
      ),
      /never edited/
    );
    // An unkeyed value is not a hash (the CHECK of sql/342).
    await rejected(
      inTenant((tx) =>
        tx`UPDATE awcms_crm_lead_contact_points SET value_hash = 'bounds@example.test' WHERE id = ${id}`.then()
      ),
      /value_hash_check|violates check/
    );
    // An erased row is not visible to the role at all (the floor).
    const touched = await inTenant(
      (tx) =>
        tx`UPDATE awcms_crm_lead_contact_points SET value_hash = ${row.value_hash} WHERE id = ${erased} RETURNING id`
    );

    expect(touched).toHaveLength(0);

    // Nobody else may edit a live value, the superuser included.
    await rejected(
      getAdminSql()`
        UPDATE awcms_crm_lead_contact_points SET value_hash = ${keyedHashPrimary("z", { purpose: "p", tenantId: T1 }, NEW.hash)} WHERE id = ${id}
      `,
      /never edited/
    );
    await rejected(
      getAdminSql().begin(async (tx) => {
        await tx`SET LOCAL ROLE awcms_app`;
        await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;
        await tx`UPDATE awcms_crm_lead_contact_points SET value_hash = ${keyedHashPrimary("z", { purpose: "p", tenantId: T1 }, NEW.hash)} WHERE id = ${id}`;
      }),
      /never edited|permission denied/
    );
    // The row is exactly as it was.
    expect(await point(id)).toEqual(row);
  });

  test("the entrypoint: a dry run, a real run and the telemetry, with no contact value, ciphertext or hash in any output", async () => {
    const values = ["entry1@example.test", "entry2@example.test"];
    const ids: string[] = [];

    for (const [index, value] of values.entries()) {
      ids.push(
        await seedPoint({ lead: await seedLead(T1, `e${index}`), value })
      );
    }

    const before = await Promise.all(ids.map(point));
    const dry = await runScript(["--dry-run"]);

    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain("wouldRekey=2");
    expect(await Promise.all(ids.map(point))).toEqual(before);

    const real = await runScript([]);

    expect(real.code).toBe(0);
    expect(real.stdout).toContain("rekeyed=2");
    expect(real.stdout).toContain("liveRowsByEncryptionKey=k2=2");
    expect(real.stdout).toContain("liveRowsByHashKey=h2=2");

    const everything = `${dry.stdout}\n${dry.stderr}\n${real.stdout}\n${real.stderr}`;

    for (const value of values) expect(everything).not.toContain(value);
    for (const row of before) {
      expect(everything).not.toContain(row.value_encrypted!);
      expect(everything).not.toContain(row.value_hash!);
    }
    for (const secret of Object.values(RING_ENV)) {
      for (const entry of secret.split(",")) {
        expect(everything).not.toContain(entry.split(":")[1]!);
      }
    }

    // One audit row for the tenant run, counts only, written by the role itself.
    const audit = await auditRows(T1);

    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      module_key: "crm_leads",
      action: "contact_points_rekey",
      resource_type: "crm_lead_contact_points",
      resource_id: null,
      severity: "info",
      actor_tenant_user_id: null,
      attributes: {
        rekeyed: 2,
        undecryptable: 0,
        hashMismatch: 0,
        blockedDuplicates: 0,
        raced: 0,
        offActiveEncryption: 0,
        offActiveHash: 0
      }
    });
    expect(audit[0]!.correlation_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(audit)).not.toContain("example.test");
    // The dry run wrote none (one row exists, from the real run).
    expect(await auditRows(T2)).toEqual([]);

    const second = await runScript([]);

    expect(second.code).toBe(0);
    expect(second.stdout).toContain("rekeyed=0");
    // Nothing was due: no second row.
    expect(await auditRows(T1)).toHaveLength(1);
  });

  test("the entrypoint refuses without both rings, with a shared login beside it, or as another role", async () => {
    const noRing = await runScript([], {
      CRM_LEADS_ENCRYPTION_KEYS: "",
      CRM_LEADS_HASH_KEYS: ""
    });

    expect(noRing.code).toBe(1);
    expect(noRing.stderr).toContain("REFUSED");

    const shared = await runScript([], {
      DATABASE_URL: "postgres://awcms_app:x@127.0.0.1:1/none"
    });

    expect(shared.code).toBe(1);
    expect(shared.stderr).toContain("shared database login");

    const overlapping = await runScript([], {
      CRM_LEADS_HASH_KEYS: `h2:${material(13)}`
    });

    expect(overlapping.code).toBe(1);
    expect(overlapping.stderr).toContain("must not share a key");

    const missing = await runScript([], { CRM_LEADS_REKEY_DATABASE_URL: "" });

    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain(
      "CRM_LEADS_REKEY_DATABASE_URL is required"
    );

    const adminUrl = new URL(process.env.DATABASE_URL!);
    const database = (
      (await getAdminSql()`SELECT current_database() AS name`) as {
        name: string;
      }[]
    )[0]!.name;

    adminUrl.pathname = `/${database}`;

    const wrongRole = await runScript([], {
      CRM_LEADS_REKEY_DATABASE_URL: adminUrl.toString()
    });

    expect(wrongRole.code).toBe(1);
    expect(wrongRole.stderr).toContain("awcms_crm_lead_rekey");
  });

  test("keyedHashCandidates still finds an old-key row during the rotation (dual read), before the job has run", async () => {
    await seedPoint({ value: "dual@example.test" });

    const found = await lookup(T1, "dual@example.test", NEW);

    expect(found).toHaveLength(1);
    expect(
      keyedHashCandidates(
        "dual@example.test",
        { purpose: contactPointHashPurpose("email", null), tenantId: T1 },
        NEW.hash
      )
    ).toHaveLength(2);
  });

  test("a real run exits non-zero while a row is left that a person must look at, and says which tenant counted it in the audit row", async () => {
    await seedPoint({
      lead: await seedLead(T1, "ok"),
      value: "ok@example.test"
    });
    await seedPoint({
      lead: await seedLead(T1, "lost"),
      value: "lost@example.test",
      rings: { encryption: ring([["k9", 19]]), hash: OLD.hash }
    });

    const run = await runScript([]);

    expect(run.code).not.toBe(0);
    expect(run.stdout).toContain("rekeyed=1 undecryptable=1");

    const audit = await auditRows(T1);

    expect(audit).toHaveLength(1);
    expect(audit[0]!.attributes).toMatchObject({
      rekeyed: 1,
      undecryptable: 1,
      offActiveEncryption: 1,
      offActiveHash: 1
    });

    // A dry run over the same data is read-only and writes no audit row.
    const dry = await runScript(["--dry-run"]);

    expect(dry.code).not.toBe(0);
    expect(await auditRows(T1)).toHaveLength(1);
  });

  test("the audit insert is bound: only the one action, the seven counters as non-negative integers, no actor, no resource id", async () => {
    const GOOD = {
      rekeyed: 3,
      undecryptable: 0,
      hashMismatch: 0,
      blockedDuplicates: 0,
      raced: 0,
      offActiveEncryption: 0,
      offActiveHash: 0
    };
    const insert = (
      over: Partial<{
        tenant: string;
        module: string;
        action: string;
        resourceType: string;
        resourceId: string | null;
        severity: string;
        message: string;
        actor: string | null;
        attributes: unknown;
        correlation: string | null;
      }> = {}
    ) =>
      asJobInTenant(T1, async (tx) => {
        const v = {
          tenant: T1,
          module: "crm_leads",
          action: "contact_points_rekey",
          resourceType: "crm_lead_contact_points",
          resourceId: null,
          severity: "info",
          message: "Contact-point rekey of a tenant run.",
          actor: null,
          attributes: GOOD as unknown,
          correlation: crypto.randomUUID() as string | null,
          ...over
        };

        await tx`
          INSERT INTO awcms_audit_events
            (tenant_id, module_key, action, resource_type, resource_id, severity,
             message, actor_tenant_user_id, attributes, correlation_id)
          VALUES (${v.tenant}, ${v.module}, ${v.action}, ${v.resourceType},
                  ${v.resourceId}, ${v.severity}, ${v.message}, ${v.actor},
                  ${v.attributes as never}::jsonb, ${v.correlation})
        `;
      });
    const POLICY =
      /awcms_audit_events_crm_lead_rekey_insert|row-level security/;

    // Positive control: a well-formed row, and one with a NULL correlation id.
    await insert();
    await insert({ correlation: null });
    expect(await auditRows(T1)).toHaveLength(2);

    const bad: [string, Parameters<typeof insert>[0]][] = [
      ["another module", { module: "logging" }],
      ["another action", { action: "purge" }],
      ["another resource type", { resourceType: "workflow_purge" }],
      ["a resource id", { resourceId: "x" }],
      ["a warning severity", { severity: "warning" }],
      [
        "another message",
        { message: "a free sentence about ada@example.test" }
      ],
      ["an actor", { actor: crypto.randomUUID() }],
      ["a non-UUID correlation id", { correlation: "ada@example.test" }],
      ["an extra key", { attributes: { ...GOOD, email: "ada@example.test" } }],
      [
        "a missing key",
        { attributes: { ...GOOD, raced: undefined, offActiveHash: undefined } }
      ],
      ["a string counter", { attributes: { ...GOOD, rekeyed: "3" } }],
      ["a negative counter", { attributes: { ...GOOD, rekeyed: -1 } }],
      ["a fractional counter", { attributes: { ...GOOD, rekeyed: 1.5 } }],
      ["a ten-digit counter", { attributes: { ...GOOD, rekeyed: 1234567890 } }],
      ["an array", { attributes: [GOOD] }],
      ["a nested object", { attributes: { ...GOOD, raced: { n: 1 } } }]
    ];

    for (const [label, over] of bad) {
      try {
        await insert(over);
        throw new Error(`the audit policy accepted ${label}`);
      } catch (error) {
        resetDatabaseCircuitBreakerForTests();
        expect(String((error as Error).message), label).toMatch(POLICY);
      }
    }

    // Another tenant's audit stream is not writable from this tenant's context.
    await rejected(insert({ tenant: T2 }), /row-level security/);
    // Existing audit rows can be neither read nor changed by the role.
    await rejected(
      asJobInTenant(T1, (tx) =>
        tx`SELECT id FROM awcms_audit_events LIMIT 1`.then()
      ),
      /permission denied/
    );
    await rejected(
      asJobInTenant(T1, (tx) =>
        tx`UPDATE awcms_audit_events SET message = 'x' WHERE tenant_id = ${T1}`.then()
      ),
      /permission denied/
    );
    expect(await auditRows(T1)).toHaveLength(2);
  });

  test("a revoke or erase that waits on the batch's row lock lands after it, with no lost update and no stale write", async () => {
    const revokedId = await seedPoint({
      lead: await seedLead(T1, "revoke"),
      value: "revoke@example.test"
    });
    const erasedId = await seedPoint({
      lead: await seedLead(T1, "erase"),
      value: "erase@example.test"
    });
    const untouchedId = await seedPoint({
      lead: await seedLead(T1, "plain"),
      value: "plain@example.test"
    });
    // The batch's SELECT ... FOR UPDATE has returned (the rows are locked); the
    // gate holds the transaction open until the concurrent writers are queued.
    let locked!: () => void;
    let release!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    const gatedTx = ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const result = (txRef as never as (...a: unknown[]) => Promise<unknown>)(
        strings,
        ...values
      );

      if (!first) return result;

      first = false;

      return result.then(async (rows) => {
        locked();
        await gate;

        return rows;
      });
    }) as unknown as Bun.SQL;
    let txRef: Bun.TransactionSQL;
    const batch = sql().begin(async (tx) => {
      txRef = tx;
      await tx`SELECT set_config('app.current_tenant_id', ${T1}, true)`;

      return rekeyContactPointsInTransaction(gatedTx, T1, NEW);
    });

    await lockTaken;

    // What the web process does meanwhile: a staff revoke, and an erasure.
    const settled = { revoke: false, erase: false };
    const revoke = getAdminSql()`
      UPDATE awcms_crm_lead_contact_points SET revoked_at = now() WHERE id = ${revokedId}
    `.then(() => (settled.revoke = true));
    const erase = getAdminSql()`
      UPDATE awcms_crm_lead_contact_points
      SET value_encrypted = NULL, value_hash = NULL, value_masked = NULL, erased_at = now()
      WHERE id = ${erasedId}
    `.then(() => (settled.erase = true));

    await sleep(600);
    // Both WAIT on the batch's lock: neither has landed, nothing was lost yet.
    expect(settled).toEqual({ revoke: false, erase: false });

    release();

    const outcome = await batch;

    await Promise.all([revoke, erase]);

    // The batch rewrote all three rows it had locked (no stale CAS miss: it held
    // the locks, nobody changed them under it)...
    expect(outcome).toMatchObject({ converted: 3, raced: 0 });

    // ...then each writer landed on the NEW row version, losing nothing.
    const revoked = await point(revokedId);

    expect(revoked.revoked_at).not.toBeNull();
    expect(revoked.value_hash!.startsWith("h2:")).toBe(true);
    expect(plaintextOf(revoked, T1, NEW)).toBe("revoke@example.test");

    const erased = await point(erasedId);

    expect(erased.erased_at).not.toBeNull();
    expect(erased.value_encrypted).toBeNull();
    expect(erased.value_hash).toBeNull();
    expect(erased.value_masked).toBeNull();

    const plain = await point(untouchedId);

    expect(plain.value_hash!.startsWith("h2:")).toBe(true);
    // And the erased row is not resurrected by a later run.
    expect(await rekeyContactPointsForTenant(sql(), T1, NEW)).toMatchObject({
      converted: 0,
      scanned: 0
    });
  });

  test("security:readiness pins the role: nothing on the shipped state, a finding for each loosening", async () => {
    const SENTINEL = new Error("roll back");
    const findingsAfter = async (
      mutate: (tx: Bun.TransactionSQL) => Promise<void>
    ): Promise<string[]> => {
      let findings: string[] = [];

      try {
        await getAdminSql().begin(async (tx) => {
          await mutate(tx);

          for (const pin of CRM_LEAD_REKEY_FLOOR_POLICIES) {
            const finding = await pinPolicyExpression(tx as never, pin);

            if (finding) findings.push(finding);
          }

          findings.push(...(await checkCrmLeadRekeyRole(tx as never)));

          throw SENTINEL;
        });
      } catch (error) {
        if (error !== SENTINEL) throw error;
      }

      return findings;
    };
    const cases: [
      string,
      (tx: Bun.TransactionSQL) => Promise<unknown>,
      RegExp
    ][] = [
      [
        "a wider UPDATE column",
        (tx) =>
          tx.unsafe(
            `GRANT UPDATE (value_masked) ON awcms_crm_lead_contact_points TO ${ROLE}`
          ),
        /UPDATE awcms_crm_lead_contact_points\.value_masked/
      ],
      [
        "a table-level DELETE",
        (tx) =>
          tx.unsafe(`GRANT DELETE ON awcms_crm_lead_contact_points TO ${ROLE}`),
        /DELETE on awcms_crm_lead_contact_points at table level/
      ],
      [
        "a read of another table",
        (tx) => tx.unsafe(`GRANT SELECT (id) ON awcms_crm_leads TO ${ROLE}`),
        /SELECT awcms_crm_leads\.id/
      ],
      [
        "BYPASSRLS",
        (tx) => tx.unsafe(`ALTER ROLE ${ROLE} BYPASSRLS`),
        /rolbypassrls/
      ],
      [
        "a membership",
        (tx) => tx.unsafe(`GRANT awcms_app TO ${ROLE}`),
        /role memberships/
      ],
      [
        "a dropped floor",
        (tx) =>
          tx.unsafe(
            "DROP POLICY awcms_crm_lead_contact_points_rekey_floor_update ON awcms_crm_lead_contact_points"
          ),
        /awcms_crm_lead_contact_points_rekey_floor_update/
      ],
      [
        "a PERMISSIVE policy that widens it",
        (tx) =>
          tx.unsafe(
            `CREATE POLICY wide ON awcms_crm_lead_contact_points FOR ALL TO ${ROLE} USING (true)`
          ),
        /PERMISSIVE/
      ],
      [
        "the guard turned into a definer function",
        (tx) =>
          tx.unsafe(
            "ALTER FUNCTION awcms_crm_lead_contact_points_guard() SECURITY DEFINER"
          ),
        /SECURITY DEFINER/
      ],
      [
        "the exception widened in the guard body",
        (tx) =>
          tx.unsafe(
            `CREATE OR REPLACE FUNCTION awcms_crm_lead_contact_points_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$ BEGIN RETURN NEW; END; $f$`
          ),
        /body does not match/
      ],
      [
        "a session bound removed",
        (tx) => tx.unsafe(`ALTER ROLE ${ROLE} RESET transaction_timeout`),
        /transaction_timeout/
      ]
    ];

    expect(await findingsAfter(async () => {})).toEqual([]);

    for (const [label, mutate, expected] of cases) {
      const findings = await findingsAfter(async (tx) => {
        await mutate(tx);
      });

      expect(findings.join(" | "), label).toMatch(expected);
    }
  });
});
