/**
 * MFA recovery-code hardening (Issue #1960, finding A-SEC-08).
 *
 * A recovery code bypasses the second factor, so entropy and the hash
 * construction are the whole control. These tests pin:
 *
 * - the code carries 80 bits (16 base32 characters), not 40;
 * - the stored hash is an HMAC under a server-side pepper: it changes when the
 *   pepper changes, and it cannot be recomputed from the code alone;
 * - pre-#1960 codes (8 characters, unkeyed sha256) still verify, once, until
 *   the person regenerates;
 * - pepper rotation: a ring that still holds the old key keeps verifying, a
 *   ring that dropped it does not;
 * - with no usable pepper a current-format code fails CLOSED and no recovery
 *   code statement is issued.
 *
 * Pure (no database): the verification path runs against a recording fake
 * transaction, the same technique as `identity-access-g10-regressions.test.ts`.
 */
import { createHash, randomBytes } from "node:crypto";

import { describe, expect, test } from "bun:test";

import {
  generateRecoveryCode,
  hashLegacyRecoveryCode,
  hashRecoveryCode,
  normalizeRecoveryCode,
  recoveryCodeLookup,
  resolveRecoveryPepperRing,
  RECOVERY_CODE_BYTE_LENGTH,
  RECOVERY_CODE_LENGTH
} from "../src/lib/auth/mfa-recovery-code";
import { base32Decode } from "../src/lib/auth/totp";
import {
  regenerateRecoveryCodes,
  verifyStepUpFactor,
  verifyTotpEnrollment
} from "../src/modules/identity-access/application/mfa";
import { checkMfaRecoveryPepperConfigured } from "../scripts/security-readiness";
import { validateEnv } from "../scripts/validate-env";

/** 32 non-constant bytes: the ring parser refuses constant and placeholder keys. */
function pepperKey(seed: number): Buffer {
  return Buffer.from(
    Array.from({ length: 32 }, (_, index) => (index * 7 + seed) % 256)
  );
}

function ringEnv(...entries: [string, number][]): NodeJS.ProcessEnv {
  return {
    AUTH_MFA_RECOVERY_PEPPER_KEYS: entries
      .map(([id, seed]) => `${id}:${pepperKey(seed).toString("base64")}`)
      .join(",")
  } as NodeJS.ProcessEnv;
}

function ringOf(env: NodeJS.ProcessEnv) {
  const resolved = resolveRecoveryPepperRing(env);

  if (!resolved.ok) throw new Error(resolved.reason);

  return resolved.ring;
}

const PRINCIPAL = "11111111-1111-4111-8111-111111111111";
const OTHER_PRINCIPAL = "22222222-2222-4222-8222-222222222222";
const CODE = "ABCD-EFGH-JKLM-NPQR";

describe("recovery code generation", () => {
  test("a code is 16 base32 characters in four dashed groups", () => {
    for (let i = 0; i < 50; i += 1) {
      const code = generateRecoveryCode();

      expect(code).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/);
      expect(normalizeRecoveryCode(code)).toHaveLength(RECOVERY_CODE_LENGTH);
    }
  });

  test("a code carries at least 80 bits: 10 bytes round-trip through base32", () => {
    expect(RECOVERY_CODE_BYTE_LENGTH * 8).toBeGreaterThanOrEqual(80);

    const decoded = base32Decode(normalizeRecoveryCode(generateRecoveryCode()));

    expect(decoded).toHaveLength(RECOVERY_CODE_BYTE_LENGTH);
  });

  test("codes do not repeat across a large sample", () => {
    const seen = new Set<string>();

    for (let i = 0; i < 2000; i += 1) seen.add(generateRecoveryCode());

    expect(seen.size).toBe(2000);
  });
});

