/**
 * ADR-0182 release N (Issue #1704), the half that needs no database: the shared
 * protection helper, the two datasets' ring resolvers, the env validator, the
 * 503 of the profile route, and the declarations that must follow the new
 * columns. The database half (ciphertext on disk, both-form duplicate check,
 * the advisory lock, the CHECKs, erasure) is in
 * `tests/integration/identifier-protection.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { checkIdentifierProtectionRingsConfigured } from "../scripts/security-readiness";
import {
  collectEnvWarnings,
  identifierProtectionKeyProblems,
  validateEnv
} from "../scripts/validate-env";
import {
  decryptFieldToString,
  keyedHash,
  parseKeyRing
} from "../src/lib/security/field-encryption";
import {
  combineIdentifierRings,
  identifierHashCandidates,
  identifierWriteLockName,
  protectIdentifierValue
} from "../src/lib/security/identifier-protection";
import {
  isProtectedProfileIdentifierType,
  profileIdentifierPurpose,
  resolveProfileIdentifierRings
} from "../src/modules/profile-identity/domain/identifier-protection";
import { IDENTIFIER_TYPES } from "../src/modules/profile-identity/domain/identifier";
import {
  MAX_IDENTIFIER_VALUE_BYTES,
  validateAddIdentifierInput
} from "../src/modules/profile-identity/domain/identifier-validation";
import { validateAddIdentifier as validateAddSupplierIdentifier } from "../src/modules/procurement/domain/procurement-validation";
import { IDENTIFIER_TYPES as SUPPLIER_TYPES } from "../src/modules/procurement/domain/procurement-types";
import {
  resolveProcurementIdentifierRings,
  supplierIdentifierPurpose
} from "../src/modules/procurement/domain/procurement-identifier-protection";
import { profileIdentityModule } from "../src/modules/profile-identity/module";
import { procurementModule } from "../src/modules/procurement/module";

const key = () => randomBytes(32).toString("base64");

const RINGS_ENV = {
  PROFILE_IDENTIFIER_ENCRYPTION_KEYS: `k1:${key()}`,
  PROFILE_IDENTIFIER_HASH_KEYS: `h1:${key()}`,
  PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS: `k1:${key()}`,
  PROCUREMENT_IDENTIFIER_HASH_KEYS: `h1:${key()}`
} as Record<string, string>;

const BASE_ENV = {
  APP_ENV: "development",
  APP_URL: "http://localhost:4321",
  DATABASE_URL: "postgres://awcms:awcms_password@localhost:5432/awcms"
} as Record<string, string | undefined>;

const TENANT = "11111111-1111-4111-8111-111111111111";
const OTHER_TENANT = "22222222-2222-4222-8222-222222222222";
const ROW = "33333333-3333-4333-8333-333333333333";
const NIK = "0000000000000001";

function profileRings() {
  const resolved = resolveProfileIdentifierRings(
    RINGS_ENV as NodeJS.ProcessEnv
  );

  if (!resolved.ok) throw new Error("fixture");

  return resolved.rings;
}

describe("protectIdentifierValue", () => {
  const purpose = profileIdentifierPurpose("national_id");

  test("the ciphertext round-trips under its purpose, tenant and row, and under nothing else", () => {
    const rings = profileRings();
    const { valueEncrypted, valueHashKeyed } = protectIdentifierValue(
      NIK,
      { purpose, tenantId: TENANT, rowId: ROW },
      rings
    );

    expect(valueEncrypted).toMatch(/^v2:k1:/);
    expect(valueEncrypted).not.toContain(NIK);
    expect(valueHashKeyed).toMatch(/^h1:[0-9a-f]{64}$/);
    expect(
      decryptFieldToString(
        valueEncrypted,
        { purpose, tenantId: TENANT, rowId: ROW },
        rings.encryption
      )
    ).toBe(NIK);

    // Every field of the binding is load-bearing: change one, it fails.
    for (const wrong of [
      { purpose, tenantId: OTHER_TENANT, rowId: ROW },
      { purpose, tenantId: TENANT, rowId: OTHER_TENANT },
      {
        purpose: profileIdentifierPurpose("tax_id"),
        tenantId: TENANT,
        rowId: ROW
      },
      {
        purpose: supplierIdentifierPurpose("tax_id"),
        tenantId: TENANT,
        rowId: ROW
      }
    ]) {
      expect(() =>
        decryptFieldToString(valueEncrypted, wrong, rings.encryption)
      ).toThrow();
    }
  });

  test("a fresh IV per call: two protections of one value share no ciphertext", () => {
    const rings = profileRings();
    const context = { purpose, tenantId: TENANT, rowId: ROW };

    expect(protectIdentifierValue(NIK, context, rings).valueEncrypted).not.toBe(
      protectIdentifierValue(NIK, context, rings).valueEncrypted
    );
  });

  test("the keyed hash is deterministic per tenant and purpose, and unrelated across either", () => {
    const rings = profileRings();
    const hash = (tenantId: string, p: string, rowId = ROW) =>
      protectIdentifierValue(NIK, { purpose: p, tenantId, rowId }, rings)
        .valueHashKeyed;

    // The row id is NOT in the hash domain: it is a lookup key, not a binding.
    expect(hash(TENANT, purpose)).toBe(hash(TENANT, purpose, OTHER_TENANT));
    expect(hash(TENANT, purpose)).not.toBe(hash(OTHER_TENANT, purpose));
    expect(hash(TENANT, purpose)).not.toBe(
      hash(TENANT, profileIdentifierPurpose("tax_id"))
    );
    expect(hash(TENANT, purpose)).not.toBe(
      hash(TENANT, supplierIdentifierPurpose("tax_id"))
    );
  });

  test("the hash key never encrypts: it is a different key from the encryption key", () => {
    const rings = profileRings();

    expect(rings.hash.keys[0]!.key.equals(rings.encryption.keys[0]!.key)).toBe(
      false
    );
  });

  test("an unkeyed digest is NOT what is stored: the keyed hash differs from SHA-256 of the value", () => {
    const rings = profileRings();
    const { valueHashKeyed } = protectIdentifierValue(
      NIK,
      { purpose, tenantId: TENANT, rowId: ROW },
      rings
    );
    const sha = new Bun.CryptoHasher("sha256").update(NIK).digest("hex");

    expect(valueHashKeyed).not.toContain(sha);
  });
});

describe("identifierHashCandidates", () => {
  test("ALWAYS one candidate per ring key, active first, whichever key wrote the row", () => {
    const hashRing = parseKeyRing(
      `h2:${key()},h1:${key()},h0:${key()}`,
      "TEST"
    );

    if (!hashRing.ok) throw new Error("fixture");

    const rings = { encryption: profileRings().encryption, hash: hashRing };
    const domain = {
      purpose: profileIdentifierPurpose("tax_id"),
      tenantId: TENANT
    };
    const candidates = identifierHashCandidates(NIK, domain, rings);

    expect(candidates).toHaveLength(3);
    expect(candidates.map((candidate) => candidate.split(":")[0])).toEqual([
      "h2",
      "h1",
      "h0"
    ]);
    // Each is the hash THAT key would have written.
    for (const [index, candidate] of candidates.entries()) {
      expect(candidate).toBe(keyedHash(NIK, domain, hashRing.keys[index]!));
    }
  });
});

describe("the ring pairs", () => {
  test("a dataset's rings resolve only when BOTH are present, valid and distinct", () => {
    expect(
      resolveProfileIdentifierRings(RINGS_ENV as NodeJS.ProcessEnv).ok
    ).toBe(true);
    expect(
      resolveProcurementIdentifierRings(RINGS_ENV as NodeJS.ProcessEnv).ok
    ).toBe(true);

    const cases: Record<string, NodeJS.ProcessEnv> = {
      none: {},
      "no hash ring": {
        PROFILE_IDENTIFIER_ENCRYPTION_KEYS:
          RINGS_ENV.PROFILE_IDENTIFIER_ENCRYPTION_KEYS
      },
      "no encryption ring": {
        PROFILE_IDENTIFIER_HASH_KEYS: RINGS_ENV.PROFILE_IDENTIFIER_HASH_KEYS
      },
      "short key": {
        ...RINGS_ENV,
        PROFILE_IDENTIFIER_HASH_KEYS: "h1:c2hvcnQ="
      },
      "placeholder key": {
        ...RINGS_ENV,
        PROFILE_IDENTIFIER_HASH_KEYS: `h1:${Buffer.from("changeme".repeat(5)).toString("base64")}`
      },
      "same ring twice": {
        ...RINGS_ENV,
        PROFILE_IDENTIFIER_HASH_KEYS:
          RINGS_ENV.PROFILE_IDENTIFIER_ENCRYPTION_KEYS
      },
      "one shared key among several": {
        ...RINGS_ENV,
        PROFILE_IDENTIFIER_HASH_KEYS: `h1:${key()},x9:${RINGS_ENV.PROFILE_IDENTIFIER_ENCRYPTION_KEYS!.split(":")[1]}`
      },
      "the OTHER dataset's rings do not stand in": {
        PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS:
          RINGS_ENV.PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS,
        PROCUREMENT_IDENTIFIER_HASH_KEYS:
          RINGS_ENV.PROCUREMENT_IDENTIFIER_HASH_KEYS
      }
    };

    for (const [name, env] of Object.entries(cases)) {
      expect(resolveProfileIdentifierRings(env).ok, name).toBe(false);
    }
  });

  test("the refusal reason names the variable, never a key", () => {
    const result = combineIdentifierRings(
      parseKeyRing(RINGS_ENV.PROFILE_IDENTIFIER_ENCRYPTION_KEYS, "A"),
      parseKeyRing(RINGS_ENV.PROFILE_IDENTIFIER_ENCRYPTION_KEYS, "B"),
      "A",
      "B"
    );

    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(
      RINGS_ENV.PROFILE_IDENTIFIER_ENCRYPTION_KEYS!.split(":")[1]!
    );
  });

  test("the lock name is per dataset and per tenant", () => {
    expect(identifierWriteLockName("profile_identity", TENANT)).not.toBe(
      identifierWriteLockName("procurement", TENANT)
    );
    expect(identifierWriteLockName("procurement", TENANT)).not.toBe(
      identifierWriteLockName("procurement", OTHER_TENANT)
    );
  });
});

describe("which types are protected", () => {
  test("profile: exactly national_id and tax_id", () => {
    const protectedTypes = IDENTIFIER_TYPES.filter((type) =>
      isProtectedProfileIdentifierType(type)
    );

    expect(protectedTypes).toEqual(["national_id", "tax_id"]);
  });

  test("supplier: EVERY type has its own purpose, so the table has one shape", () => {
    const purposes = SUPPLIER_TYPES.map((type) =>
      supplierIdentifierPurpose(type)
    );

    expect(new Set(purposes).size).toBe(SUPPLIER_TYPES.length);
    expect(SUPPLIER_TYPES).toHaveLength(5);
  });
});

describe("config:validate", () => {
  test("no ring at all is valid (an install that never stores a NIK needs none)", () => {
    expect(validateEnv(BASE_ENV)).toEqual([]);
    expect(identifierProtectionKeyProblems(BASE_ENV)).toEqual([]);
  });

  test("four distinct, well-formed rings are valid", () => {
    expect(validateEnv({ ...BASE_ENV, ...RINGS_ENV })).toEqual([]);
  });

  test("a pair is set together or not at all", () => {
    for (const present of [
      "PROFILE_IDENTIFIER_ENCRYPTION_KEYS",
      "PROFILE_IDENTIFIER_HASH_KEYS",
      "PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS",
      "PROCUREMENT_IDENTIFIER_HASH_KEYS"
    ]) {
      const problems = identifierProtectionKeyProblems({
        ...BASE_ENV,
        [present]: RINGS_ENV[present]
      });

      expect(problems.join(" ")).toContain("harus diisi bersama");
    }
  });

  test("a malformed or placeholder ring is refused, and no value is echoed", () => {
    for (const bad of [
      "h1:c2hvcnQ=",
      `h1:${Buffer.from("changeme".repeat(5)).toString("base64")}`,
      "not-a-ring",
      `H1:${key()}`
    ]) {
      const env = {
        ...BASE_ENV,
        ...RINGS_ENV,
        PROFILE_IDENTIFIER_HASH_KEYS: bad
      };
      const problems = identifierProtectionKeyProblems(env);

      expect(problems.length, bad).toBeGreaterThan(0);
      expect(problems.join(" ")).not.toContain(bad.split(":")[1] ?? bad);
    }
  });

  test("the two rings of a pair may not share a key", () => {
    const problems = identifierProtectionKeyProblems({
      ...BASE_ENV,
      ...RINGS_ENV,
      PROCUREMENT_IDENTIFIER_HASH_KEYS: `h1:${RINGS_ENV.PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS!.split(":")[1]}`
    });

    expect(problems.join(" ")).toContain("tidak boleh berbagi kunci");
  });

  test("no ring may share a key with the other dataset's rings, another module's ring or a single-key secret", () => {
    const shared = key();

    for (const [variable, other] of [
      [
        "PROFILE_IDENTIFIER_ENCRYPTION_KEYS",
        "PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS"
      ],
      ["PROFILE_IDENTIFIER_HASH_KEYS", "PROCUREMENT_IDENTIFIER_HASH_KEYS"],
      [
        "PROFILE_IDENTIFIER_HASH_KEYS",
        "PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS"
      ],
      ["PROCUREMENT_IDENTIFIER_HASH_KEYS", "CRM_LEADS_ENCRYPTION_KEYS"],
      ["PROFILE_IDENTIFIER_ENCRYPTION_KEYS", "CHANNEL_SECRETS_ENCRYPTION_KEYS"],
      ["PROFILE_IDENTIFIER_ENCRYPTION_KEYS", "AUTH_MFA_SECRET_ENCRYPTION_KEY"]
    ] as const) {
      const single = other.endsWith("_KEY");
      const problems = identifierProtectionKeyProblems({
        ...BASE_ENV,
        ...RINGS_ENV,
        [variable]: `${variable.includes("HASH") ? "h9" : "k9"}:${shared}`,
        [other]: single ? shared : `z9:${shared}`
      });

      expect(problems.join(" "), `${variable} vs ${other}`).toContain(
        "tidak boleh berbagi kunci"
      );
    }
  });

  test("the OTHER modules refuse to share a key with these rings too (both directions)", () => {
    const shared = key();
    const crm = validateEnv({
      ...BASE_ENV,
      CRM_LEADS_ENCRYPTION_KEYS: `k1:${shared}`,
      CRM_LEADS_HASH_KEYS: `h1:${key()}`,
      PROFILE_IDENTIFIER_HASH_KEYS: `h5:${shared}`,
      PROFILE_IDENTIFIER_ENCRYPTION_KEYS: `k5:${key()}`
    });

    expect(crm.join(" ")).toContain("tidak boleh berbagi kunci");
  });

  test("a production deployment without a dataset's rings is WARNED, never failed; development is not nagged", () => {
    const production = { ...BASE_ENV, APP_ENV: "production" };

    expect(
      collectEnvWarnings(production).filter((warning) =>
        warning.includes("IDENTIFIER_PROTECTION_UNCONFIGURED")
      )
    ).toHaveLength(2);
    expect(
      collectEnvWarnings({ ...production, ...RINGS_ENV }).filter((warning) =>
        warning.includes("IDENTIFIER_PROTECTION_UNCONFIGURED")
      )
    ).toHaveLength(0);
    expect(
      collectEnvWarnings({
        ...production,
        PROFILE_IDENTIFIER_ENCRYPTION_KEYS:
          RINGS_ENV.PROFILE_IDENTIFIER_ENCRYPTION_KEYS,
        PROFILE_IDENTIFIER_HASH_KEYS: RINGS_ENV.PROFILE_IDENTIFIER_HASH_KEYS
      }).filter((warning) => warning.includes("PROCUREMENT"))
    ).toHaveLength(1);
    expect(
      collectEnvWarnings(BASE_ENV).filter((warning) =>
        warning.includes("IDENTIFIER_PROTECTION")
      )
    ).toHaveLength(0);
  });

  test("production refuses a placeholder ring value", () => {
    const problems = validateEnv({
      ...BASE_ENV,
      APP_ENV: "production",
      APP_URL: "https://example.com",
      PROFILE_IDENTIFIER_ENCRYPTION_KEYS: "k1:changeme",
      PROFILE_IDENTIFIER_HASH_KEYS: `h1:${key()}`
    });

    expect(
      problems.some((problem) =>
        problem.startsWith("PROFILE_IDENTIFIER_ENCRYPTION_KEYS")
      )
    ).toBe(true);
  });
});

describe("module descriptors", () => {
  test("each module declares its own two rings as secret rules, and nothing else", () => {
    expect(
      profileIdentityModule.environment?.rules?.map((rule) => [
        rule.name,
        rule.secret
      ])
    ).toEqual([
      ["PROFILE_IDENTIFIER_ENCRYPTION_KEYS", true],
      ["PROFILE_IDENTIFIER_HASH_KEYS", true]
    ]);
    expect(
      procurementModule.environment?.rules?.map((rule) => [
        rule.name,
        rule.secret
      ])
    ).toEqual([
      ["PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS", true],
      ["PROCUREMENT_IDENTIFIER_HASH_KEYS", true]
    ]);
    // No job holds a ring in release N.
    expect(profileIdentityModule.environment?.jobScoped).toBeUndefined();
    expect(procurementModule.environment?.jobScoped).toBeUndefined();
  });

  test("the protection columns are redacted from every export and anonymized by an erasure where one applies", () => {
    const profileEntry = profileIdentityModule.subjectData!.find(
      (entry) => entry.tableName === "awcms_profile_identifiers"
    )!;
    const supplierEntry = procurementModule.subjectData!.find(
      (entry) => entry.tableName === "awcms_procurement_supplier_identifiers"
    )!;

    for (const column of ["value_encrypted", "value_hash_keyed"]) {
      expect(profileEntry.redactedColumns).toContain(column);
      expect(profileEntry.anonymizedColumns).toContain(column);
      expect(supplierEntry.redactedColumns).toContain(column);
    }
  });
});

describe("the value length is a 400 from validation, not a database error (audit MEDIUM-1)", () => {
  const profileBody = (value: string, identifierType = "national_id") => ({
    identifierType,
    value
  });

  test("a profile value over 512 UTF-8 bytes is invalid on the value field, for every type", () => {
    for (const type of IDENTIFIER_TYPES) {
      const result = validateAddIdentifierInput(
        profileBody("1".repeat(800), type)
      );

      expect(result.valid, type).toBe(false);
      expect(
        !result.valid && result.errors.map((error) => error.field)
      ).toEqual(["value"]);
    }
  });

  test("the limit is in BYTES: 171 three-byte characters (513 bytes) is refused, 170 (510) is accepted", () => {
    expect(
      validateAddIdentifierInput(profileBody("\u20ac".repeat(171))).valid
    ).toBe(false);
    expect(
      validateAddIdentifierInput(profileBody("\u20ac".repeat(170))).valid
    ).toBe(true);
    expect(
      validateAddIdentifierInput(
        profileBody("1".repeat(MAX_IDENTIFIER_VALUE_BYTES))
      ).valid
    ).toBe(true);
    expect(
      validateAddIdentifierInput(
        profileBody("1".repeat(MAX_IDENTIFIER_VALUE_BYTES + 1))
      ).valid
    ).toBe(false);
  });

  test("the limit counts the TRIMMED value (what is stored), not the padding around it", () => {
    expect(
      validateAddIdentifierInput(
        profileBody(`   ${"1".repeat(MAX_IDENTIFIER_VALUE_BYTES)}   `)
      ).valid
    ).toBe(true);
  });

  test("the largest envelope a profile value can produce fits the 4096 CHECK with the worst case-mapping growth to spare", () => {
    const rings = profileRings();
    // 3x growth is the worst a Unicode case mapping adds (U+0390 upper-cases to
    // three code points); only email lower-cases, at most 1.5x. Bound it at 3x.
    const worst = "a".repeat(MAX_IDENTIFIER_VALUE_BYTES * 3);
    const { valueEncrypted } = protectIdentifierValue(
      worst,
      {
        purpose: profileIdentifierPurpose("national_id"),
        tenantId: TENANT,
        rowId: ROW
      },
      rings
    );

    expect(valueEncrypted.length).toBeLessThan(4096);
  });

  test("a supplier value is capped at 200 characters, which is at most 600 bytes and fits too", () => {
    expect(
      validateAddSupplierIdentifier({ type: "tax_id", value: "1".repeat(201) })
        .valid
    ).toBe(false);

    const result = validateAddSupplierIdentifier({
      type: "tax_id",
      value: "\u20ac".repeat(200)
    });

    expect(result.valid).toBe(true);

    const { valueEncrypted } = protectIdentifierValue(
      "\u20ac".repeat(200),
      {
        purpose: supplierIdentifierPurpose("tax_id"),
        tenantId: TENANT,
        rowId: ROW
      },
      profileRings()
    );

    expect(valueEncrypted.length).toBeLessThan(1024);
  });
});

describe("rings of two datasets never share a key at runtime (audit LOW-2)", () => {
  const sharedKey = key();
  const env = (over: Record<string, string>) =>
    ({ ...RINGS_ENV, ...over }) as NodeJS.ProcessEnv;

  test("the two datasets' rings are accepted when all four are distinct", () => {
    expect(resolveProfileIdentifierRings(env({})).ok).toBe(true);
    expect(resolveProcurementIdentifierRings(env({})).ok).toBe(true);
  });

  test("every cross-dataset pairing of one shared key is refused, from BOTH sides", () => {
    const pairs: [string, string][] = [
      [
        "PROFILE_IDENTIFIER_ENCRYPTION_KEYS",
        "PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS"
      ],
      [
        "PROFILE_IDENTIFIER_ENCRYPTION_KEYS",
        "PROCUREMENT_IDENTIFIER_HASH_KEYS"
      ],
      [
        "PROFILE_IDENTIFIER_HASH_KEYS",
        "PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS"
      ],
      ["PROFILE_IDENTIFIER_HASH_KEYS", "PROCUREMENT_IDENTIFIER_HASH_KEYS"]
    ];

    for (const [profileName, procurementName] of pairs) {
      const shared = env({
        [profileName]: `p1:${sharedKey}`,
        [procurementName]: `q1:${sharedKey}`
      });

      for (const result of [
        resolveProfileIdentifierRings(shared),
        resolveProcurementIdentifierRings(shared)
      ]) {
        expect(result.ok, `${profileName} / ${procurementName}`).toBe(false);
        expect(JSON.stringify(result)).not.toContain(sharedKey);
      }
    }
  });

  test("sharing a key in a NON-active position of a ring (a rotation leftover) is refused too", () => {
    const shared = env({
      PROCUREMENT_IDENTIFIER_HASH_KEYS: `h2:${key()},h1:${sharedKey}`,
      PROFILE_IDENTIFIER_ENCRYPTION_KEYS: `k2:${key()},k1:${sharedKey}`
    });

    expect(resolveProfileIdentifierRings(shared).ok).toBe(false);
    expect(resolveProcurementIdentifierRings(shared).ok).toBe(false);
  });

  test("a deployment that configured only ONE dataset still resolves it", () => {
    const only = {
      PROFILE_IDENTIFIER_ENCRYPTION_KEYS:
        RINGS_ENV.PROFILE_IDENTIFIER_ENCRYPTION_KEYS,
      PROFILE_IDENTIFIER_HASH_KEYS: RINGS_ENV.PROFILE_IDENTIFIER_HASH_KEYS
    } as NodeJS.ProcessEnv;

    expect(resolveProfileIdentifierRings(only).ok).toBe(true);
    expect(resolveProcurementIdentifierRings(only).ok).toBe(false);
  });
});

describe("security:readiness: the identifier rings are present for every active module (audit MEDIUM-2)", () => {
  const ACTIVE = [
    { key: "profile_identity", status: "active" },
    { key: "procurement", status: "active" }
  ];
  const production = (over: Record<string, string | undefined> = {}) =>
    ({ APP_ENV: "production", ...RINGS_ENV, ...over }) as NodeJS.ProcessEnv;

  test("production with all four distinct rings passes", () => {
    const result = checkIdentifierProtectionRingsConfigured(
      production(),
      ACTIVE
    );

    expect(result.status).toBe("pass");
    expect(result.severity).toBe("critical");
  });

  test("production with NO ring fails critical and names both datasets, never a value", () => {
    const result = checkIdentifierProtectionRingsConfigured(
      {
        APP_ENV: "production"
      } as NodeJS.ProcessEnv,
      ACTIVE
    );

    expect(result.status).toBe("fail");
    expect(result.severity).toBe("critical");
    expect(result.evidence).toContain("profile_identity");
    expect(result.evidence).toContain("procurement");
    expect(result.evidence).toContain("IDENTIFIER_PROTECTION_UNCONFIGURED");
  });

  test("each dataset is checked on its own: one pair missing fails, naming only that module", () => {
    for (const [moduleKey, names] of [
      [
        "profile_identity",
        ["PROFILE_IDENTIFIER_ENCRYPTION_KEYS", "PROFILE_IDENTIFIER_HASH_KEYS"]
      ],
      [
        "procurement",
        [
          "PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS",
          "PROCUREMENT_IDENTIFIER_HASH_KEYS"
        ]
      ]
    ] as const) {
      const result = checkIdentifierProtectionRingsConfigured(
        production({ [names[0]]: undefined, [names[1]]: undefined }),
        ACTIVE
      );

      expect(result.status, moduleKey).toBe("fail");
      expect(result.evidence).toContain(`${moduleKey}:`);
      expect(
        ["profile_identity", "procurement"]
          .filter((other) => other !== moduleKey)
          .some((other) => result.evidence.includes(`${other}:`))
      ).toBe(false);
    }
  });

  test("a ring that is set but half a pair, malformed, or shared across datasets fails too", () => {
    const shared = key();
    const cases: Record<string, NodeJS.ProcessEnv> = {
      "half a pair": production({ PROFILE_IDENTIFIER_HASH_KEYS: undefined }),
      malformed: production({
        PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS: "k1:not-base64"
      }),
      "shared across datasets": production({
        PROFILE_IDENTIFIER_ENCRYPTION_KEYS: `p1:${shared}`,
        PROCUREMENT_IDENTIFIER_HASH_KEYS: `q1:${shared}`
      })
    };

    for (const [label, env] of Object.entries(cases)) {
      const result = checkIdentifierProtectionRingsConfigured(env, ACTIVE);

      expect(result.status, label).toBe("fail");
      expect(result.evidence, label).not.toContain(shared);
    }
  });

  test("a module that is not active is not required to carry rings", () => {
    const result = checkIdentifierProtectionRingsConfigured(
      { APP_ENV: "production" } as NodeJS.ProcessEnv,
      [
        { key: "profile_identity", status: "active" },
        { key: "procurement", status: "experimental" }
      ]
    );

    expect(result.status).toBe("fail");
    expect(result.evidence).toContain("profile_identity:");
    expect(result.evidence).not.toContain("procurement:");
    expect(
      checkIdentifierProtectionRingsConfigured(
        { APP_ENV: "production" } as NodeJS.ProcessEnv,
        []
      ).status
    ).toBe("pass");
  });

  test("outside production nothing is required (an info pass)", () => {
    for (const appEnv of ["development", undefined]) {
      const result = checkIdentifierProtectionRingsConfigured(
        { APP_ENV: appEnv } as NodeJS.ProcessEnv,
        ACTIVE
      );

      expect(result.status).toBe("pass");
      expect(result.severity).toBe("info");
    }
  });

  test("against the REAL module registry both datasets are active and required", () => {
    const result = checkIdentifierProtectionRingsConfigured({
      APP_ENV: "production"
    } as NodeJS.ProcessEnv);

    expect(result.status).toBe("fail");
    expect(result.evidence).toContain("profile_identity:");
    expect(result.evidence).toContain("procurement:");
  });

  test("the check is registered in the run, before the check that closes the shared pool", async () => {
    const source = await Bun.file("scripts/security-readiness.ts").text();
    const body = source.slice(
      source.indexOf("export async function runSecurityReadinessChecks")
    );
    const at = body.indexOf("checkIdentifierProtectionRingsConfigured()");

    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(body.indexOf("checkEntitlementBlastRadius"));
  });
});
