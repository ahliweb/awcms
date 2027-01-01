/**
 * The database rules of the sync node key store (ADR-0200 section 2, sql/1560):
 * the web role reads a ciphertext only through the reader function, updates only
 * what records use and end, and inserts and deletes nothing; the guard trigger keeps a key
 * from moving, coming back or lasting longer; `security:readiness` reports a
 * wider right.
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
import {
  checkRuntimeRoleGrants,
  findSyncNodeKeyAccessFindings
} from "../../scripts/security-readiness";
import { SYNC_NODE_KEY_APP_UPDATE_COLUMNS } from "../../scripts/lib/sync-node-key-access-readiness";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";

setDefaultTimeout(60_000);

const TENANT_A = "a2569a00-0000-4000-8000-00000000000a";
const TENANT_B = "a2569a00-0000-4000-8000-00000000000b";
const CIPHERTEXT = "v2:n1:AAAA:AAAA:AAAA";

type Tx = Bun.TransactionSQL;

const asApp = <T>(tenantId: string, fn: (tx: Tx) => Promise<T>) =>
  withTenantOrThrow(getRuntimeSql(), tenantId, fn);

/** The SQLSTATE a statement fails with, or `null` when it succeeded. */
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

async function seedNode(tenantId: string, code: string): Promise<string> {
  const rows = (await getAdminSql()`
    INSERT INTO awcms_sync_nodes (tenant_id, node_code, node_name)
    VALUES (${tenantId}, ${code}, ${code}) RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

async function seedTenantUser(tenantId: string): Promise<string> {
  const admin = getAdminSql();
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', 'Actor') RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities
      (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${profile[0]!.id}, ${`${tenantId}@example.com`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const user = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id}) RETURNING id
  `) as { id: string }[];

  return user[0]!.id;
}

/** The tenant user of tenant A, seeded before each test. */
let actor = "";
/** A tenant user of tenant B. */
let otherActor = "";

const insertKey = (tx: Bun.SQL, nodeId: string, slot = 1, id?: string) =>
  tx`
    INSERT INTO awcms_sync_node_keys
      (id, tenant_id, node_id, slot, ciphertext, ring_key_id, created_by)
    VALUES (${id ?? crypto.randomUUID()}, ${TENANT_A}, ${nodeId}, ${slot},
            ${CIPHERTEXT}, 'n1', ${actor})
  `;

const live = (tx: Bun.SQL, tenantId: string, nodeCode: string) =>
  tx`
    SELECT key_id, ciphertext
    FROM awcms_sync_node_keys_live(${tenantId}::uuid, ${nodeCode})
  ` as Promise<{ key_id: string; ciphertext: string }[]>;

const suite = integrationEnabled ? describe : describe.skip;

