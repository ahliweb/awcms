/**
 * Issue #2352 (ADR-0148 section 5): `channel-accounts:secrets:rekey` as its own
 * login role `awcms_channel_secret_rekey` (sql/1086), and the
 * `security:readiness` pins of both roles that issue adds.
 *
 * Every connection that exercises the job LOGS IN as the role, never `SET ROLE`
 * from a superuser: the guard trigger reads `current_user`, the policies are per
 * role, and the role's grants are the point.
 *
 *   * a rotation of all eight purposes in two tenants, with one row whose key is
 *     gone and one row that arrives while the job runs: every row is counted
 *     exactly once and nothing is left on the old key;
 *   * the role may re-encrypt a row onto another key and nothing else;
 *   * one audit row per tenant, bounded by the database to five counters;
 *   * the entrypoint: its exit codes, its refusals, and no value in its output;
 *   * a readiness finding for each loosening.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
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
import { probeChannelSecretAccess } from "../../scripts/lib/channel-secret-access-readiness";
import {
  checkChannelSecretCiphertextAccess,
  findChannelSecretAccessFindings
} from "../../scripts/security-readiness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import type { KeyRing } from "../../src/lib/security/field-encryption";
import { rekeyChannelSecretsForTenant } from "../../src/modules/channel-accounts/application/secret-rekey";
import { resolveChannelSecretsRing } from "../../src/modules/channel-accounts/domain/channel-accounts-config";
import {
  CHANNEL_SECRET_PURPOSES,
  type ChannelSecretPurpose
} from "../../src/modules/channel-accounts/domain/channel-accounts-constants";
import {
  decryptChannelSecret,
  encryptChannelSecret
} from "../../src/modules/channel-accounts/domain/channel-secret-crypto";

setDefaultTimeout(60_000);

const ROLE = "awcms_channel_secret_rekey";
const READER = "awcms_channel_webhook_secret_reader";
const PASSWORD = "integration_channel_secret_rekey_password";
const T1 = "b2352b00-0000-4000-8000-00000000000a";
const T2 = "b2352b00-0000-4000-8000-00000000000b";
const CANARY = "fixture-canary";

const material = (seed: number) =>
  Buffer.from(
    Array.from({ length: 32 }, (_, i) => (i * seed + 5) % 251)
  ).toString("base64");

const RINGS = {
  lost: `k0:${material(3)}`,
  old: `k1:${material(7)}`,
  rotated: `k2:${material(13)},k1:${material(7)}`
};

function ringOf(value: string): KeyRing {
  const parsed = resolveChannelSecretsRing({
    CHANNEL_SECRETS_ENCRYPTION_KEYS: value
  } as unknown as NodeJS.ProcessEnv);

  if (!parsed.ok) throw new Error(parsed.reason);

  return parsed;
}

const OLD = ringOf(RINGS.old);
const LOST = ringOf(RINGS.lost);
const ROTATED = ringOf(RINGS.rotated);

let jobSql: Bun.SQL | undefined;
let jobUrl = "";

type Tx = Bun.TransactionSQL;

const asJob = <T>(tenantId: string, work: (tx: Tx) => Promise<T>) =>
  withTenantOrThrow(jobSql!, tenantId, work, { workClass: "maintenance" });

const sealed = (
  tenantId: string,
  secretId: string,
  purpose: ChannelSecretPurpose,
  ring: KeyRing
) =>
  encryptChannelSecret(
    `${CANARY}-${purpose}`,
    { tenantId, secretId, purpose },
    ring
  );

async function seed(
  tenantId: string,
  purpose: ChannelSecretPurpose,
  ring: KeyRing = OLD
): Promise<string> {
  const id = crypto.randomUUID();
  const value = sealed(tenantId, id, purpose, ring);

  await getAdminSql()`
    INSERT INTO awcms_channel_secrets (id, tenant_id, purpose, ciphertext, key_id)
    VALUES (${id}, ${tenantId}, ${purpose}, ${value.ciphertext}, ${value.keyId})
  `;

  return id;
}

type SecretRow = {
  id: string;
  tenant_id: string;
  purpose: ChannelSecretPurpose;
  ciphertext: string;
  key_id: string;
  version: number;
};

const rowsOf = async (tenantId: string): Promise<SecretRow[]> =>
  (await getAdminSql()`
    SELECT id, tenant_id, purpose, ciphertext, key_id, version
    FROM awcms_channel_secrets WHERE tenant_id = ${tenantId} ORDER BY id
  `) as SecretRow[];

type AuditRow = {
  tenant_id: string;
  severity: string;
  resource_id: string | null;
  actor_tenant_user_id: string | null;
  attributes: Record<string, number>;
  correlation_id: string | null;
};

const auditRows = async (): Promise<AuditRow[]> =>
  (await getAdminSql()`
    SELECT tenant_id, severity, resource_id, actor_tenant_user_id, attributes,
           correlation_id
    FROM awcms_audit_events
    WHERE module_key = 'channel_accounts' AND action = 'secrets_rekey'
    ORDER BY tenant_id, created_at
  `) as AuditRow[];

async function sqlState(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();

    return null;
  } catch (error) {
    return String((error as { errno?: unknown }).errno ?? "no-sqlstate");
  } finally {
    resetDatabaseCircuitBreakerForTests();
  }
}

/** The real entrypoint, with ONLY the job's own login and the ring in its environment. */
async function runScript(
  env: Record<string, string> = {}
): Promise<{ code: number; output: string }> {
  const proc = Bun.spawn(
    [process.execPath, "scripts/channel-accounts-secrets-rekey.ts"],
    {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        CHANNEL_SECRETS_REKEY_DATABASE_URL: jobUrl,
        CHANNEL_SECRETS_ENCRYPTION_KEYS: RINGS.rotated,
        ...env
      },
      stdout: "pipe",
      stderr: "pipe"
    }
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited
  ]);

  return { code, output: `${stdout}\n${stderr}` };
}

