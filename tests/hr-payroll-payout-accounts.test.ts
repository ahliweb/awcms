/**
 * How a payout account is protected, checked and answered, without a database
 * (Issue #959, ADR-0137). Every key and every account number is built at run time;
 * none is real.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";

import { REPO_ROOT } from "../scripts/lib/repo-files";
import { checkPayoutAccountRingsConfigured } from "../scripts/security-readiness";
import { collectEnvWarnings, validateEnv } from "../scripts/validate-env";
import { envelopeKeyId } from "../src/lib/security/field-encryption";
import type { IdentifierRings } from "../src/lib/security/identifier-protection";
import { resolvePayoutAccountRings } from "../src/lib/security/payout-account-rings";
import {
  PAYOUT_ACCOUNT_RECEIPT_KEYS,
  projectStoredAcknowledgementBody,
  projectStoredPayoutAccountBody,
  toPayoutAccountAcknowledgement,
  toPayoutAccountReceipt
} from "../src/modules/hr-payroll/application/hr-payroll-payout-receipt";
import { requirePayoutRings } from "../src/modules/hr-payroll/application/hr-payroll-payout-route-support";
import {
  PAYOUT_REVEAL_LIMIT,
  PAYOUT_REVEAL_WINDOW_SECONDS
} from "../src/modules/hr-payroll/application/hr-payroll-payout-reveal-limit";
import { PAYROLL_DPIA_VERSION } from "../src/modules/_shared/payroll-dpia-addendum-gate";
import { redactSensitiveAttributes } from "../src/modules/_shared/redaction";
import {
  accountHashCandidates,
  maskAccountNumber,
  planAccountRekey,
  protectAccountNumber,
  readAccountNumber
} from "../src/modules/hr-payroll/domain/hr-payroll-payout-account";
import {
  validatePayoutAccount,
  validateReason,
  validateRekey
} from "../src/modules/hr-payroll/domain/hr-payroll-validation";

const TENANT = "a9590000-0000-4000-8000-00000000000a";
const OTHER_TENANT = "a9590000-0000-4000-8000-00000000000b";
const ROW = "a9590000-0000-4000-8000-000000000001";
const OTHER_ROW = "a9590000-0000-4000-8000-000000000002";
const EMPLOYMENT = "a9590000-0000-4000-8000-0000000000e1";
/** Sixteen digits that belong to nobody. */
const NUMBER = Array.from({ length: 16 }, (_, i) => (i * 7) % 10).join("");

/** Different bytes, because the ring refuses a key that repeats one. */
const material = (seed: number, length: number) =>
  Buffer.from(
    Array.from({ length }, (_, i) => (seed * 53 + i * 7) % 256)
  ).toString("base64");
const entry = (id: string, seed: number, length = 32) =>
  `${id}:${material(seed, length)}`;
const env = (encryption?: string, hash?: string, extra = {}) =>
  ({
    HR_PAYOUT_ENCRYPTION_KEYS: encryption,
    HR_PAYOUT_HASH_KEYS: hash,
    ...extra
  }) as unknown as NodeJS.ProcessEnv;

function rings(encryption: string, hash: string): IdentifierRings {
  const resolved = resolvePayoutAccountRings(env(encryption, hash));

  if (!resolved.ok) throw new Error(resolved.reason);

  return resolved.rings;
}

const OLD = rings(entry("e1", 1), entry("h1", 2));
const NEW = rings(
  `${entry("e2", 3)},${entry("e1", 1)}`,
  `${entry("h2", 4)},${entry("h1", 2)}`
);

function stored(ring = OLD, id = ROW, tenantId = TENANT) {
  return {
    id,
    payout_scheme: "bank" as const,
    ...protectAccountNumber(
      NUMBER,
      { tenantId, rowId: id, scheme: "bank" },
      ring
    )
  };
}

