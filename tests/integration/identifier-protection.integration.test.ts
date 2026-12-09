/**
 * ADR-0182 release N (Issue #1704): national, tax and supplier identifiers are
 * DUAL-WRITTEN as ciphertext plus a keyed hash, against a real PostgreSQL, as
 * the least-privileged runtime role with FORCE RLS in force.
 *
 * What the pure tests (`tests/identifier-protection.test.ts`) cannot show, and
 * what each block below is the only thing that would turn red if its control
 * were broken (the mutations are listed in the PR):
 *
 *   * a protected row stores a REAL ciphertext, bound by purpose, tenant and
 *     row, and a REAL keyed hash, while the plaintext columns are still filled
 *     (release N reads the old columns);
 *   * an unprotected type is untouched, byte for byte;
 *   * a duplicate is refused across BOTH hash forms, each proven on its own on
 *     a row the other form's unique index cannot see (a legacy-only row, and a
 *     row keyed under a rotated-out key with a different legacy marker);
 *   * the per-tenant advisory lock is real: held from another connection, the
 *     writer waits (and another tenant's writer does not);
 *   * no ring means the same refusal for every profile/supplier/value, nothing
 *     stored, no plaintext fallback;
 *   * the database refuses a half-protected row, a bad shape, and a protected
 *     value on an unprotected type, as the application role;
 *   * an erasure overwrites the ciphertext and the keyed hash;
 *   * no audit row carries the value, the ciphertext or a hash.
 *
 * WORLD 1 (harness.ts) — an ephemeral migrated database.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test
} from "bun:test";

import {
  assertRejected,
  getAdminSql,
  getRuntimeSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { countQueries } from "./query-budget";
import {
  freshIdentifierRingEnv,
  randomRing,
  type IdentifierRingName
} from "./identifier-rings";
import { resetDatabaseCircuitBreakerForTests } from "../../src/lib/database/circuit-breaker";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";
import {
  decryptFieldToString,
  keyedHashPrimary
} from "../../src/lib/security/field-encryption";
import {
  identifierHashCandidates,
  identifierWriteLockName
} from "../../src/lib/security/identifier-protection";
import {
  ANONYMIZED_TEXT,
  loadColumnTypes,
  loadUniqueColumns,
  runSubjectErasure
} from "../../src/modules/data-lifecycle/application/subject-data-executor";
import { resolveSubject } from "../../src/modules/data-lifecycle/application/subject-request-service";
import { buildSubjectPlan } from "../../src/modules/data-lifecycle/domain/subject-data-plan";
import { collectSubjectDataDescriptors } from "../../src/modules/data-lifecycle/domain/subject-data-registry";
import {
  addIdentifierToProfile,
  DuplicateIdentifierError,
  IdentifierProtectionUnconfiguredError,
  liveProfileIdentifierExists
} from "../../src/modules/profile-identity/application/identifier-directory";
import {
  hashIdentifierValue,
  type IdentifierType
} from "../../src/modules/profile-identity/domain/identifier";
import {
  profileIdentifierPurpose,
  resolveProfileIdentifierRings
} from "../../src/modules/profile-identity/domain/identifier-protection";
import {
  addIdentifier,
  createSupplier,
  isSupplierIdentifierDedupViolation,
  revealIdentifier,
  supplierIdentifierExists
} from "../../src/modules/procurement/application/procurement-supplier-directory";
import {
  resolveProcurementIdentifierRings,
  supplierIdentifierPurpose
} from "../../src/modules/procurement/domain/procurement-identifier-protection";
import type { SupplierIdentifierType } from "../../src/modules/procurement/domain/procurement-types";
import { listModules } from "../../src/modules";

const TENANT_A = "a1704000-0000-4000-8000-00000000000a";
const TENANT_B = "a1704000-0000-4000-8000-00000000000b";

// Obviously synthetic: not a valid NIK or NPWP in any scheme.
const FAKE_NIK = "0000000000000001";
const FAKE_NPWP = "00.000.000.0-000.000";
const FAKE_PAYMENT_REF = "SYNTHETIC-PAYMENT-REF-0000";

const ENCRYPTED_SHAPE =
  /^v2:[a-z0-9]{1,8}:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/;
const KEYED_SHAPE = /^[a-z0-9]{1,8}:[0-9a-f]{64}$/;

const ringEnv = freshIdentifierRingEnv() as unknown as NodeJS.ProcessEnv;

const actors = new Map<string, string>();
const profiles = new Map<string, string>();
const suppliers = new Map<string, string>();

function inTenant<T>(
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
): Promise<T> {
  return withTenantOrThrow(getRuntimeSql(), tenantId, fn);
}

/** `expect(promise).rejects` against a Bun.SQL query HANGS on this Bun version; capture instead. */
async function capture(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }

  return undefined;
}

function errnoOf(error: unknown): string {
  return String((error as { errno?: unknown })?.errno ?? "");
}

async function seedTenant(tenantId: string, tag: string): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${tenantId}, ${`idp-${tag}`}, ${`Identifier protection ${tag}`})
  `;

  const actorProfile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`Actor ${tag}`})
    RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${tenantId}, ${actorProfile[0]!.id}, ${`actor-${tag}@example.test`}, 'x')
    RETURNING id
  `) as { id: string }[];
  const user = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${tenantId}, ${identity[0]!.id})
    RETURNING id
  `) as { id: string }[];

  actors.set(tenantId, user[0]!.id);

  // The profile that identifiers are attached to (distinct from the actor's).
  const subject = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${tenantId}, 'person', ${`Subject ${tag}`})
    RETURNING id
  `) as { id: string }[];

  profiles.set(tenantId, subject[0]!.id);

  const supplier = await inTenant(tenantId, (tx) =>
    createSupplier(
      tx,
      tenantId,
      { actorTenantUserId: user[0]!.id, correlationId: "corr-1704" },
      {
        vendorCode: `SUP-${tag.toUpperCase()}`,
        name: `Supplier ${tag}`,
        status: "active",
        profileId: null,
        categories: [],
        tags: []
      }
    )
  );

  if (supplier.outcome !== "ok") throw new Error("fixture: supplier");

  suppliers.set(tenantId, supplier.supplier.id);
}

const actor = (tenantId: string) => actors.get(tenantId)!;
const profile = (tenantId: string) => profiles.get(tenantId)!;
const supplier = (tenantId: string) => suppliers.get(tenantId)!;

function addProfileIdentifier(
  tenantId: string,
  identifierType: IdentifierType,
  value: string,
  env: NodeJS.ProcessEnv = ringEnv,
  profileId: string = profile(tenantId)
) {
  return inTenant(tenantId, (tx) =>
    addIdentifierToProfile(
      tx,
      tenantId,
      actor(tenantId),
      profileId,
      { identifierType, value, isPrimary: false },
      "corr-1704",
      env
    )
  );
}