suite("ADR-0200 slice 1: the sync node key store", () => {
  let node = "";
  let keyId = "";

  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();

    for (const [id, code] of [
      [TENANT_A, "it2569a"],
      [TENANT_B, "it2569b"]
    ] as const) {
      await getAdminSql()`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${id}, ${code}, ${code})
      `;
    }

    actor = await seedTenantUser(TENANT_A);
    otherActor = await seedTenantUser(TENANT_B);
    node = await seedNode(TENANT_A, "node-a");
    await seedNode(TENANT_B, "node-a");
    keyId = crypto.randomUUID();
    // Seeded as the owner: the web role has no INSERT until keys are issued.
    await insertKey(getAdminSql(), node, 1, keyId);
  });

  test("an existing node is on the shared scheme", async () => {
    const rows = (await getAdminSql()`
      SELECT auth_scheme FROM awcms_sync_nodes WHERE id = ${node}
    `) as { auth_scheme: string }[];

    expect(rows[0]!.auth_scheme).toBe("shared");
  });

  test("the web role reads a ciphertext through the function only", async () => {
    expect(
      await sqlState(() =>
        asApp(TENANT_A, (tx) => tx`SELECT ciphertext FROM awcms_sync_node_keys`)
      )
    ).toBe("42501");

    const rows = await asApp(TENANT_A, (tx) => live(tx, TENANT_A, "node-a"));

    expect(rows.map((row) => [row.key_id, row.ciphertext])).toEqual([
      [keyId, CIPHERTEXT]
    ]);
  });

  test("the function and the table are bound to the transaction tenant", async () => {
    expect(
      await asApp(TENANT_B, (tx) => live(tx, TENANT_B, "node-a"))
    ).toHaveLength(0);
    expect(
      await sqlState(() =>
        asApp(TENANT_B, (tx) => live(tx, TENANT_A, "node-a"))
      )
    ).toBe("42501");
    expect(
      await asApp(TENANT_B, (tx) => tx`SELECT id FROM awcms_sync_node_keys`)
    ).toHaveLength(0);
  });

  test("at most two live keys per node", async () => {
    await insertKey(getAdminSql(), node, 2);

    for (const slot of [1, 2, 3]) {
      expect(
        await sqlState(async () => {
          await insertKey(getAdminSql(), node, slot);
        })
      ).toBe(slot === 3 ? "23514" : "23505");
    }
  });

  test("the web role inserts and deletes nothing", async () => {
    expect(
      await sqlState(() =>
        asApp(TENANT_A, async (tx) => {
          await insertKey(tx, node, 2);
        })
      )
    ).toBe("42501");
    expect(
      await sqlState(() =>
        asApp(TENANT_A, (tx) => tx`DELETE FROM awcms_sync_node_keys`)
      )
    ).toBe("42501");
  });

  test("a revoked key has no ciphertext, is not answered and stays revoked", async () => {
    await asApp(TENANT_A, async (tx) => {
      await tx`
        UPDATE awcms_sync_node_keys
        SET ciphertext = NULL, ring_key_id = NULL, revoked_at = now(),
            revoked_by = ${actor}, revoke_reason = 'test'
        WHERE id = ${keyId}
      `;
    });

    expect(
      await asApp(TENANT_A, (tx) => live(tx, TENANT_A, "node-a"))
    ).toHaveLength(0);
    expect(
      await sqlState(() =>
        asApp(
          TENANT_A,
          (tx) => tx`
            UPDATE awcms_sync_node_keys SET revoked_at = NULL, revoked_by = NULL,
              revoke_reason = NULL, ciphertext = ${CIPHERTEXT},
              ring_key_id = 'n1'
            WHERE id = ${keyId}
          `
        )
      )
    ).toBe("23514");
  });

  test("the web role cannot replace a ciphertext or move a key", async () => {
    expect(
      await sqlState(() =>
        asApp(
          TENANT_A,
          (tx) => tx`
            UPDATE awcms_sync_node_keys
            SET ciphertext = 'v2:n2:BBBB:BBBB:BBBB', ring_key_id = 'n2'
            WHERE id = ${keyId}
          `
        )
      )
    ).toBe("23514");
    expect(
      await sqlState(() =>
        asApp(TENANT_A, (tx) => tx`UPDATE awcms_sync_node_keys SET slot = 2`)
      )
    ).toBe("42501");
    // The trigger binds the owner too, for identity and creation.
    expect(
      await sqlState(
        () =>
          getAdminSql()`
            UPDATE awcms_sync_node_keys SET slot = 2 WHERE id = ${keyId}
          `
      )
    ).toBe("23514");
  });

  test("the end of a key moves earlier only, and a retired key is not answered", async () => {
    const setRetire = (value: string | null) =>
      asApp(
        TENANT_A,
        (tx) => tx`
          UPDATE awcms_sync_node_keys SET retire_at = ${value}::timestamptz
          WHERE id = ${keyId}
        `
      );

    await setRetire("2999-01-02T00:00:00Z");
    expect(await sqlState(() => setRetire("2999-01-03T00:00:00Z"))).toBe(
      "23514"
    );
    expect(await sqlState(() => setRetire(null))).toBe("23514");
    await setRetire("2000-01-01T00:00:00Z");

    expect(
      await asApp(TENANT_A, (tx) => live(tx, TENANT_A, "node-a"))
    ).toHaveLength(0);
  });

  test("a key that was never encrypted cannot be stored", async () => {
    for (const value of [
      `awcmsn_${"0".repeat(32)}_${"A".repeat(43)}`,
      "v2:n1:AAAA:AAAA",
      "v2:n1:AAAA:AAAA:AA AA",
      `v2:n1:AAAA:AAAA:${"A".repeat(1024)}`
    ]) {
      expect(
        await sqlState(
          () =>
            getAdminSql()`
              INSERT INTO awcms_sync_node_keys
                (id, tenant_id, node_id, slot, ciphertext, ring_key_id,
                 created_by)
              VALUES (${crypto.randomUUID()}, ${TENANT_A}, ${node}, 2,
                      ${value}, split_part(${value}, ':', 2), ${actor})
            `
        )
      ).toBe("23514");
    }
  });

  test("the actors of a key are tenant users of its tenant", async () => {
    expect(
      await sqlState(
        () =>
          getAdminSql()`
            INSERT INTO awcms_sync_node_keys
              (id, tenant_id, node_id, slot, ciphertext, ring_key_id,
               created_by)
            VALUES (${crypto.randomUUID()}, ${TENANT_A}, ${node}, 2,
                    ${CIPHERTEXT}, 'n1', ${otherActor})
          `
      )
    ).toBe("23503");
    expect(
      await sqlState(
        () =>
          getAdminSql()`
            UPDATE awcms_sync_node_keys
            SET ciphertext = NULL, ring_key_id = NULL, revoked_at = now(),
                revoked_by = ${otherActor}, revoke_reason = 'test'
            WHERE id = ${keyId}
          `
      )
    ).toBe("23503");
  });

  test("a revocation needs a reason, and a revoked row is final", async () => {
    const revoke = (reason: string | null) =>
      getAdminSql()`
        UPDATE awcms_sync_node_keys
        SET ciphertext = NULL, ring_key_id = NULL, revoked_at = now(),
            revoked_by = ${actor}, revoke_reason = ${reason}
        WHERE id = ${keyId}
      `;

    expect(
      await sqlState(async () => {
        await revoke(null);
      })
    ).toBe("23514");
    await revoke("test");

    for (const column of ["last_used_at", "first_used_at", "retire_at"]) {
      expect(
        await sqlState(() =>
          asApp(TENANT_A, (tx) =>
            tx.unsafe(
              `UPDATE awcms_sync_node_keys SET ${column} = now() WHERE id = $1`,
              [keyId]
            )
          )
        )
      ).toBe("23514");
    }
  });

  test("the first use is written once and the overlap does not change", async () => {
    const firstUse = (value: string | null) =>
      asApp(
        TENANT_A,
        (tx) => tx`
          UPDATE awcms_sync_node_keys SET first_used_at = ${value}::timestamptz
          WHERE id = ${keyId}
        `
      );

    await firstUse("2027-01-02T00:00:00Z");

    for (const value of ["2027-01-03T00:00:00Z", null]) {
      expect(await sqlState(() => firstUse(value))).toBe("23514");
    }

    expect(
      await sqlState(
        () =>
          getAdminSql()`
            UPDATE awcms_sync_node_keys SET overlap_days = 30
            WHERE id = ${keyId}
          `
      )
    ).toBe("23514");
  });

  test("the runtime grants check reports a wider right on the table", async () => {
    const admin = getAdminSql();

    expect((await checkRuntimeRoleGrants()).status).toBe("pass");

    for (const [grant, revoke] of [
      ["UPDATE (overlap_days)", "UPDATE (overlap_days)"],
      ["UPDATE", "UPDATE"],
      ["INSERT", "INSERT"]
    ] as const) {
      for (const role of ["awcms_app", "PUBLIC"]) {
        await admin.unsafe(`GRANT ${grant} ON awcms_sync_node_keys TO ${role}`);

        try {
          const result = await checkRuntimeRoleGrants();

          expect(result.status).toBe("fail");
          expect(result.evidence).toContain("awcms_sync_node_keys");
        } finally {
          await admin.unsafe(
            `REVOKE ${revoke} ON awcms_sync_node_keys FROM ${role}`
          );
          // A table-level REVOKE takes the column grants of sql/1560 too.
          if (grant === "UPDATE" && role === "awcms_app") {
            await admin.unsafe(
              `GRANT UPDATE (${SYNC_NODE_KEY_APP_UPDATE_COLUMNS.join(", ")}) ON awcms_sync_node_keys TO awcms_app`
            );
          }
        }
      }
    }

    expect((await checkRuntimeRoleGrants()).status).toBe("pass");
  });

  test("security:readiness accepts the migrated rights and reports a wider one", async () => {
    const admin = getAdminSql();

    expect(await findSyncNodeKeyAccessFindings(admin)).toEqual([]);

    await admin`GRANT SELECT (ciphertext) ON awcms_sync_node_keys TO awcms_app`;

    try {
      expect((await findSyncNodeKeyAccessFindings(admin)).join(" ")).toContain(
        "awcms_sync_node_keys.ciphertext"
      );
    } finally {
      await admin`REVOKE SELECT (ciphertext) ON awcms_sync_node_keys FROM awcms_app`;
    }
  });
});