describe("the key rings fail closed", () => {
  test.each([
    ["encryption missing", undefined, entry("h1", 2)],
    ["hash missing", entry("e1", 1), undefined],
    ["both empty", "", ""],
    ["31 bytes", entry("e1", 1, 31), entry("h1", 2)],
    ["33 bytes", entry("e1", 1, 33), entry("h1", 2)],
    ["no key id", material(1, 32), entry("h1", 2)],
    ["not base64", "e1:%%%", entry("h1", 2)],
    ["one id twice", `${entry("e1", 1)},${entry("e1", 3)}`, entry("h1", 2)],
    ["one key for both", entry("e1", 1), entry("h1", 1)]
  ])("%s", (_name, encryption, hash) => {
    expect(resolvePayoutAccountRings(env(encryption, hash)).ok).toBe(false);
  });

  test.each([
    "PROFILE_IDENTIFIER_ENCRYPTION_KEYS",
    "PROFILE_IDENTIFIER_HASH_KEYS",
    "PROCUREMENT_IDENTIFIER_ENCRYPTION_KEYS",
    "PROCUREMENT_IDENTIFIER_HASH_KEYS"
  ])("a key shared with %s is refused", (name) => {
    for (const seed of [1, 2]) {
      const resolved = resolvePayoutAccountRings(
        env(entry("e1", 1), entry("h1", 2), { [name]: entry("x1", seed) })
      );

      expect(resolved.ok).toBe(false);
      if (!resolved.ok) expect(resolved.reason).toContain(name);
    }
  });

  test("a route without keys answers 503, and neither the answer nor the log has a key", async () => {
    const saved = { ...process.env };
    const logged: unknown[] = [];
    const spies = (["log", "error", "warn", "info"] as const).map((method) =>
      spyOn(console, method).mockImplementation((...parts) => {
        logged.push(parts);
      })
    );
    const bad = entry("e1", 1, 31);

    try {
      process.env.HR_PAYOUT_ENCRYPTION_KEYS = bad;
      process.env.HR_PAYOUT_HASH_KEYS = entry("h1", 2);
      const answer = requirePayoutRings();

      expect(answer).toBeInstanceOf(Response);
      const response = answer as Response;
      const body = await response.text();

      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(JSON.parse(body).error.code).toBe("PAYOUT_ENCRYPTION_UNAVAILABLE");
      expect(`${body}${JSON.stringify(logged)}`).not.toContain(
        bad.slice(3, 20)
      );
    } finally {
      for (const spy of spies) spy.mockRestore();
      for (const name of ["HR_PAYOUT_ENCRYPTION_KEYS", "HR_PAYOUT_HASH_KEYS"]) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
    }
  });
});