/**
 * The writer's REFUSALS (`DuplicateIdentifierError`,
 * `IdentifierProtectionUnconfiguredError`) are caught INSIDE the tenant
 * transaction and returned, exactly as the route catches them: an application
 * error that escapes `withTenant` is counted as a database failure and a run of
 * them opens the circuit breaker (tenant-context.ts), which would turn the
 * NEXT expected refusal into "circuit breaker is open".
 */
function attemptProfileIdentifier(
  tenantId: string,
  identifierType: IdentifierType,
  value: string,
  env: NodeJS.ProcessEnv = ringEnv,
  profileId: string = profile(tenantId)
): Promise<unknown> {
  return inTenant(tenantId, async (tx) => {
    try {
      return await addIdentifierToProfile(
        tx,
        tenantId,
        actor(tenantId),
        profileId,
        { identifierType, value, isPrimary: false },
        "corr-1704",
        env
      );
    } catch (error) {
      return error;
    }
  });
}

function addSupplierIdentifier(
  tenantId: string,
  type: SupplierIdentifierType,
  value: string,
  env: NodeJS.ProcessEnv = ringEnv,
  supplierId: string = supplier(tenantId)
) {
  return inTenant(tenantId, (tx) =>
    addIdentifier(
      tx,
      tenantId,
      supplierId,
      { actorTenantUserId: actor(tenantId), correlationId: "corr-1704" },
      { type, value, label: null },
      env
    )
  );
}

type ProfileRow = {
  id: string;
  tenant_id: string;
  identifier_type: string;
  normalized_value: string;
  value_hash: string;
  masked_value: string;
  value_encrypted: string | null;
  value_hash_keyed: string | null;
};

async function profileRows(tenantId: string): Promise<ProfileRow[]> {
  return (await getAdminSql()`
    SELECT id, tenant_id, identifier_type, normalized_value, value_hash,
           masked_value, value_encrypted, value_hash_keyed
    FROM awcms_profile_identifiers
    WHERE tenant_id = ${tenantId}
    ORDER BY created_at, id
  `) as ProfileRow[];
}

type SupplierRow = ProfileRow & { supplier_id: string };

async function supplierRows(tenantId: string): Promise<SupplierRow[]> {
  return (await getAdminSql()`
    SELECT id, tenant_id, supplier_id, identifier_type, normalized_value,
           value_hash, masked_value, value_encrypted, value_hash_keyed
    FROM awcms_procurement_supplier_identifiers
    WHERE tenant_id = ${tenantId}
    ORDER BY created_at, id
  `) as SupplierRow[];
}

function profileRings() {
  const resolved = resolveProfileIdentifierRings(ringEnv);

  if (!resolved.ok) throw new Error("fixture: profile rings");

  return resolved.rings;
}

function procurementRings() {
  const resolved = resolveProcurementIdentifierRings(ringEnv);

  if (!resolved.ok) throw new Error("fixture: procurement rings");

  return resolved.rings;
}