describe("keyed recovery-code hash", () => {
  const env = ringEnv(["k1", 3]);

  test("is `hmac:<keyId>:<hex>` and normalization-insensitive", () => {
    const ring = ringOf(env);
    const canonical = hashRecoveryCode(CODE, PRINCIPAL, ring);

    expect(canonical).toMatch(/^hmac:k1:[0-9a-f]{64}$/);
    expect(hashRecoveryCode(CODE.toLowerCase(), PRINCIPAL, ring)).toBe(
      canonical
    );
    expect(hashRecoveryCode(CODE.replaceAll("-", ""), PRINCIPAL, ring)).toBe(
      canonical
    );
    expect(
      hashRecoveryCode(` ${CODE.replaceAll("-", " ")} `, PRINCIPAL, ring)
    ).toBe(canonical);
  });

  test("changes when the pepper changes: it cannot be recomputed without the pepper", () => {
    const first = hashRecoveryCode(CODE, PRINCIPAL, ringOf(ringEnv(["k1", 3])));
    const second = hashRecoveryCode(
      CODE,
      PRINCIPAL,
      ringOf(ringEnv(["k1", 5]))
    );

    expect(first).not.toBe(second);
  });

  test("is not the unkeyed sha256 of the code", () => {
    const stored = hashRecoveryCode(CODE, PRINCIPAL, ringOf(env));
    const unkeyed = createHash("sha256")
      .update(normalizeRecoveryCode(CODE))
      .digest("hex");

    expect(stored).not.toContain(unkeyed);
  });

  test("different codes, and the same code for different people, hash differently", () => {
    const ring = ringOf(env);

    expect(hashRecoveryCode("AAAA-BBBB-CCCC-DDDD", PRINCIPAL, ring)).not.toBe(
      hashRecoveryCode("AAAA-BBBB-CCCC-DDDE", PRINCIPAL, ring)
    );
    expect(hashRecoveryCode(CODE, PRINCIPAL, ring)).not.toBe(
      hashRecoveryCode(CODE, OTHER_PRINCIPAL, ring)
    );
  });

  test("hashes under the ACTIVE (first) key", () => {
    const rotated = ringOf(ringEnv(["k2", 9], ["k1", 3]));

    expect(hashRecoveryCode(CODE, PRINCIPAL, rotated)).toMatch(/^hmac:k2:/);
  });
});

describe("pepper ring resolution", () => {
  test("no ring is unusable (there is no default pepper)", () => {
    expect(resolveRecoveryPepperRing({} as NodeJS.ProcessEnv).ok).toBe(false);
  });

  test("a short, constant or placeholder key is refused", () => {
    for (const raw of [
      `k1:${Buffer.alloc(16, 7).toString("base64")}`,
      `k1:${Buffer.alloc(32, 7).toString("base64")}`,
      `k1:${Buffer.from("changeme-changeme-changeme-changeme").subarray(0, 32).toString("base64")}`
    ]) {
      expect(
        resolveRecoveryPepperRing({
          AUTH_MFA_RECOVERY_PEPPER_KEYS: raw
        } as NodeJS.ProcessEnv).ok
      ).toBe(false);
    }
  });

  test("a pepper that is also the TOTP encryption key is refused", () => {
    const shared = pepperKey(3);
    const resolved = resolveRecoveryPepperRing({
      AUTH_MFA_RECOVERY_PEPPER_KEYS: `k1:${shared.toString("base64")}`,
      AUTH_MFA_SECRET_ENCRYPTION_KEY: shared.toString("base64")
    } as NodeJS.ProcessEnv);

    expect(resolved.ok).toBe(false);
    expect(resolved.ok ? "" : resolved.reason).toContain(
      "AUTH_MFA_SECRET_ENCRYPTION_KEY"
    );
  });
});

describe("recovery code lookup", () => {
  test("an 8-character legacy code needs no pepper and yields only the unkeyed hash", () => {
    const lookup = recoveryCodeLookup("ABCD-EFGH", PRINCIPAL, {});
    const expected = `sha256:${createHash("sha256").update("ABCDEFGH").digest("hex")}`;

    expect(lookup).toEqual({ status: "candidates", hashes: [expected] });
    expect(hashLegacyRecoveryCode("abcd-efgh")).toBe(expected);
  });

  test("a 16-character code with no usable pepper fails closed", () => {
    expect(recoveryCodeLookup(CODE, PRINCIPAL, {})).toEqual({
      status: "misconfigured"
    });
  });

  test("a 16-character code yields one keyed hash per ring key, active first", () => {
    const env = ringEnv(["k2", 9], ["k1", 3]);
    const lookup = recoveryCodeLookup(CODE, PRINCIPAL, env);

    expect(lookup.status).toBe("candidates");
    if (lookup.status !== "candidates") return;

    expect(lookup.hashes).toHaveLength(2);
    expect(lookup.hashes[0]).toMatch(/^hmac:k2:/);
    expect(lookup.hashes[1]).toMatch(/^hmac:k1:/);
    expect(lookup.hashes.some((hash) => hash.startsWith("sha256:"))).toBe(
      false
    );
  });

  test("any other length is refused before hashing", () => {
    const env = ringEnv(["k1", 3]);

    for (const code of [
      "",
      "ABCD",
      "ABCD-EFGH-JKLM",
      "ABCD-EFGH-JKLM-NPQR-S"
    ]) {
      expect(recoveryCodeLookup(code, PRINCIPAL, env)).toEqual({
        status: "unrecognized"
      });
    }
  });
});