const suite = integrationEnabled ? describe : describe.skip;

suite("#2352: channel-accounts:secrets:rekey as its own role", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();

    const database = (
      (await getAdminSql()`SELECT current_database() AS name`) as {
        name: string;
      }[]
    )[0]!.name;
    const url = new URL(process.env.DATABASE_URL!);

    url.username = ROLE;
    url.password = PASSWORD;
    url.pathname = `/${database}`;
    await getAdminSql().unsafe(
      `ALTER ROLE ${ROLE} LOGIN PASSWORD '${PASSWORD}'`
    );
    jobUrl = url.toString();
    jobSql = new Bun.SQL(jobUrl, { max: 2 });
  });

  afterAll(async () => {
    await jobSql?.close({ timeout: 1 });
    // Back to the shipped state (sql/1086: NOLOGIN, no password).
    await getAdminSql().unsafe(`ALTER ROLE ${ROLE} NOLOGIN PASSWORD NULL`);
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();

    for (const [id, code] of [
      [T1, "it2352one"],
      [T2, "it2352two"]
    ] as const) {
      await getAdminSql()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${id}, ${code}, ${code})
      `;
    }
  });

  test("a rotation covers every purpose in two tenants, a row that arrives during the run, and a row whose key is gone", async () => {
    for (const tenant of [T1, T2]) {
      for (const purpose of CHANNEL_SECRET_PURPOSES)
        await seed(tenant, purpose);
    }

    await seed(T1, "api_token", ROTATED);

    const lost = await seed(T1, "api_token", LOST);
    const lostBefore = (await rowsOf(T1)).find((row) => row.id === lost)!;
    // Lower than every random id, so the cursor of the first pass is past it.
    const late = "00000000-0000-4000-8000-000000002352";
    const lateValue = sealed(T1, late, "bot_token", OLD);

    await getAdminSql().unsafe(`
      CREATE TABLE it2352_late (ciphertext text);
      INSERT INTO it2352_late VALUES ('${lateValue.ciphertext}');
      CREATE FUNCTION it2352_late() RETURNS trigger LANGUAGE plpgsql
        SECURITY DEFINER SET search_path = public, pg_temp AS $f$
      DECLARE v text;
      BEGIN
        DELETE FROM it2352_late RETURNING ciphertext INTO v;
        IF v IS NOT NULL THEN
          INSERT INTO awcms_channel_secrets
            (id, tenant_id, purpose, ciphertext, key_id)
          VALUES ('${late}', '${T1}', 'bot_token', v, 'k1');
        END IF;
        RETURN NULL;
      END $f$;
      CREATE TRIGGER it2352_late AFTER UPDATE ON awcms_channel_secrets
        FOR EACH ROW EXECUTE FUNCTION it2352_late();
    `);

    try {
      const first = await rekeyChannelSecretsForTenant(jobSql!, T1, ROTATED, {
        limit: 3
      });

      // Every purpose and the late row are rekeyed; one row was active already
      // and one is lost.
      expect(first).toEqual({
        total: 12,
        rekeyed: 10,
        alreadyActive: 1,
        undecryptable: 1,
        remaining: 0
      });
      expect(await rekeyChannelSecretsForTenant(jobSql!, T2, ROTATED)).toEqual({
        total: 9,
        rekeyed: 9,
        alreadyActive: 0,
        undecryptable: 0,
        remaining: 0
      });
    } finally {
      await getAdminSql().unsafe(`
        DROP TRIGGER it2352_late ON awcms_channel_secrets;
        DROP FUNCTION it2352_late();
        DROP TABLE it2352_late;
      `);
    }

    const newOnly = ringOf(`k2:${material(13)}`);

    for (const tenant of [T1, T2]) {
      for (const row of await rowsOf(tenant)) {
        if (row.id === lost) {
          expect(row).toEqual(lostBefore);
          continue;
        }

        expect(row.key_id).toBe("k2");
        expect(
          decryptChannelSecret(
            row.ciphertext,
            { tenantId: tenant, secretId: row.id, purpose: row.purpose },
            newOnly
          )
        ).toBe(`${CANARY}-${row.purpose}`);
      }
    }
  });

  test("one audit row per tenant that had something due, with the counts and nothing else", async () => {
    const correlationId = crypto.randomUUID();

    await seed(T1, "api_token");
    await seed(T1, "bot_token", LOST);
    await seed(T2, "api_token", ROTATED);

    for (const tenant of [T1, T2]) {
      await rekeyChannelSecretsForTenant(jobSql!, tenant, ROTATED, {
        correlationId
      });
    }

    expect(await auditRows()).toEqual([
      {
        tenant_id: T1,
        severity: "info",
        resource_id: null,
        actor_tenant_user_id: null,
        attributes: {
          total: 2,
          rekeyed: 1,
          alreadyActive: 0,
          undecryptable: 1,
          remaining: 0
        },
        correlation_id: correlationId
      }
    ]);
  });

  test("a stopped run says what is left, and the next run finishes it", async () => {
    for (let i = 0; i < 3; i += 1) await seed(T1, "api_token");

    expect(
      await rekeyChannelSecretsForTenant(jobSql!, T1, ROTATED, {
        limit: 1,
        maxBatches: 2
      })
    ).toEqual({
      total: 3,
      rekeyed: 2,
      alreadyActive: 0,
      undecryptable: 0,
      remaining: 1
    });
    expect(await rekeyChannelSecretsForTenant(jobSql!, T1, ROTATED)).toEqual({
      total: 3,
      rekeyed: 1,
      alreadyActive: 2,
      undecryptable: 0,
      remaining: 0
    });
  });

  describe("a run that a database error interrupts", () => {
    const interrupted = async (): Promise<string | null> => {
      const ids = [await seed(T1, "api_token"), await seed(T1, "bot_token")];
      const last = ids.sort()[1]!;

      await getAdminSql().unsafe(`
        CREATE FUNCTION it2352_interrupt() RETURNS trigger LANGUAGE plpgsql AS $f$
        BEGIN
          IF NEW.id = '${last}' THEN
            RAISE EXCEPTION 'it2352 interrupted' USING ERRCODE = '53100';
          END IF;
          RETURN NEW;
        END; $f$;
        CREATE TRIGGER it2352_interrupt BEFORE UPDATE ON awcms_channel_secrets
          FOR EACH ROW EXECUTE FUNCTION it2352_interrupt()`);

      try {
        return await sqlState(() =>
          rekeyChannelSecretsForTenant(jobSql!, T1, ROTATED, { limit: 1 })
        );
      } finally {
        await getAdminSql().unsafe(`
          DROP TRIGGER it2352_interrupt ON awcms_channel_secrets;
          DROP FUNCTION it2352_interrupt()`);
      }
    };

    test("fails with that error and still audits what it committed", async () => {
      expect(await interrupted()).toBe("53100");
      expect((await auditRows()).map((row) => row.attributes)).toEqual([
        {
          total: 2,
          rekeyed: 1,
          alreadyActive: 0,
          undecryptable: 0,
          remaining: 1
        }
      ]);
    });

    test("keeps its own error when the audit row cannot be written either", async () => {
      await getAdminSql().unsafe(
        `REVOKE INSERT (action) ON awcms_audit_events FROM ${ROLE}`
      );

      try {
        expect(await interrupted()).toBe("53100");
        expect(await auditRows()).toEqual([]);
      } finally {
        await getAdminSql().unsafe(
          `GRANT INSERT (action) ON awcms_audit_events TO ${ROLE}`
        );
      }
    });
  });

  describe("what the role may write", () => {
    test("a new key id with a fresh envelope and the next version, and nothing else", async () => {
      const id = await seed(T1, "api_token");
      const moved = sealed(T1, id, "api_token", ROTATED);
      const same = sealed(T1, id, "api_token", OLD);
      const update = (ciphertext: string, keyId: string, step: number) =>
        sqlState(() =>
          asJob(
            T1,
            (tx) => tx`
              UPDATE awcms_channel_secrets
              SET ciphertext = ${ciphertext}, key_id = ${keyId},
                  version = version + ${step}
              WHERE id = ${id}
            `
          )
        );

      // The same key: a value may not be swapped in place.
      expect(await update(same.ciphertext, "k1", 1)).toBe("23514");
      // A key id the envelope does not carry.
      expect(await update(same.ciphertext, "k2", 1)).toBe("23514");
      expect(await update(moved.ciphertext, "k2", 0)).toBe("23514");
      expect(await update(moved.ciphertext, "k2", 2)).toBe("23514");
      expect((await rowsOf(T1))[0]).toMatchObject({ key_id: "k1", version: 1 });
      expect(await update(moved.ciphertext, "k2", 1)).toBeNull();
      expect((await rowsOf(T1))[0]).toMatchObject({ key_id: "k2", version: 2 });
    });

    test("no other column, no insert, no delete, no other table, and only the transaction tenant", async () => {
      const id = await seed(T1, "api_token");
      const refused: ((tx: Tx) => Promise<unknown>)[] = [
        (tx) =>
          tx`UPDATE awcms_channel_secrets SET purpose = 'bot_token' WHERE id = ${id}`,
        (tx) =>
          tx`UPDATE awcms_channel_secrets SET tenant_id = ${T2} WHERE id = ${id}`,
        (tx) => tx`DELETE FROM awcms_channel_secrets WHERE id = ${id}`,
        (tx) =>
          tx`INSERT INTO awcms_channel_secrets (tenant_id, purpose, ciphertext, key_id)
             VALUES (${T1}, 'api_token', 'v2:k2:AA:AA:AA', 'k2')`,
        (tx) => tx`SELECT created_by FROM awcms_channel_secrets`,
        (tx) => tx`SELECT id FROM awcms_channel_accounts`,
        (tx) => tx`SELECT id FROM awcms_audit_events`,
        (tx) => tx`SELECT tenant_code FROM awcms_tenants`,
        (tx) => tx`SELECT awcms_channel_webhook_secret_ciphertext(${T1}, ${id})`
      ];

      for (const statement of refused) {
        expect(await sqlState(() => asJob(T1, statement))).toBe("42501");
      }

      expect(
        await asJob(T2, (tx) => tx`SELECT id FROM awcms_channel_secrets`)
      ).toHaveLength(0);
    });

    test("the guard binds this role alone: a person still replaces a credential under the same key", async () => {
      const id = await seed(T1, "api_token");
      const same = sealed(T1, id, "api_token", OLD);

      expect(
        await sqlState(() =>
          withTenantOrThrow(
            getRuntimeSql(),
            T1,
            (tx) => tx`
              UPDATE awcms_channel_secrets
              SET ciphertext = ${same.ciphertext}, version = version + 1
              WHERE id = ${id}
            `
          )
        )
      ).toBeNull();
    });

    test("an audit row outside the reviewed shape is refused", async () => {
      const good = {
        module: "channel_accounts",
        action: "secrets_rekey",
        resource: "channel_secrets",
        resourceId: null as string | null,
        severity: "info",
        message: "Channel secret rekey of a tenant run.",
        correlationId: null as string | null,
        attributes: {
          total: 1,
          rekeyed: 1,
          alreadyActive: 0,
          undecryptable: 0,
          remaining: 0
        } as Record<string, unknown>
      };
      const insert = (change: Partial<typeof good>) => {
        const row = { ...good, ...change };

        return sqlState(() =>
          asJob(
            T1,
            (tx) => tx`
              INSERT INTO awcms_audit_events
                (tenant_id, module_key, action, resource_type, resource_id,
                 severity, message, attributes, correlation_id)
              VALUES (${T1}, ${row.module}, ${row.action}, ${row.resource},
                      ${row.resourceId}, ${row.severity}, ${row.message},
                      ${row.attributes}, ${row.correlationId})
            `
          )
        );
      };
      const { total: _total, ...missing } = good.attributes;

      expect(await insert({})).toBeNull();

      for (const change of [
        { module: "identity_access" },
        { action: "credential_written" },
        { resource: "channel_accounts" },
        { resourceId: crypto.randomUUID() },
        { severity: "critical" },
        { message: "Something else." },
        { correlationId: "not-a-uuid" },
        { attributes: missing },
        { attributes: { ...good.attributes, note: 1 } },
        { attributes: { ...good.attributes, total: "1" } },
        { attributes: { ...good.attributes, rekeyed: -1 } },
        { attributes: { ...good.attributes, remaining: 1.5 } }
      ] satisfies Partial<typeof good>[]) {
        expect(await insert(change), JSON.stringify(change)).toBe("42501");
      }
    });
  });

  describe("the entrypoint", () => {
    test("exits 0 when every row is on the active key, and prints counts only", async () => {
      await seed(T1, "api_token");
      await seed(T2, "webhook_signing_secret");

      const { code, output } = await runScript();

      expect(output).toContain(
        "total=2 rekeyed=2 alreadyActive=0 undecryptable=0 remaining=0 incompleteTenants=0"
      );
      expect(code).toBe(0);

      for (const secret of [
        CANARY,
        "v2:",
        material(7),
        material(13),
        PASSWORD
      ]) {
        expect(output).not.toContain(secret);
      }
    });

    test("exits 3 while a row cannot be decrypted, and counts it in the total", async () => {
      await seed(T1, "api_token");
      await seed(T1, "api_token", LOST);

      const { code, output } = await runScript();

      expect(output).toContain(
        "total=2 rekeyed=1 alreadyActive=0 undecryptable=1 remaining=0"
      );
      expect(code).toBe(3);
    });

    test("exits 2 while a readable row is still on an old key", async () => {
      const stuck = await seed(T1, "api_token");

      await seed(T1, "bot_token");
      await getAdminSql().unsafe(`
        CREATE FUNCTION it2352_stuck() RETURNS trigger LANGUAGE plpgsql AS $f$
        BEGIN
          IF OLD.id = '${stuck}' THEN RETURN NULL; END IF;
          RETURN NEW;
        END $f$;
        CREATE TRIGGER it2352_stuck BEFORE UPDATE ON awcms_channel_secrets
          FOR EACH ROW EXECUTE FUNCTION it2352_stuck();
      `);

      try {
        const { code, output } = await runScript();

        expect(output).toContain(
          "total=2 rekeyed=1 alreadyActive=0 undecryptable=0 remaining=1 incompleteTenants=1"
        );
        expect(code).toBe(2);
      } finally {
        await getAdminSql().unsafe(`
          DROP TRIGGER it2352_stuck ON awcms_channel_secrets;
          DROP FUNCTION it2352_stuck();
        `);
      }
    });

    test("refuses, and changes nothing, without the ring or its own login, beside a shared login, or as another role", async () => {
      await seed(T1, "api_token");

      const app = new URL(process.env.DATABASE_URL!);
      const refusals: [string, Record<string, string>, string][] = [
        [
          "no ring",
          { CHANNEL_SECRETS_ENCRYPTION_KEYS: "" },
          "CHANNEL_SECRETS_ENCRYPTION_KEYS"
        ],
        [
          "no own login",
          { CHANNEL_SECRETS_REKEY_DATABASE_URL: "" },
          "CHANNEL_SECRETS_REKEY_DATABASE_URL is required"
        ],
        ...["DATABASE_URL", "WORKER_DATABASE_URL", "SETUP_DATABASE_URL"].map(
          (name): [string, Record<string, string>, string] => [
            name,
            { [name]: jobUrl },
            `shared database login in its environment (${name})`
          ]
        ),
        [
          "another role",
          {
            CHANNEL_SECRETS_REKEY_DATABASE_URL: (() => {
              app.pathname = new URL(jobUrl).pathname;

              return app.toString();
            })()
          },
          ROLE
        ]
      ];

      for (const [label, env, expected] of refusals) {
        const { code, output } = await runScript(env);

        expect(output, label).toContain("REFUSED");
        expect(output, label).toContain(expected);
        expect(code, label).toBe(1);
      }

      expect((await rowsOf(T1))[0]).toMatchObject({ key_id: "k1", version: 1 });
    });
  });

  describe("security:readiness", () => {
    class Rollback extends Error {}

    const findingsAfter = async (statements: string): Promise<string> => {
      let findings: string[] = [];

      try {
        await getAdminSql().begin(async (tx) => {
          if (statements !== "") await tx.unsafe(statements);

          findings = await findChannelSecretAccessFindings(tx as never);

          throw new Rollback();
        });
      } catch (error) {
        if (!(error instanceof Rollback)) throw error;
      }

      return findings.join(" | ");
    };

    test("the shipped state has no finding, in the pins and in the probe", async () => {
      expect(await findingsAfter("")).toBe("");
      expect(await probeChannelSecretAccess(getAdminSql())).toEqual({
        ran: true,
        findings: []
      });
    });

    test("the web login reads the same grants, although information_schema hides them from it", async () => {
      expect(await findingsAfter("SET LOCAL ROLE awcms_app")).toBe("");
      expect(
        await findingsAfter(
          `GRANT SELECT ON awcms_channel_accounts TO ${READER};
           GRANT UPDATE (purpose) ON awcms_channel_secrets TO ${ROLE};
           SET LOCAL ROLE awcms_app`
        )
      ).toMatch(
        /SELECT on awcms_channel_accounts at table level.*UPDATE awcms_channel_secrets\.purpose/
      );
    });

    test("the check is part of the critical checks", async () => {
      expect((await checkChannelSecretCiphertextAccess()).severity).toBe(
        "critical"
      );
    });

    const FN = "awcms_channel_webhook_secret_ciphertext(uuid, uuid)";
    const NOOP = (name: string) =>
      `CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql
       SET search_path = public, pg_temp AS $f$ BEGIN RETURN NEW; END; $f$`;
    const loosenings: [string, string, RegExp][] = [
      [
        "a policy of the reader dropped",
        "DROP POLICY awcms_channel_secrets_webhook_secret_reader_purpose ON awcms_channel_secrets",
        /webhook_secret_reader_purpose is missing/
      ],
      [
        "the reader given another column",
        `GRANT SELECT (key_id) ON awcms_channel_secrets TO ${READER}`,
        /SELECT awcms_channel_secrets\.key_id/
      ],
      [
        "the reader given a table",
        `GRANT SELECT ON awcms_channel_accounts TO ${READER}`,
        /at table level/
      ],
      [
        "the function executable by another role",
        `GRANT EXECUTE ON FUNCTION ${FN} TO awcms_worker`,
        /EXECUTE is held by/
      ],
      [
        "the function executable by PUBLIC",
        `GRANT EXECUTE ON FUNCTION ${FN} TO PUBLIC`,
        /EXECUTE is held by/
      ],
      [
        "the function owned by somebody else",
        `ALTER FUNCTION ${FN} OWNER TO CURRENT_USER`,
        /owned by/
      ],
      [
        "the tenant guard taken out of the function",
        `CREATE OR REPLACE FUNCTION awcms_channel_webhook_secret_ciphertext(
           p_tenant_id uuid, p_secret_id uuid) RETURNS text LANGUAGE plpgsql
           STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $f$
         BEGIN RETURN (SELECT s.ciphertext FROM awcms_channel_secrets s
           WHERE s.id = p_secret_id); END; $f$`,
        /its body is no longer the reviewed one/
      ],
      [
        "a second function of the reader",
        `CREATE FUNCTION it2352_second() RETURNS int LANGUAGE sql AS 'SELECT 1';
         ALTER FUNCTION it2352_second() OWNER TO ${READER}`,
        /owns function it2352_second/
      ],
      [
        "the purpose guard disabled",
        "ALTER TABLE awcms_channel_secrets DISABLE TRIGGER awcms_channel_secrets_immutability_guard",
        /awcms_channel_secrets_immutability_guard is disabled/
      ],
      [
        "the body of the purpose guard replaced",
        NOOP("awcms_channel_secrets_immutability_guard"),
        /awcms_channel_secrets_immutability_guard is disabled, reshaped/
      ],
      [
        "the rekey guard disabled",
        "ALTER TABLE awcms_channel_secrets DISABLE TRIGGER awcms_channel_secrets_rekey_guard",
        /awcms_channel_secrets_rekey_guard is disabled/
      ],
      [
        "the body of the rekey guard replaced",
        NOOP("awcms_channel_secrets_rekey_guard"),
        /awcms_channel_secrets_rekey_guard is disabled, reshaped/
      ],
      [
        "the rekey role given another column",
        `GRANT UPDATE (purpose) ON awcms_channel_secrets TO ${ROLE}`,
        /UPDATE awcms_channel_secrets\.purpose/
      ],
      [
        "the rekey role given DELETE",
        `GRANT DELETE ON awcms_channel_secrets TO ${ROLE}`,
        /DELETE on awcms_channel_secrets at table level/
      ],
      [
        "a privilege of the rekey role lost",
        `REVOKE UPDATE (ciphertext) ON awcms_channel_secrets FROM ${ROLE}`,
        /lost the reviewed privilege UPDATE awcms_channel_secrets\.ciphertext/
      ],
      [
        "the audit bound of the rekey role dropped",
        "DROP POLICY awcms_audit_events_channel_secret_rekey_insert ON awcms_audit_events",
        /channel_secret_rekey_insert is missing/
      ],
      [
        "a policy that widens the rekey role",
        `CREATE POLICY wide ON awcms_channel_secrets FOR ALL TO ${ROLE} USING (true)`,
        /policy wide/
      ],
      [
        "a role that bypasses row level security",
        `ALTER ROLE ${ROLE} BYPASSRLS`,
        /rolbypassrls/
      ],
      [
        "a role inside another role",
        `GRANT awcms_app TO ${ROLE}`,
        /role memberships/
      ],
      [
        "a member of the reader",
        `GRANT ${READER} TO awcms_app`,
        /role memberships/
      ],
      [
        "a session bound of the rekey role removed",
        `ALTER ROLE ${ROLE} RESET transaction_timeout`,
        /transaction_timeout/
      ],
      ["a reader that can log in", `ALTER ROLE ${READER} LOGIN`, /can log in/]
    ];

    for (const [label, statements, expected] of loosenings) {
      test(`reports ${label}`, async () => {
        expect(await findingsAfter(statements)).toMatch(expected);
      });
    }

    test("the probe reports a guard that no longer refuses and a function that answers too much", async () => {
      const probeAfter = async (statements: string, undo: string) => {
        await getAdminSql().unsafe(statements);

        try {
          return (await probeChannelSecretAccess(getAdminSql())).findings.join(
            " | "
          );
        } finally {
          await getAdminSql().unsafe(undo);
        }
      };

      expect(
        await probeAfter(
          "ALTER TABLE awcms_channel_secrets DISABLE TRIGGER awcms_channel_secrets_immutability_guard",
          "ALTER TABLE awcms_channel_secrets ENABLE TRIGGER awcms_channel_secrets_immutability_guard"
        )
      ).toMatch(/purpose of a stored credential can be changed/);
      expect(
        await probeAfter(
          "ALTER TABLE awcms_channel_secrets DISABLE TRIGGER awcms_channel_secrets_rekey_guard",
          "ALTER TABLE awcms_channel_secrets ENABLE TRIGGER awcms_channel_secrets_rekey_guard"
        )
      ).toMatch(/can replace a value without moving it to another key/);
      expect(
        await probeAfter(
          `REVOKE EXECUTE ON FUNCTION ${FN} FROM awcms_app`,
          `GRANT EXECUTE ON FUNCTION ${FN} TO awcms_app`
        )
      ).toMatch(/cannot read a webhook secret/);
    });
  });
});