/** An environment with the named rings removed (never set to ""). */
function envWithout(...names: IdentifierRingName[]): NodeJS.ProcessEnv {
  const copy = { ...ringEnv } as Record<string, string | undefined>;

  for (const name of names) delete copy[name];

  return copy as NodeJS.ProcessEnv;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("identifier protection, release N (ADR-0182, Issue #1704)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  beforeEach(async () => {
    await resetDatabase();
    resetDatabaseCircuitBreakerForTests();
    actors.clear();
    profiles.clear();
    suppliers.clear();
    await seedTenant(TENANT_A, "a");
    await seedTenant(TENANT_B, "b");
  });

  // --- profile_identity: what a protected write stores ---------------------------

  describe("profile identifiers: dual-write", () => {
    test.each([
      ["national_id", FAKE_NIK],
      ["tax_id", FAKE_NPWP]
    ] as const)(
      "%s is stored as a REAL ciphertext and keyed hash, and the plaintext columns are still filled",
      async (type, value) => {
        const dto = await addProfileIdentifier(TENANT_A, type, value);
        const [row] = await profileRows(TENANT_A);

        expect(row!.value_encrypted).toMatch(ENCRYPTED_SHAPE);
        expect(row!.value_hash_keyed).toMatch(KEYED_SHAPE);
        // Release N still reads the old columns: they are written as before.
        expect(row!.normalized_value).toBe(value);
        expect(row!.value_hash).toBe(hashIdentifierValue(value));
        expect(row!.value_hash_keyed).not.toContain(hashIdentifierValue(value));

        // The ciphertext round-trips, bound to purpose, tenant and THIS row.
        const rings = profileRings();
        const context = {
          purpose: profileIdentifierPurpose(type),
          tenantId: TENANT_A,
          rowId: row!.id
        };

        expect(
          decryptFieldToString(row!.value_encrypted!, context, rings.encryption)
        ).toBe(value);
        expect(row!.value_hash_keyed).toBe(
          keyedHashPrimary(
            value,
            { purpose: context.purpose, tenantId: TENANT_A },
            rings.hash
          )
        );

        // The response is the mask and nothing else.
        expect(dto).not.toBeNull();
        expect(JSON.stringify(dto)).not.toContain(value);
        expect(JSON.stringify(dto)).not.toContain(row!.value_encrypted!);
        expect(JSON.stringify(dto)).not.toContain(row!.value_hash_keyed!);
        expect(dto!.maskedValue).toBe(row!.masked_value);
      }
    );

    test("the ciphertext is bound: another row, tenant or type fails to authenticate", async () => {
      await addProfileIdentifier(TENANT_A, "national_id", FAKE_NIK);
      await addProfileIdentifier(TENANT_A, "tax_id", FAKE_NPWP);
      const [nik, npwp] = await profileRows(TENANT_A);
      const rings = profileRings();
      const decrypt = (
        envelope: string,
        context: { purpose: string; tenantId: string; rowId: string }
      ) => decryptFieldToString(envelope, context, rings.encryption);
      const own = {
        purpose: profileIdentifierPurpose("national_id"),
        tenantId: TENANT_A,
        rowId: nik!.id
      };

      expect(decrypt(nik!.value_encrypted!, own)).toBe(FAKE_NIK);
      // Another ROW's id (the ciphertext copied to a different row).
      expect(() =>
        decrypt(nik!.value_encrypted!, { ...own, rowId: npwp!.id })
      ).toThrow();
      // Another TENANT.
      expect(() =>
        decrypt(nik!.value_encrypted!, { ...own, tenantId: TENANT_B })
      ).toThrow();
      // Another TYPE (a NIK ciphertext presented as an NPWP).
      expect(() =>
        decrypt(nik!.value_encrypted!, {
          ...own,
          purpose: profileIdentifierPurpose("tax_id")
        })
      ).toThrow();
      // And one DATASET's purpose is not another's.
      expect(() =>
        decrypt(nik!.value_encrypted!, {
          ...own,
          purpose: supplierIdentifierPurpose("tax_id")
        })
      ).toThrow();
    });

    test("an unprotected type is untouched: no ciphertext, no keyed hash", async () => {
      for (const [type, value] of [
        ["email", "budi@example.com"],
        ["phone", "+6281200000000"],
        ["whatsapp", "+6281200000001"],
        ["external_code", "EXT-0001"],
        ["other", "anything"]
      ] as const) {
        // Even with NO ring configured at all: these never need one.
        await addProfileIdentifier(
          TENANT_A,
          type,
          value,
          {} as NodeJS.ProcessEnv
        );
      }

      const rows = await profileRows(TENANT_A);

      expect(rows).toHaveLength(5);

      for (const row of rows) {
        expect(row.value_encrypted).toBeNull();
        expect(row.value_hash_keyed).toBeNull();
        expect(row.normalized_value.length).toBeGreaterThan(0);
        expect(row.value_hash).toBe(hashIdentifierValue(row.normalized_value));
      }
    });

    test("the same value in two tenants, or as two types, gives UNRELATED keyed hashes", async () => {
      await addProfileIdentifier(TENANT_A, "national_id", FAKE_NIK);
      await addProfileIdentifier(TENANT_A, "tax_id", FAKE_NIK);
      await addProfileIdentifier(TENANT_B, "national_id", FAKE_NIK);

      const [a, b, c] = [
        ...(await profileRows(TENANT_A)),
        ...(await profileRows(TENANT_B))
      ];
      const hashes = new Set([
        a!.value_hash_keyed,
        b!.value_hash_keyed,
        c!.value_hash_keyed
      ]);

      // Same key id prefix, three different digests.
      expect(hashes.size).toBe(3);
      // The legacy unkeyed hash of the three is IDENTICAL: that is the oracle.
      expect(new Set([a!.value_hash, b!.value_hash, c!.value_hash]).size).toBe(
        1
      );
    });
  });

  // --- profile_identity: duplicates ---------------------------------------------

  describe("profile identifiers: duplicates are refused across BOTH hash forms", () => {
    test("the same NIK twice is a duplicate; a soft-deleted twin does not block", async () => {
      await addProfileIdentifier(TENANT_A, "national_id", FAKE_NIK);

      expect(
        await attemptProfileIdentifier(TENANT_A, "national_id", FAKE_NIK)
      ).toBeInstanceOf(DuplicateIdentifierError);

      await getAdminSql()`
        UPDATE awcms_profile_identifiers SET deleted_at = now()
        WHERE tenant_id = ${TENANT_A}
      `;
      expect(
        (await addProfileIdentifier(TENANT_A, "national_id", FAKE_NIK))
          ?.identifierType
      ).toBe("national_id");
    });

    test("LEGACY form: a row written before release N (legacy hash only) blocks a keyed insert", async () => {
      // A pre-N row: plaintext and the unkeyed hash, NO protection columns.
      await getAdminSql()`
        INSERT INTO awcms_profile_identifiers
          (tenant_id, profile_id, identifier_type, normalized_value, value_hash, masked_value)
        VALUES (${TENANT_A}, ${profile(TENANT_A)}, 'national_id', ${FAKE_NIK},
                ${hashIdentifierValue(FAKE_NIK)}, '************0001')
      `;

      // The check alone sees it through the legacy hash (no keyed candidate matches).
      expect(
        await inTenant(TENANT_A, (tx) =>
          liveProfileIdentifierExists(
            tx,
            TENANT_A,
            "national_id",
            hashIdentifierValue(FAKE_NIK),
            []
          )
        )
      ).toBe(true);
      expect(
        await attemptProfileIdentifier(TENANT_A, "national_id", FAKE_NIK)
      ).toBeInstanceOf(DuplicateIdentifierError);
    });

    test("KEYED form across a ROTATION: a row keyed under the rotated-out key blocks, though NEITHER unique index can see it", async () => {
      const rings = profileRings();
      const purpose = profileIdentifierPurpose("national_id");
      // A row written under key `h1` whose legacy hash is a DIFFERENT marker
      // (the shape a later release leaves, once the legacy hash stops being a
      // key): the OLD index cannot see it. The new insert is keyed under `h2`
      // (first of the rotated ring): the NEW index cannot see it either.
      const h1Hash = keyedHashPrimary(
        FAKE_NIK,
        { purpose, tenantId: TENANT_A },
        rings.hash
      );
      const rotated = {
        ...ringEnv,
        PROFILE_IDENTIFIER_HASH_KEYS: `h2:${randomRing(["x"]).split(":")[1]},${ringEnv.PROFILE_IDENTIFIER_HASH_KEYS}`
      } as NodeJS.ProcessEnv;

      // A real envelope under the OLD ring so the row is whole (pair check).
      const first = await addProfileIdentifier(
        TENANT_A,
        "national_id",
        FAKE_NIK
      );
      await getAdminSql()`
        UPDATE awcms_profile_identifiers
        SET value_hash = ${"legacy-marker-" + crypto.randomUUID()}
        WHERE tenant_id = ${TENANT_A} AND id = ${first!.id}
      `;
      expect((await profileRows(TENANT_A))[0]!.value_hash_keyed).toBe(h1Hash);

      const rotatedRings = resolveProfileIdentifierRings(rotated);

      if (!rotatedRings.ok) throw new Error("fixture: rotated rings");

      // The check alone: the legacy hash does not match, ONLY a candidate does.
      const candidates = identifierHashCandidates(
        FAKE_NIK,
        { purpose, tenantId: TENANT_A },
        rotatedRings.rings
      );

      expect(candidates).toHaveLength(2);
      expect(
        await inTenant(TENANT_A, (tx) =>
          liveProfileIdentifierExists(
            tx,
            TENANT_A,
            "national_id",
            hashIdentifierValue(FAKE_NIK),
            candidates
          )
        )
      ).toBe(true);
      // The ACTIVE key alone would have missed it: that is why one candidate per ring key.
      expect(
        await inTenant(TENANT_A, (tx) =>
          liveProfileIdentifierExists(
            tx,
            TENANT_A,
            "national_id",
            hashIdentifierValue(FAKE_NIK),
            [candidates[0]!]
          )
        )
      ).toBe(false);
      // And through the writer.
      expect(
        await attemptProfileIdentifier(
          TENANT_A,
          "national_id",
          FAKE_NIK,
          rotated
        )
      ).toBeInstanceOf(DuplicateIdentifierError);
    });

    test("the duplicate check is ONE statement however many keys the ring holds", async () => {
      for (const count of [1, 4]) {
        const candidates = Array.from(
          { length: count },
          (_, index) => `h${index}:${"a".repeat(64)}`
        );
        const { queries } = await inTenant(TENANT_A, (tx) =>
          countQueries(tx, (counting) =>
            liveProfileIdentifierExists(
              counting,
              TENANT_A,
              "national_id",
              hashIdentifierValue(FAKE_NIK),
              candidates
            )
          )
        );

        expect(queries).toBe(1);
      }
    });

    test("the per-tenant advisory lock is REAL: held elsewhere, the writer waits; another tenant's is not blocked", async () => {
      const admin = getAdminSql();
      let blocked: unknown;
      let otherTenantRow: unknown;

      await admin.begin(async (holder) => {
        await holder`
          SELECT pg_advisory_xact_lock(hashtextextended(${identifierWriteLockName("profile_identity", TENANT_A)}, 0))
        `;

        blocked = await capture(
          inTenant(TENANT_A, async (tx) => {
            await tx.unsafe("SET LOCAL lock_timeout = '300ms'");

            return addIdentifierToProfile(
              tx,
              TENANT_A,
              actor(TENANT_A),
              profile(TENANT_A),
              {
                identifierType: "national_id",
                value: FAKE_NIK,
                isPrimary: false
              },
              "corr-1704",
              ringEnv
            );
          })
        );
        resetDatabaseCircuitBreakerForTests();

        // Tenant B has its own lock: not blocked while A's is held.
        otherTenantRow = await addProfileIdentifier(
          TENANT_B,
          "national_id",
          FAKE_NIK
        );
      });

      expect(errnoOf(blocked)).toBe("55P03");
      expect(otherTenantRow).not.toBeNull();
      expect(await profileRows(TENANT_A)).toHaveLength(0);

      // Released: the same write now goes through.
      expect(
        (await addProfileIdentifier(TENANT_A, "national_id", FAKE_NIK))?.id
      ).toBeDefined();
    });
  });

  // --- profile_identity: no ring --------------------------------------------------

  describe("profile identifiers: no ring, no write", () => {
    test("a protected type without its rings is refused, stores NOTHING, and says the same for every profile", async () => {
      const unknownProfile = crypto.randomUUID();

      for (const env of [
        {} as NodeJS.ProcessEnv,
        envWithout("PROFILE_IDENTIFIER_HASH_KEYS"),
        envWithout("PROFILE_IDENTIFIER_ENCRYPTION_KEYS"),
        // Malformed: not 32 bytes.
        {
          ...ringEnv,
          PROFILE_IDENTIFIER_HASH_KEYS: "h1:c2hvcnQ="
        } as NodeJS.ProcessEnv,
        // Overlapping: the hash ring IS the encryption ring.
        {
          ...ringEnv,
          PROFILE_IDENTIFIER_HASH_KEYS:
            ringEnv.PROFILE_IDENTIFIER_ENCRYPTION_KEYS
        } as NodeJS.ProcessEnv,
        // The OTHER dataset's rings do not stand in.
        envWithout(
          "PROFILE_IDENTIFIER_ENCRYPTION_KEYS",
          "PROFILE_IDENTIFIER_HASH_KEYS"
        )
      ]) {
        for (const profileId of [profile(TENANT_A), unknownProfile]) {
          const error = await attemptProfileIdentifier(
            TENANT_A,
            "national_id",
            FAKE_NIK,
            env,
            profileId
          );

          // One class, one fixed message: no ring, key, type or value in it.
          expect(error).toBeInstanceOf(IdentifierProtectionUnconfiguredError);
          expect(String((error as Error).message)).not.toContain(FAKE_NIK);
          expect(String((error as Error).message)).not.toMatch(/KEYS|national/);
        }
      }

      // Nothing was stored, in clear or otherwise.
      expect(await profileRows(TENANT_A)).toHaveLength(0);
    });
  });

  // --- the database refuses what the application should never write ---------------

  describe("the CHECKs, as the application role", () => {
    async function rawInsert(
      identifierType: string,
      encrypted: string | null,
      keyed: string | null
    ) {
      return capture(
        inTenant(
          TENANT_A,
          (tx) => tx`
          INSERT INTO awcms_profile_identifiers
            (tenant_id, profile_id, identifier_type, normalized_value, value_hash,
             masked_value, value_encrypted, value_hash_keyed)
          VALUES (${TENANT_A}, ${profile(TENANT_A)}, ${identifierType}, 'v',
                  ${crypto.randomUUID()}, 'm', ${encrypted}, ${keyed})
        `
        )
      );
    }

    const GOOD_ENCRYPTED = "v2:k1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA:AAAA";
    const GOOD_KEYED = `h1:${"a".repeat(64)}`;

    test("a well-formed pair on a protected type is accepted (the control for the refusals)", async () => {
      expect(
        await rawInsert("national_id", GOOD_ENCRYPTED, GOOD_KEYED)
      ).toBeUndefined();
    });

    test("a half-protected row (one column without the other) is refused", async () => {
      for (const [encrypted, keyed] of [
        [GOOD_ENCRYPTED, null],
        [null, GOOD_KEYED]
      ] as const) {
        const error = await rawInsert("national_id", encrypted, keyed);

        expect(errnoOf(error)).toBe("23514");
        expect(String((error as Error).message)).toContain(
          "awcms_profile_identifiers_protection_pair_check"
        );
        resetDatabaseCircuitBreakerForTests();
      }
    });

    test("an unprotected type may not carry the protection columns", async () => {
      for (const type of [
        "email",
        "phone",
        "whatsapp",
        "external_code",
        "other"
      ]) {
        const error = await rawInsert(type, GOOD_ENCRYPTED, GOOD_KEYED);

        expect(errnoOf(error)).toBe("23514");
        expect(String((error as Error).message)).toContain(
          "awcms_profile_identifiers_protection_type_check"
        );
        resetDatabaseCircuitBreakerForTests();
      }
    });

    test("an unprotected type admits the erasure sentinel PAIR and nothing mixed with it (audit HIGH-1)", async () => {
      for (const type of [
        "email",
        "phone",
        "whatsapp",
        "external_code",
        "other"
      ]) {
        // Both columns are the sentinel: what an erasure writes.
        expect(
          await rawInsert(
            type,
            ANONYMIZED_TEXT,
            `${ANONYMIZED_TEXT}:${crypto.randomUUID()}`
          )
        ).toBeUndefined();

        // The sentinel beside a real keyed hash, or a real envelope beside the
        // sentinel hash, is NOT an erasure: still refused by the type check.
        for (const [encrypted, keyed] of [
          [ANONYMIZED_TEXT, GOOD_KEYED],
          [GOOD_ENCRYPTED, `${ANONYMIZED_TEXT}:${crypto.randomUUID()}`]
        ] as const) {
          const error = await rawInsert(type, encrypted, keyed);

          expect(errnoOf(error)).toBe("23514");
          expect(String((error as Error).message)).toContain(
            "awcms_profile_identifiers_protection_type_check"
          );
          resetDatabaseCircuitBreakerForTests();
        }
      }
    });

    test("a malformed envelope or hash is refused, an unkeyed bare SHA-256 included", async () => {
      for (const [encrypted, keyed, constraint] of [
        ["not-an-envelope", GOOD_KEYED, "value_encrypted_check"],
        ["v1:k1:AAAA:AAAA:AAAA", GOOD_KEYED, "value_encrypted_check"],
        [GOOD_ENCRYPTED, "a".repeat(64), "value_hash_keyed_check"],
        [GOOD_ENCRYPTED, `H1:${"a".repeat(64)}`, "value_hash_keyed_check"],
        [GOOD_ENCRYPTED, `h1:${"a".repeat(63)}`, "value_hash_keyed_check"]
      ] as const) {
        const error = await rawInsert("national_id", encrypted, keyed);

        expect(errnoOf(error)).toBe("23514");
        expect(String((error as Error).message)).toContain(constraint);
        resetDatabaseCircuitBreakerForTests();
      }
    });

    test("the keyed unique index refuses a second live row with the same keyed hash, and ignores NULLs", async () => {
      const insert = (hash: string | null) =>
        capture(
          inTenant(
            TENANT_A,
            (tx) => tx`
            INSERT INTO awcms_profile_identifiers
              (tenant_id, profile_id, identifier_type, normalized_value, value_hash,
               masked_value, value_encrypted, value_hash_keyed)
            VALUES (${TENANT_A}, ${profile(TENANT_A)}, 'tax_id', 'v',
                    ${crypto.randomUUID()}, 'm',
                    ${hash === null ? null : GOOD_ENCRYPTED}, ${hash})
          `
          )
        );

      expect(await insert(GOOD_KEYED)).toBeUndefined();
      expect(errnoOf(await insert(GOOD_KEYED))).toBe("23505");
      resetDatabaseCircuitBreakerForTests();
      // Two unprotected-yet rows never collide on a NULL.
      expect(await insert(null)).toBeUndefined();
      expect(await insert(null)).toBeUndefined();
    });

    test("the runtime role never sees another tenant's protected rows (FORCE RLS)", async () => {
      await addProfileIdentifier(TENANT_B, "national_id", FAKE_NIK);

      const seen = await inTenant(
        TENANT_A,
        (tx) =>
          tx`SELECT count(*)::int AS n FROM awcms_profile_identifiers WHERE value_encrypted IS NOT NULL` as Promise<
            { n: number }[]
          >
      );

      expect(seen[0]!.n).toBe(0);
    });

    test("an assertRejected against a rejected cross-tenant write names the database, not the application", async () => {
      const error = await assertRejected(
        inTenant(
          TENANT_A,
          (tx) => tx`
            INSERT INTO awcms_profile_identifiers
              (tenant_id, profile_id, identifier_type, normalized_value, value_hash, masked_value)
            VALUES (${TENANT_B}, ${profile(TENANT_B)}, 'email', 'v', 'h', 'm')
          `
        ),
        "a write into another tenant"
      );

      expect(errnoOf(error)).toBe("42501");
      resetDatabaseCircuitBreakerForTests();
    });
  });

  // --- erasure --------------------------------------------------------------------

  describe("subject erasure overwrites the protection columns", () => {
    test("the ciphertext and the keyed hash do not survive an erasure", async () => {
      await addProfileIdentifier(TENANT_A, "national_id", FAKE_NIK);
      await addProfileIdentifier(TENANT_A, "tax_id", FAKE_NPWP);
      // The unprotected types are on the SAME profile (audit HIGH-1 of PR
      // #1787): the descriptor names the protection columns for the whole
      // table, so the erasure writes the sentinel to THEIR rows too, and the
      // type check of sql/690 must admit it or the whole erasure aborts 23514.
      await addProfileIdentifier(TENANT_A, "email", "subject-a@example.test");
      await addProfileIdentifier(TENANT_A, "phone", "+628123456789");

      // The subject: a tenant user whose identity points at the profile the
      // identifiers belong to.
      const admin = getAdminSql();
      const identity = (await admin`
        INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
        VALUES (${TENANT_A}, ${profile(TENANT_A)}, 'subject-a@example.test', 'x')
        RETURNING id
      `) as { id: string }[];
      const subjectUser = (await admin`
        INSERT INTO awcms_tenant_users (tenant_id, identity_id)
        VALUES (${TENANT_A}, ${identity[0]!.id})
        RETURNING id
      `) as { id: string }[];

      const before = await profileRows(TENANT_A);

      expect(before).toHaveLength(4);
      expect(
        before
          .filter((row) =>
            ["national_id", "tax_id"].includes(row.identifier_type)
          )
          .every((row) => row.value_encrypted !== null)
      ).toBe(true);
      expect(
        before
          .filter((row) => ["email", "phone"].includes(row.identifier_type))
          .every((row) => row.value_encrypted === null)
      ).toBe(true);

      await inTenant(TENANT_A, async (tx) => {
        const resolution = await resolveSubject(
          tx,
          TENANT_A,
          subjectUser[0]!.id
        );

        if (!resolution.resolved) throw new Error("subject did not resolve");

        const plan = buildSubjectPlan(
          collectSubjectDataDescriptors(listModules()),
          { ...resolution.subject, tenantId: TENANT_A }
        );
        const tables = plan.entries.map((entry) => entry.tableName);
        const columnTypes = await loadColumnTypes(tx, tables);
        const uniqueColumns = await loadUniqueColumns(tx, tables);

        return runSubjectErasure(
          tx,
          TENANT_A,
          plan,
          columnTypes,
          uniqueColumns,
          { revokedByTenantUserId: "00000000-0000-4000-8000-00000000a99e" }
        );
      });

      const after = await profileRows(TENANT_A);

      expect(after).toHaveLength(4);

      for (const [index, row] of after.entries()) {
        expect(row.normalized_value).toStartWith(ANONYMIZED_TEXT);
        expect(row.masked_value).toBe(ANONYMIZED_TEXT);
        expect(row.value_encrypted).toBe(ANONYMIZED_TEXT);
        // Under a unique index: a per-row sentinel the CHECK of sql/690 admits.
        expect(row.value_hash_keyed).toMatch(/^\[erased\]:[0-9a-f-]{36}$/);
        expect(row.value_hash_keyed).not.toBe(before[index]!.value_hash_keyed);
      }

      expect(JSON.stringify(after)).not.toContain(FAKE_NIK);
      expect(JSON.stringify(after)).not.toContain("subject-a@example.test");
      expect(JSON.stringify(after)).not.toContain("+628123456789");
      expect(JSON.stringify(after)).not.toContain(before[0]!.value_encrypted!);
    });
  });

  // --- procurement ----------------------------------------------------------------

  describe("supplier identifiers: dual-write, EVERY type", () => {
    const TYPES: [SupplierIdentifierType, string][] = [
      ["tax_id", FAKE_NPWP],
      ["business_id", "NIB-0000000000001"],
      ["payment_ref", FAKE_PAYMENT_REF],
      ["contact_ref", "SYNTHETIC-CONTACT-REF-0000"],
      ["other", "SYNTHETIC-OTHER-REF-000000"]
    ];

    test("each of the five types is stored as ciphertext plus keyed hash, bound by its own purpose", async () => {
      for (const [type, value] of TYPES) {
        const outcome = await addSupplierIdentifier(TENANT_A, type, value);

        expect(outcome.outcome).toBe("ok");
        expect(JSON.stringify(outcome)).not.toContain(value);
      }

      const rows = await supplierRows(TENANT_A);
      const rings = procurementRings();

      expect(rows).toHaveLength(5);

      for (const row of rows) {
        const [, value] = TYPES.find(([type]) => type === row.identifier_type)!;
        const context = {
          purpose: supplierIdentifierPurpose(
            row.identifier_type as SupplierIdentifierType
          ),
          tenantId: TENANT_A,
          rowId: row.id
        };

        expect(row.value_encrypted).toMatch(ENCRYPTED_SHAPE);
        expect(row.value_hash_keyed).toMatch(KEYED_SHAPE);
        // Release N: plaintext and legacy hash still written, still read.
        expect(row.normalized_value).toBe(value!);
        expect(
          decryptFieldToString(row.value_encrypted!, context, rings.encryption)
        ).toBe(value!);
        expect(row.value_hash_keyed).toBe(
          keyedHashPrimary(
            value!,
            { purpose: context.purpose, tenantId: TENANT_A },
            rings.hash
          )
        );
        // Another row, tenant or type fails to authenticate.
        expect(() =>
          decryptFieldToString(
            row.value_encrypted!,
            { ...context, tenantId: TENANT_B },
            rings.encryption
          )
        ).toThrow();
        expect(() =>
          decryptFieldToString(
            row.value_encrypted!,
            { ...context, rowId: crypto.randomUUID() },
            rings.encryption
          )
        ).toThrow();
        expect(() =>
          decryptFieldToString(
            row.value_encrypted!,
            {
              ...context,
              purpose: supplierIdentifierPurpose(
                row.identifier_type === "other" ? "tax_id" : "other"
              )
            },
            rings.encryption
          )
        ).toThrow();
      }
    });

    test("a duplicate is the SAME acknowledgement, with no second row and no audit row, in either form", async () => {
      const first = await addSupplierIdentifier(TENANT_A, "tax_id", FAKE_NPWP);
      const again = await addSupplierIdentifier(TENANT_A, "tax_id", FAKE_NPWP);

      expect(again).toEqual(first);
      expect(await supplierRows(TENANT_A)).toHaveLength(1);

      // LEGACY form: a pre-N row (no protection columns) for another value.
      const legacyValue = "SYNTHETIC-LEGACY-PAYMENT-000";

      await getAdminSql()`
        INSERT INTO awcms_procurement_supplier_identifiers
          (tenant_id, supplier_id, identifier_type, normalized_value, value_hash, masked_value, classification)
        VALUES (${TENANT_A}, ${supplier(TENANT_A)}, 'payment_ref', ${legacyValue},
                ${hashIdentifierValue(legacyValue)}, '****', 'confidential')
      `;
      const legacyAck = await addSupplierIdentifier(
        TENANT_A,
        "payment_ref",
        legacyValue
      );

      expect(legacyAck.outcome).toBe("ok");
      expect(
        (await supplierRows(TENANT_A)).filter(
          (row) => row.identifier_type === "payment_ref"
        )
      ).toHaveLength(1);

      // KEYED form across a rotation: the row's legacy hash is a different
      // marker, so only the keyed candidate of the rotated-out key can see it.
      const rotated = {
        ...ringEnv,
        PROCUREMENT_IDENTIFIER_HASH_KEYS: `h2:${randomRing(["x"]).split(":")[1]},${ringEnv.PROCUREMENT_IDENTIFIER_HASH_KEYS}`
      } as NodeJS.ProcessEnv;

      await getAdminSql()`
        UPDATE awcms_procurement_supplier_identifiers
        SET value_hash = ${"legacy-marker-" + crypto.randomUUID()}
        WHERE tenant_id = ${TENANT_A} AND identifier_type = 'tax_id'
      `;
      const rotatedAck = await addSupplierIdentifier(
        TENANT_A,
        "tax_id",
        FAKE_NPWP,
        rotated
      );

      expect(rotatedAck).toEqual(first);
      expect(
        (await supplierRows(TENANT_A)).filter(
          (row) => row.identifier_type === "tax_id"
        )
      ).toHaveLength(1);

      // Each form ALONE, on the check itself.
      const resolvedRotated = resolveProcurementIdentifierRings(rotated);

      if (!resolvedRotated.ok) throw new Error("fixture: rotated rings");

      const purpose = supplierIdentifierPurpose("tax_id");
      const candidates = identifierHashCandidates(
        FAKE_NPWP,
        { purpose, tenantId: TENANT_A },
        resolvedRotated.rings
      );
      const exists = (
        type: SupplierIdentifierType,
        legacy: string,
        keyed: string[]
      ) =>
        inTenant(TENANT_A, (tx) =>
          supplierIdentifierExists(
            tx,
            TENANT_A,
            supplier(TENANT_A),
            type,
            legacy,
            keyed
          )
        );

      // KEYED alone sees the rotated-out key's row; the ACTIVE key alone would not.
      expect(
        await exists("tax_id", hashIdentifierValue(FAKE_NPWP), candidates)
      ).toBe(true);
      expect(
        await exists("tax_id", hashIdentifierValue(FAKE_NPWP), [candidates[0]!])
      ).toBe(false);
      // LEGACY alone sees the pre-N row.
      expect(
        await exists("payment_ref", hashIdentifierValue(legacyValue), [])
      ).toBe(true);

      // Only the one fresh add was audited: a duplicate, in either form, is not.
      const audits = (await getAdminSql()`
        SELECT count(*)::int AS n FROM awcms_audit_events
        WHERE tenant_id = ${TENANT_A}
          AND action = 'procurement.supplier.identifier.added'
      `) as { n: number }[];

      expect(audits[0]!.n).toBe(1);
    });

    test("the per-tenant advisory lock is REAL for suppliers too", async () => {
      const admin = getAdminSql();
      let blocked: unknown;

      await admin.begin(async (holder) => {
        await holder`
          SELECT pg_advisory_xact_lock(hashtextextended(${identifierWriteLockName("procurement", TENANT_A)}, 0))
        `;

        blocked = await capture(
          inTenant(TENANT_A, async (tx) => {
            await tx.unsafe("SET LOCAL lock_timeout = '300ms'");

            return addIdentifier(
              tx,
              TENANT_A,
              supplier(TENANT_A),
              {
                actorTenantUserId: actor(TENANT_A),
                correlationId: "corr-1704"
              },
              { type: "tax_id", value: FAKE_NPWP, label: null },
              ringEnv
            );
          })
        );
        resetDatabaseCircuitBreakerForTests();
      });

      expect(errnoOf(blocked)).toBe("55P03");
      expect(await supplierRows(TENANT_A)).toHaveLength(0);
      // The PROFILE lock is another lock: held, it does not stop a supplier add.
      let profileHeld: unknown;

      await admin.begin(async (holder) => {
        await holder`
          SELECT pg_advisory_xact_lock(hashtextextended(${identifierWriteLockName("profile_identity", TENANT_A)}, 0))
        `;
        profileHeld = await addSupplierIdentifier(
          TENANT_A,
          "tax_id",
          FAKE_NPWP
        );
      });

      expect((profileHeld as { outcome: string }).outcome).toBe("ok");
    });

    test("no ring: the add AND the reveal answer the same refusal for every supplier, type and value, and store nothing", async () => {
      const knownIdentifier = await addSupplierIdentifier(
        TENANT_A,
        "tax_id",
        FAKE_NPWP
      );

      expect(knownIdentifier.outcome).toBe("ok");
      const [stored] = await supplierRows(TENANT_A);
      const unknownSupplier = crypto.randomUUID();

      for (const env of [
        {} as NodeJS.ProcessEnv,
        envWithout("PROCUREMENT_IDENTIFIER_HASH_KEYS"),
        envWithout("PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS"),
        {
          ...ringEnv,
          PROCUREMENT_IDENTIFIER_HASH_KEYS:
            ringEnv.PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS
        } as NodeJS.ProcessEnv,
        // The PROFILE rings do not stand in for procurement's.
        envWithout(
          "PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS",
          "PROCUREMENT_IDENTIFIER_HASH_KEYS"
        )
      ]) {
        for (const supplierId of [supplier(TENANT_A), unknownSupplier]) {
          for (const [type, value] of [
            ["tax_id", FAKE_NPWP],
            ["payment_ref", FAKE_PAYMENT_REF]
          ] as const) {
            expect(
              await addSupplierIdentifier(
                TENANT_A,
                type,
                value,
                env,
                supplierId
              )
            ).toEqual({ outcome: "protection_unconfigured" });
          }

          expect(
            await inTenant(TENANT_A, (tx) =>
              revealIdentifier(
                tx,
                TENANT_A,
                supplierId,
                supplierId === unknownSupplier
                  ? crypto.randomUUID()
                  : stored!.id,
                { actorTenantUserId: actor(TENANT_A), correlationId: "c" },
                env
              )
            )
          ).toEqual({ outcome: "protection_unconfigured" });
        }
      }

      // Nothing new was stored and no reveal was audited.
      expect(await supplierRows(TENANT_A)).toHaveLength(1);
      const revealAudits = (await getAdminSql()`
        SELECT count(*)::int AS n FROM awcms_audit_events
        WHERE tenant_id = ${TENANT_A}
          AND action = 'procurement.supplier.identifier.revealed'
      `) as { n: number }[];

      expect(revealAudits[0]!.n).toBe(0);
    });

    test("with the rings the reveal still returns the value from the OLD column (reads switch in N+2)", async () => {
      await addSupplierIdentifier(TENANT_A, "tax_id", FAKE_NPWP);
      const [row] = await supplierRows(TENANT_A);
      const revealed = await inTenant(TENANT_A, (tx) =>
        revealIdentifier(
          tx,
          TENANT_A,
          supplier(TENANT_A),
          row!.id,
          { actorTenantUserId: actor(TENANT_A), correlationId: "c" },
          ringEnv
        )
      );

      expect(revealed.outcome).toBe("ok");
      expect(
        (revealed as { identifier: { value: string } }).identifier.value
      ).toBe(FAKE_NPWP);
    });

    test("the supplier CHECKs: a half-protected row and a malformed value are refused as the application role", async () => {
      const insert = (encrypted: string | null, keyed: string | null) =>
        capture(
          inTenant(
            TENANT_A,
            (tx) => tx`
            INSERT INTO awcms_procurement_supplier_identifiers
              (tenant_id, supplier_id, identifier_type, normalized_value, value_hash,
               masked_value, value_encrypted, value_hash_keyed)
            VALUES (${TENANT_A}, ${supplier(TENANT_A)}, 'other', 'v',
                    ${crypto.randomUUID()}, 'm', ${encrypted}, ${keyed})
          `
          )
        );
      const GOOD_ENCRYPTED =
        "v2:k1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA:AAAA";

      for (const [encrypted, keyed, constraint] of [
        [GOOD_ENCRYPTED, null, "protection_pair_check"],
        [null, `h1:${"a".repeat(64)}`, "protection_pair_check"],
        ["nope", `h1:${"a".repeat(64)}`, "value_encrypted_check"],
        [GOOD_ENCRYPTED, "a".repeat(64), "value_hash_keyed_check"]
      ] as const) {
        const error = await insert(encrypted, keyed);

        expect(errnoOf(error)).toBe("23514");
        expect(String((error as Error).message)).toContain(constraint);
        resetDatabaseCircuitBreakerForTests();
      }
    });
  });

  // --- audit MEDIUM-1 / LOW-1 of PR #1787 -----------------------------------------

  describe("the largest value a writer accepts still fits the database (audit MEDIUM-1)", () => {
    test("a profile national_id of exactly 512 bytes is stored, a multibyte one included", async () => {
      // 512 bytes of 3-byte characters: 170 of them is 510 bytes.
      for (const value of ["7".repeat(512), "\u20ac".repeat(170)]) {
        const dto = await addProfileIdentifier(TENANT_A, "national_id", value);

        expect(JSON.stringify(dto)).not.toContain(value);
      }

      const rows = await profileRows(TENANT_A);

      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.value_encrypted!.length <= 4096)).toBe(
        true
      );
      // 512 bytes -> 683 base64url characters, plus at most 52 of envelope.
      expect(rows.every((row) => row.value_encrypted!.length < 760)).toBe(true);
    });

    test("a supplier value of the maximum 200 characters of 3-byte characters (600 bytes) is stored for every type", async () => {
      const value = "\u20ac".repeat(200);

      for (const type of [
        "tax_id",
        "business_id",
        "payment_ref",
        "contact_ref",
        "other"
      ] as const) {
        const outcome = await addSupplierIdentifier(TENANT_A, type, value);

        expect(outcome.outcome).toBe("ok");
      }

      const rows = await supplierRows(TENANT_A);

      expect(rows).toHaveLength(5);
      // 600 bytes -> 800 base64url characters, plus the envelope.
      expect(rows.every((row) => row.value_encrypted!.length < 900)).toBe(true);
    });
  });

  describe("the supplier insert swallows ONLY a dedup violation (audit LOW-1)", () => {
    test("the predicate matches the two real dedup indexes, taken from the database, and nothing else", async () => {
      await addSupplierIdentifier(TENANT_A, "tax_id", FAKE_NPWP);
      const [row] = await supplierRows(TENANT_A);
      const admin = getAdminSql();
      const tryInsert = (valueHash: string, keyed: string, id: string) =>
        capture(
          admin`
            INSERT INTO awcms_procurement_supplier_identifiers
              (id, tenant_id, supplier_id, identifier_type, normalized_value,
               value_hash, masked_value, value_encrypted, value_hash_keyed)
            VALUES (${id}, ${TENANT_A}, ${supplier(TENANT_A)}, 'tax_id', 'v',
                    ${valueHash}, 'm',
                    'v2:k1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA:AAAA', ${keyed})
          `
        );

      // Legacy index: same unkeyed hash, a different keyed hash.
      const legacy = await tryInsert(
        row!.value_hash,
        `h1:${"b".repeat(64)}`,
        crypto.randomUUID()
      );
      // Keyed index: same keyed hash, a different unkeyed hash.
      const keyed = await tryInsert(
        "another-legacy-hash",
        row!.value_hash_keyed!,
        crypto.randomUUID()
      );
      // Primary key: the row's own id with otherwise fresh hashes.
      const primaryKey = await tryInsert(
        "fresh-legacy-hash",
        `h1:${"c".repeat(64)}`,
        row!.id
      );

      expect(errnoOf(legacy)).toBe("23505");
      expect(errnoOf(keyed)).toBe("23505");
      expect(errnoOf(primaryKey)).toBe("23505");
      expect((legacy as { constraint?: string }).constraint).toBe(
        "awcms_procurement_supplier_identifiers_dedup_key"
      );
      expect((keyed as { constraint?: string }).constraint).toBe(
        "awcms_procurement_supplier_identifiers_keyed_dedup_key"
      );
      expect(isSupplierIdentifierDedupViolation(legacy)).toBe(true);
      expect(isSupplierIdentifierDedupViolation(keyed)).toBe(true);
      expect(isSupplierIdentifierDedupViolation(primaryKey)).toBe(false);
      expect(isSupplierIdentifierDedupViolation(new Error("x"))).toBe(false);
      expect(isSupplierIdentifierDedupViolation(undefined)).toBe(false);
    });

    test("a primary-key collision of the new row surfaces, it is not a quiet acknowledgement", async () => {
      await addSupplierIdentifier(TENANT_A, "tax_id", FAKE_NPWP);
      const [existing] = await supplierRows(TENANT_A);
      const spy = spyOn(crypto, "randomUUID").mockImplementationOnce(
        () => existing!.id as ReturnType<typeof crypto.randomUUID>
      );
      let outcome: unknown;

      try {
        outcome = await inTenant(TENANT_A, async (tx) => {
          try {
            return await addIdentifier(
              tx,
              TENANT_A,
              supplier(TENANT_A),
              {
                actorTenantUserId: actor(TENANT_A),
                correlationId: "corr-1704"
              },
              { type: "business_id", value: "NIB-0000000000002", label: null },
              ringEnv
            );
          } catch (error) {
            return error;
          }
        });
      } finally {
        spy.mockRestore();
      }

      expect(errnoOf(outcome)).toBe("23505");
      expect(isSupplierIdentifierDedupViolation(outcome)).toBe(false);
      expect(await supplierRows(TENANT_A)).toHaveLength(1);
    });
  });

  // --- redaction ------------------------------------------------------------------

  describe("masking: no audit row carries the value, the ciphertext or a hash", () => {
    test("neither writer leaks a value into the audit trail or its own response", async () => {
      const dto = await addProfileIdentifier(TENANT_A, "national_id", FAKE_NIK);
      await addProfileIdentifier(TENANT_A, "tax_id", FAKE_NPWP);
      const ack = await addSupplierIdentifier(TENANT_A, "tax_id", FAKE_NPWP);
      await addSupplierIdentifier(TENANT_A, "payment_ref", FAKE_PAYMENT_REF);

      const audit = JSON.stringify(
        await getAdminSql()`
          SELECT action, message, attributes FROM awcms_audit_events
          WHERE tenant_id = ${TENANT_A}
        `
      );
      const stored = [
        ...(await profileRows(TENANT_A)),
        ...(await supplierRows(TENANT_A))
      ];

      expect(audit).toContain("identifier_added");
      expect(audit).toContain("procurement.supplier.identifier.added");

      for (const secret of [
        FAKE_NIK,
        FAKE_NPWP,
        FAKE_PAYMENT_REF,
        ...stored.flatMap((row) => [
          row.value_encrypted!,
          row.value_hash_keyed!,
          row.value_hash
        ])
      ]) {
        expect(audit).not.toContain(secret);
        expect(JSON.stringify(dto)).not.toContain(secret);
        expect(JSON.stringify(ack)).not.toContain(secret);
      }

      // No 13-to-16 digit run (a NIK or an NPWP without punctuation) anywhere.
      expect(audit).not.toMatch(/\d{13,16}/);
    });
  });
});