describe("what is stored", () => {
  test("no stored value has the number, and the row reads back", () => {
    const row = stored();
    const text = JSON.stringify(row);

    expect(text).not.toContain(NUMBER);
    expect(text).not.toContain(Buffer.from(NUMBER).toString("base64url"));
    expect(row.account_mask).toBe(`****${NUMBER.slice(-4)}`);
    expect(readAccountNumber(row, TENANT, OLD)).toEqual({
      ok: true,
      accountNumber: NUMBER
    });
  });

  test("the stored shapes are the ones the CHECKs of the migration accept, for the shortest and the longest number", () => {
    const sql = readFileSync(
      `${REPO_ROOT}/sql/1391_awcms_hr_payout_accounts_schema.sql`,
      "utf8"
    );
    const pattern = (column: string) =>
      new RegExp(
        new RegExp(String.raw`${column} ~\s+'([^']+)'`).exec(sql)![1]!
      );

    for (const number of ["12345", "9".repeat(34)]) {
      const row = protectAccountNumber(
        number,
        { tenantId: TENANT, rowId: ROW, scheme: "wallet" },
        OLD
      );

      expect(row.account_ciphertext).toMatch(pattern("account_ciphertext"));
      expect(row.account_hash).toMatch(pattern("account_hash"));
      expect(row.account_mask).toMatch(pattern("account_mask"));
      expect(row.account_hash.startsWith(`${row.hash_key_id}:`)).toBe(true);

      for (const column of [
        "account_ciphertext",
        "account_hash",
        "account_mask"
      ]) {
        expect(number).not.toMatch(pattern(column));
      }
    }
  });

  test("a short number is masked whole, and the mask never says how long a number is", () => {
    expect(maskAccountNumber("1234567")).toBe("****");
    expect(maskAccountNumber("12345678")).toBe("****5678");
    expect(maskAccountNumber("9".repeat(34))).toHaveLength(8);
  });

  test("a ciphertext is bound to its tenant, its row and its scheme", () => {
    const row = stored();

    for (const [moved, tenantId] of [
      [row, OTHER_TENANT],
      [{ ...row, id: OTHER_ROW }, TENANT],
      [{ ...row, payout_scheme: "wallet" as const }, TENANT]
    ] as const) {
      expect(readAccountNumber(moved, tenantId, OLD).ok).toBe(false);
    }
  });

  test("a hash finds the same number in the same tenant and scheme only, under every key", () => {
    const row = stored();
    const candidates = (tenantId: string, scheme: "bank" | "wallet") =>
      accountHashCandidates(NUMBER, { tenantId, scheme }, NEW);

    expect(candidates(TENANT, "bank")).toHaveLength(2);
    expect(candidates(TENANT, "bank")).toContain(row.account_hash);
    expect(candidates(OTHER_TENANT, "bank")).not.toContain(row.account_hash);
    expect(candidates(TENANT, "wallet")).not.toContain(row.account_hash);
  });

  test("an altered ciphertext, a missing key and a hash of another number are not read", () => {
    const row = stored();
    const last = row.account_ciphertext.at(-1) === "A" ? "B" : "A";
    const altered = `${row.account_ciphertext.slice(0, -2)}${last}${row.account_ciphertext.at(-1)}`;
    const other = protectAccountNumber(
      `${NUMBER}1`,
      { tenantId: TENANT, rowId: ROW, scheme: "bank" },
      OLD
    );

    expect(
      readAccountNumber({ ...row, account_ciphertext: altered }, TENANT, OLD).ok
    ).toBe(false);
    expect(
      readAccountNumber(row, TENANT, rings(entry("e9", 9), entry("h1", 2))).ok
    ).toBe(false);
    expect(
      readAccountNumber(row, TENANT, rings(entry("e1", 1), entry("h9", 9)))
    ).toEqual({ ok: false, failure: "UNKNOWN_HASH_KEY" });
    expect(
      readAccountNumber(
        { ...row, account_hash: other.account_hash },
        TENANT,
        OLD
      )
    ).toEqual({ ok: false, failure: "HASH_MISMATCH" });
  });
});