describe("rotation: a rotated-out key verifies only while it stays in the ring", () => {
  test("a hash written under k1 is a candidate while k1 is in the ring, not after it is dropped", () => {
    const stored = hashRecoveryCode(
      CODE,
      PRINCIPAL,
      ringOf(ringEnv(["k1", 3]))
    );

    const during = recoveryCodeLookup(
      CODE,
      PRINCIPAL,
      ringEnv(["k2", 9], ["k1", 3])
    );
    const after = recoveryCodeLookup(CODE, PRINCIPAL, ringEnv(["k2", 9]));

    expect(during.status === "candidates" && during.hashes).toContain(stored);
    expect(after.status === "candidates" && after.hashes).not.toContain(stored);
  });
});

/**
 * A fake transaction standing for one principal with an ACTIVE factor and ONE
 * unused recovery code row stored as `storedHash`. The recovery-code UPDATE
 * only "finds" the row when the hash bound into it equals `storedHash`, and it
 * is single-use: after one hit the row is spent.
 */
function fakeTx(storedHash: string): {
  tx: Bun.SQL;
  recoveryStatements: () => number;
  boundHashes: () => unknown[];
} {
  let spent = false;
  let recoveryStatements = 0;
  const boundHashes: unknown[] = [];
  const tx = ((strings: TemplateStringsArray, ...args: unknown[]) => {
    const sql = strings.raw.join("?");

    if (sql.includes("FROM awcms_identities")) {
      return Promise.resolve([{ principal_id: PRINCIPAL }]);
    }
    if (sql.includes("SELECT id, secret_ciphertext")) {
      return Promise.resolve([
        {
          id: "f1",
          secret_ciphertext: "x",
          last_used_step: 0,
          failed_verify_count: 0,
          locked_until: null
        }
      ]);
    }
    if (sql.includes("FOR UPDATE")) {
      return Promise.resolve([{ failed_verify_count: 0, locked_until: null }]);
    }
    if (
      sql.includes("awcms_principal_mfa_recovery_codes") &&
      sql.includes("used_at =")
    ) {
      recoveryStatements += 1;
      boundHashes.push(...args.filter((arg) => typeof arg === "string"));

      if (!spent && args.includes(storedHash)) {
        spent = true;
        return Promise.resolve([{ id: "rc1" }]);
      }

      return Promise.resolve([]);
    }

    return Promise.resolve([]);
  }) as unknown as Bun.SQL;

  return {
    tx,
    recoveryStatements: () => recoveryStatements,
    boundHashes: () => boundHashes
  };
}

async function present(
  storedHash: string,
  recoveryCode: string,
  env: NodeJS.ProcessEnv
) {
  const fake = fakeTx(storedHash);
  const result = await verifyStepUpFactor(
    fake.tx,
    "t1",
    "i1",
    { recoveryCode },
    env,
    new Date()
  );

  return { result, fake };
}

describe("recovery code verification", () => {
  const env = ringEnv(["k1", 3]);

  test("a code issued under the keyed hash verifies once, and only once", async () => {
    const stored = hashRecoveryCode(CODE, PRINCIPAL, ringOf(env));
    const fake = fakeTx(stored);
    const verify = () =>
      verifyStepUpFactor(
        fake.tx,
        "t1",
        "i1",
        { recoveryCode: CODE },
        env,
        new Date()
      );

    expect(await verify()).toEqual({
      ok: true,
      proof: { method: "recovery_code" }
    });
    expect(await verify()).toEqual({ ok: false, code: "MFA_INVALID_CODE" });
  });

  test("a pre-#1960 code (8 characters, unkeyed sha256) still verifies, once, with no pepper configured", async () => {
    const stored = hashLegacyRecoveryCode("ABCD-EFGH");
    const fake = fakeTx(stored);
    const verify = () =>
      verifyStepUpFactor(
        fake.tx,
        "t1",
        "i1",
        { recoveryCode: "abcdefgh" },
        {},
        new Date()
      );

    expect(await verify()).toEqual({
      ok: true,
      proof: { method: "recovery_code" }
    });
    expect(await verify()).toEqual({ ok: false, code: "MFA_INVALID_CODE" });
  });

  test("the stored hash alone is not enough: the unkeyed hash of a 16-character code never matches the keyed row", async () => {
    // What an attacker with a database copy but no pepper can compute.
    const guessable = `sha256:${createHash("sha256")
      .update(normalizeRecoveryCode(CODE))
      .digest("hex")}`;
    const stored = hashRecoveryCode(CODE, PRINCIPAL, ringOf(env));
    const { result, fake } = await present(guessable, CODE, env);

    expect(stored).not.toBe(guessable);
    expect(result).toEqual({ ok: false, code: "MFA_INVALID_CODE" });
    expect(
      fake.boundHashes().some((value) => String(value).startsWith("sha256:"))
    ).toBe(false);
  });

  test("a code hashed under a rotated-out pepper verifies while that key stays in the ring", async () => {
    const stored = hashRecoveryCode(
      CODE,
      PRINCIPAL,
      ringOf(ringEnv(["k1", 3]))
    );

    const kept = await present(stored, CODE, ringEnv(["k2", 9], ["k1", 3]));
    const dropped = await present(stored, CODE, ringEnv(["k2", 9]));

    expect(kept.result.ok).toBe(true);
    expect(dropped.result).toEqual({ ok: false, code: "MFA_INVALID_CODE" });
  });

  test("a code hashed for another person never verifies for this one", async () => {
    const stored = hashRecoveryCode(CODE, OTHER_PRINCIPAL, ringOf(env));
    const { result } = await present(stored, CODE, env);

    expect(result).toEqual({ ok: false, code: "MFA_INVALID_CODE" });
  });

  test("with no usable pepper a current-format code fails closed and issues no recovery statement", async () => {
    const stored = hashRecoveryCode(CODE, PRINCIPAL, ringOf(env));
    const { result, fake } = await present(stored, CODE, {});

    expect(result).toEqual({ ok: false, code: "MFA_MISCONFIGURED" });
    expect(fake.recoveryStatements()).toBe(0);
  });

  test("a code of any other length issues no recovery statement", async () => {
    const { result, fake } = await present("anything", "ABCD-EFGH-JKLM", env);

    expect(result).toEqual({ ok: false, code: "MFA_INVALID_CODE" });
    expect(fake.recoveryStatements()).toBe(0);
  });
});