describe("a key rotation", () => {
  test("moves both halves to the first keys, keeps the number, and then has nothing to do", () => {
    const row = stored();
    const plan = planAccountRekey(row, TENANT, NEW);

    if (plan.outcome !== "rekey") throw new Error(plan.outcome);

    const moved = { ...row, ...plan.stored };

    expect(envelopeKeyId(moved.account_ciphertext)).toBe("e2");
    expect(moved.hash_key_id).toBe("h2");
    expect(readAccountNumber(moved, TENANT, NEW)).toEqual({
      ok: true,
      accountNumber: NUMBER
    });
    expect(planAccountRekey(moved, TENANT, NEW)).toEqual({
      outcome: "current"
    });
    // And it no longer needs the old keys.
    expect(
      readAccountNumber(moved, TENANT, rings(entry("e2", 3), entry("h2", 4))).ok
    ).toBe(true);
  });

  test("one ring alone: the ciphertext stays, or the hash stays", () => {
    const row = stored();
    const hashOnly = planAccountRekey(
      row,
      TENANT,
      rings(entry("e1", 1), `${entry("h2", 4)},${entry("h1", 2)}`)
    );
    const ciphertextOnly = planAccountRekey(
      row,
      TENANT,
      rings(`${entry("e2", 3)},${entry("e1", 1)}`, entry("h1", 2))
    );

    if (hashOnly.outcome !== "rekey" || ciphertextOnly.outcome !== "rekey") {
      throw new Error("expected two plans");
    }
    expect(hashOnly.stored.account_ciphertext).toBe(row.account_ciphertext);
    expect(hashOnly.stored.hash_key_id).toBe("h2");
    expect(ciphertextOnly.stored.account_hash).toBe(row.account_hash);
    expect(envelopeKeyId(ciphertextOnly.stored.account_ciphertext)).toBe("e2");
  });

  test("a hash whose key is gone is computed again; a row that cannot be trusted is left alone", () => {
    const row = stored();
    const lostHashKey = planAccountRekey(
      row,
      TENANT,
      rings(entry("e1", 1), entry("h2", 4))
    );

    expect(lostHashKey.outcome).toBe("rekey");
    expect(
      planAccountRekey(row, TENANT, rings(entry("e2", 3), entry("h1", 2)))
        .outcome
    ).toBe("unreadable");
    expect(
      planAccountRekey(
        { ...row, account_hash: `h1:${"0".repeat(64)}` },
        TENANT,
        NEW
      )
    ).toEqual({ outcome: "unreadable", failure: "HASH_MISMATCH" });
  });
});

describe("the body of a new account", () => {
  const good = {
    employmentId: EMPLOYMENT,
    payoutScheme: "bank",
    bankCode: "014",
    holderName: "Siti Nur'aini",
    accountNumber: NUMBER
  };

  test("a good body is accepted, and grouping is removed from the number", () => {
    const grouped = `${NUMBER.slice(0, 4)} ${NUMBER.slice(4, 8)}-${NUMBER.slice(8)}`;

    for (const body of [
      good,
      { ...good, accountNumber: grouped },
      { ...good, employmentId: EMPLOYMENT.toUpperCase() }
    ]) {
      expect(validatePayoutAccount(body)).toEqual({
        valid: true,
        value: good as never
      });
    }

    const mixed = validatePayoutAccount({
      ...good,
      payoutScheme: "wallet",
      bankCode: "WALLETX",
      holderName: "Ōno Ayumi, S.Kom.",
      accountNumber: "ab12c"
    });

    expect(mixed.valid && mixed.value.accountNumber).toBe("AB12C");
  });

  test.each([
    ["employmentId", ["x", "", 5, null, undefined, [EMPLOYMENT]]],
    ["payoutScheme", ["card", "BANK", "", 1, null, undefined]],
    [
      "bankCode",
      [
        "14",
        "01234",
        NUMBER,
        "bca",
        "B",
        "B".repeat(16),
        "BCA'",
        "014\n",
        14,
        null,
        undefined
      ]
    ],
    [
      "holderName",
      [
        "",
        " ",
        " Siti",
        "Siti ",
        `Siti ${NUMBER}`,
        "Siti\nNur",
        "Siti\u0000",
        "<script>",
        "=cmd",
        "A".repeat(121),
        7,
        null,
        undefined
      ]
    ],
    [
      "accountNumber",
      [
        "1234",
        "9".repeat(35),
        " ".repeat(100_000),
        "12345;DROP",
        "12345\n",
        "١٢٣٤٥٦",
        12345678,
        null,
        undefined,
        { $ne: 1 }
      ]
    ]
  ] as [string, unknown[]][])(
    "%s is refused when it is wrong",
    (field, values) => {
      for (const value of values) {
        const result = validatePayoutAccount({ ...good, [field]: value });

        expect(result.valid, `${field}=${String(value).slice(0, 40)}`).toBe(
          false
        );
        if (!result.valid) {
          expect(result.errors.map((error) => error.field)).toEqual([field]);
          // A message says what is expected and never repeats what was sent.
          expect(JSON.stringify(result.errors)).not.toContain(NUMBER);
        }
      }
    }
  );

  test("an unknown key is refused, a stamp or a status included", () => {
    for (const key of ["status", "approvedBy", "tenantId", "accountMask"]) {
      const result = validatePayoutAccount({ ...good, [key]: "x" });

      expect(result.valid).toBe(false);
      if (!result.valid) expect(result.errors[0]!.field).toBe(key);
    }
    for (const body of [null, undefined, [], "x", 1]) {
      expect(validatePayoutAccount(body).valid).toBe(false);
    }
  });

  test("a reason is a code, and a rotation takes only the id it stopped at", () => {
    expect(validateReason({ reasonCode: "bank_transfer_check" }).valid).toBe(
      true
    );
    for (const body of [
      {},
      null,
      { reasonCode: "" },
      { reasonCode: "Free text" },
      { reasonCode: NUMBER },
      { reasonCode: "a".repeat(41) },
      { reasonCode: "ok", more: 1 }
    ]) {
      expect(validateReason(body).valid).toBe(false);
    }

    expect(validateRekey(null)).toEqual({
      valid: true,
      value: { after: null }
    });
    expect(validateRekey({ after: ROW })).toEqual({
      valid: true,
      value: { after: ROW }
    });
    for (const body of [{ after: "x" }, { after: 1 }, { limit: 5 }, []]) {
      expect(validateRekey(body).valid).toBe(false);
    }
  });
});