/** A transaction that records every statement and answers none of them. */
function silentTx(): { tx: Bun.SQL; statements: string[] } {
  const statements: string[] = [];
  const tx = ((strings: TemplateStringsArray) => {
    statements.push(strings.raw.join("?"));

    return Promise.resolve([]);
  }) as unknown as Bun.SQL;

  return { tx, statements };
}

describe("fail closed before anything is changed", () => {
  test("regeneration with no usable pepper changes nothing: the old set is not deleted", async () => {
    const { tx, statements } = silentTx();
    const result = await regenerateRecoveryCodes(tx, "t1", "i1", {});

    expect(result).toEqual({ ok: false, code: "MFA_MISCONFIGURED" });
    expect(statements).toEqual([]);
  });

  test("enrolment completion with no usable pepper changes nothing: no factor is activated", async () => {
    const { tx, statements } = silentTx();
    const result = await verifyTotpEnrollment(
      tx,
      "t1",
      "i1",
      "123456",
      {
        AUTH_MFA_SECRET_ENCRYPTION_KEY: pepperKey(11).toString("base64")
      } as NodeJS.ProcessEnv,
      new Date(),
      "binding"
    );

    expect(result).toEqual({ ok: false, code: "MFA_MISCONFIGURED" });
    expect(statements).toEqual([]);
  });
});

describe("configuration gates", () => {
  const encryptionKey = randomBytes(32).toString("base64");

  test("security:readiness is informational when MFA is off", () => {
    const result = checkMfaRecoveryPepperConfigured({} as NodeJS.ProcessEnv);

    expect(result.status).toBe("pass");
    expect(result.severity).toBe("info");
  });

  test("security:readiness fails critical when MFA is on and the ring is missing", () => {
    const result = checkMfaRecoveryPepperConfigured({
      AUTH_MFA_ENABLED: "true"
    } as NodeJS.ProcessEnv);

    expect(result.status).toBe("fail");
    expect(result.severity).toBe("critical");
  });

  test("security:readiness passes with a valid ring", () => {
    const result = checkMfaRecoveryPepperConfigured({
      AUTH_MFA_ENABLED: "true",
      AUTH_MFA_SECRET_ENCRYPTION_KEY: encryptionKey,
      ...ringEnv(["k1", 3])
    } as NodeJS.ProcessEnv);

    expect(result.status).toBe("pass");
  });

  test("config:validate requires the ring when MFA is enabled, and only then", () => {
    const base = {
      APP_ENV: "development",
      DATABASE_URL: "postgres://u:p@localhost:5432/awcms"
    };
    const on = {
      ...base,
      AUTH_MFA_ENABLED: "true",
      AUTH_MFA_SECRET_ENCRYPTION_KEY: encryptionKey
    };
    const pepperProblems = (env: Record<string, string>) =>
      validateEnv(env).filter((problem) =>
        problem.includes("AUTH_MFA_RECOVERY_PEPPER_KEYS")
      );

    expect(pepperProblems(base)).toEqual([]);
    expect(pepperProblems(on)).toHaveLength(1);
    expect(
      pepperProblems({
        ...on,
        ...(ringEnv(["k1", 3]) as Record<string, string>)
      })
    ).toEqual([]);
  });
});