describe("what a mutation answers", () => {
  const full = {
    id: ROW,
    employmentId: EMPLOYMENT,
    payoutScheme: "bank",
    bankCode: "014",
    holderName: "Siti",
    accountMask: "****1234",
    status: "approved",
    proposedAt: "2098-01-01T00:00:00.000Z",
    approvedAt: "2098-01-02T00:00:00.000Z",
    retiredAt: null,
    laterColumn: "x"
  };

  test("the receipt is the allow-list and the mark, nothing else", () => {
    expect(Object.keys(toPayoutAccountReceipt(full)).sort()).toEqual(
      [...PAYOUT_ACCOUNT_RECEIPT_KEYS, "masked"].sort()
    );
    expect(
      projectStoredPayoutAccountBody({ success: true, data: full, extra: 1 })
    ).toEqual({ success: true, data: toPayoutAccountReceipt(full), meta: {} });
    for (const broken of [null, "text", {}, { data: 5 }]) {
      expect(projectStoredPayoutAccountBody(broken)).toEqual({
        success: true,
        data: { masked: true },
        meta: {}
      });
    }
  });

  test("adding answers one constant, on a replay too", () => {
    expect(toPayoutAccountAcknowledgement()).toEqual({
      masked: true,
      received: true
    });
    expect(projectStoredAcknowledgementBody()).toEqual({
      success: true,
      data: { masked: true, received: true },
      meta: {}
    });
  });
});

describe("the deployment", () => {
  const readinessSource = readFileSync(
    `${REPO_ROOT}/scripts/security-readiness.ts`,
    "utf8"
  );
  const addendum = {
    HR_PAYROLL_DPIA_ADDENDUM_REF: "invented-test-deployment",
    HR_PAYROLL_DPIA_ADDENDUM_APPROVED_ON: "2026-01-02",
    HR_PAYROLL_DPIA_ADDENDUM_SHA256: "a".repeat(64),
    HR_PAYROLL_DPIA_ADOPTED_VERSION: PAYROLL_DPIA_VERSION
  };
  const encryption = entry("e1", 1);
  const hash = entry("h1", 2);
  const about = (lines: string[]) =>
    lines.filter((line) => line.includes("HR_PAYOUT_"));

  test("config:validate refuses half a pair, a bad key and a key that is used twice", () => {
    expect(about(validateEnv(env(encryption, hash)))).toEqual([]);
    expect(about(validateEnv(env()))).toEqual([]);

    for (const bad of [
      env(encryption),
      env(undefined, hash),
      env(entry("e1", 1, 16), hash),
      env("no-colon", hash),
      env(encryption, entry("h1", 1)),
      env(encryption, hash, { PROFILE_IDENTIFIER_HASH_KEYS: entry("p1", 1) }),
      env(encryption, hash, {
        AUTH_MFA_SECRET_ENCRYPTION_KEY: material(1, 32)
      })
    ]) {
      const problems = about(validateEnv(bad));

      expect(problems.length).toBeGreaterThan(0);
      // Which variable, never what is in it.
      expect(problems.join()).not.toContain(material(1, 32));
      expect(problems.join()).not.toContain(material(2, 32));
    }
  });

  test("it warns about missing keys only where payroll is switched on", () => {
    const production = { ...addendum, APP_ENV: "production" };

    expect(
      about(
        collectEnvWarnings(env(undefined, undefined, { APP_ENV: "production" }))
      )
    ).toEqual([]);
    expect(
      about(collectEnvWarnings(env(undefined, undefined, production)))
    ).toHaveLength(1);
    expect(
      about(collectEnvWarnings(env(encryption, hash, production)))
    ).toEqual([]);
  });

  test("security:readiness needs the keys where payroll is on, refuses bad ones everywhere, and shows none", () => {
    const status = (source: NodeJS.ProcessEnv) =>
      checkPayoutAccountRingsConfigured(source).status;

    expect(status(env())).toBe("pass");
    expect(status(env(encryption, hash))).toBe("pass");
    expect(status(env(encryption, hash, addendum))).toBe("pass");
    expect(status(env(undefined, undefined, addendum))).toBe("fail");

    for (const bad of [
      env(encryption),
      env(encryption, entry("h1", 1)),
      env(entry("e1", 1, 31), hash)
    ]) {
      const result = checkPayoutAccountRingsConfigured(bad);

      expect(result.status).toBe("fail");
      expect(result.severity).toBe("critical");
      expect(result.evidence).not.toContain(material(1, 32));
      expect(result.evidence).not.toContain(material(1, 31));
    }
  });

  test("the readiness checks are registered before the ones that must stay last", () => {
    const body = readinessSource.slice(
      readinessSource.indexOf("async function runChecks(")
    );

    for (const call of [
      "checkPayoutAccountRingsConfigured()",
      'checkPayoutAccountKeyIds("ciphertext")',
      'checkPayoutAccountKeyIds("hash")'
    ]) {
      expect(body.indexOf(call)).toBeGreaterThan(-1);
      expect(body.indexOf(call)).toBeLessThan(
        body.indexOf("checkBehaviouralProbesRan()")
      );
    }
  });

  test("the reveal limit is what the documents say", () => {
    expect([PAYOUT_REVEAL_LIMIT, PAYOUT_REVEAL_WINDOW_SECONDS]).toEqual([
      10, 3600
    ]);

    for (const file of [
      "docs/awcms/hr-payroll.md",
      "docs/awcms/hr-payroll.id.md"
    ]) {
      expect(readFileSync(`${REPO_ROOT}/${file}`, "utf8")).toContain(
        `PAYOUT_REVEAL_LIMIT = ${PAYOUT_REVEAL_LIMIT}`
      );
    }
  });

  test("no audit attribute of the payout store is redacted by accident", () => {
    const attributes = {
      employmentId: EMPLOYMENT,
      alreadyOnEmployment: false,
      onAnotherEmployment: true,
      replacedAccountId: ROW,
      reasonCode: "replaced",
      wasInForce: true,
      stepUp: "verified",
      failure: "HASH_MISMATCH",
      rekeyed: 1,
      unreadable: 0,
      duplicate: 0,
      remaining: 0,
      limit: 10,
      windowSeconds: 3600
    };

    expect(redactSensitiveAttributes(attributes)).toEqual(attributes);
  });
});
