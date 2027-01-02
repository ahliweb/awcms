/**
 * How a payout account is protected, checked and answered, without a database
 * (Issue #959, ADR-0137). Every key and every account number is built at run time;
 * none is real.
 */
import { purgeRetiredPayoutAccounts } from "../scripts/hr-payroll-payout-accounts-purge";
import {
  PAYROLL_ALLOWED_GRANTEES,
  PAYROLL_DEFINER_OWNER_GRANTS
} from "../src/modules/_shared/payroll-data-boundary";
import {
  PAYROLL_RETENTION_GRANTS,
  PAYROLL_RETENTION_ROLE
} from "../scripts/lib/payroll-retention-role-guards";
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
import {
  payoutAccountRefusal,
  requirePayoutRings
} from "../src/modules/hr-payroll/application/hr-payroll-payout-route-support";
import {
  PAYOUT_APPROVAL_MISMATCH_LIMIT,
  PAYOUT_APPROVAL_MISMATCH_WINDOW_SECONDS,
  PAYOUT_REVEAL_LIMIT,
  PAYOUT_REVEAL_WINDOW_SECONDS,
  refuseApprovalOverLimit
} from "../src/modules/hr-payroll/application/hr-payroll-payout-reveal-limit";
import {
  addPayoutAccount,
  approvePayoutAccount
} from "../src/modules/hr-payroll/application/hr-payroll-payout-store";
import { PAYROLL_DPIA_VERSION } from "../src/modules/_shared/payroll-dpia-addendum-gate";
import { redactSensitiveAttributes } from "../src/modules/_shared/redaction";
import {
  accountHashCandidates,
  maskAccountNumber,
  matchesStoredAccount,
  payoutApprovalFingerprint,
  payoutAccountFingerprint,
  planAccountRekey,
  protectAccountNumber,
  readAccountNumber
} from "../src/modules/hr-payroll/domain/hr-payroll-payout-account";
import {
  validatePayoutAccount,
  validatePayoutApproval,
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
const WRONG_TAIL = `${NUMBER.slice(0, -1)}${(Number(NUMBER.at(-1)) + 1) % 10}`;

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
    const swapped = row.account_ciphertext.at(-2) === "A" ? "B" : "A";
    const altered = `${row.account_ciphertext.slice(0, -2)}${swapped}${row.account_ciphertext.at(-1)}`;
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

describe("the bank code", () => {
  const read = readFileSync(
    `${REPO_ROOT}/sql/1391_awcms_hr_payout_accounts_schema.sql`,
    "utf8"
  );
  const [shape, manyDigits, bic] = [
    ...read
      .slice(read.indexOf("awcms_hr_payout_accounts_bank_code_check"))
      .matchAll(/bank_code !?~ '([^']+)'/g)
  ].map((match) => new RegExp(match[1]!));
  /** The CHECK of the migration, read as PostgreSQL would. */
  const inDatabase = (code: string) =>
    shape!.test(code) && (!manyDigits!.test(code) || bic!.test(code));

  test.each([
    // Numeric bank codes, names, wallets.
    ["014", true],
    ["0014", true],
    ["BCA", true],
    ["BANKNAGARI", true],
    ["SHOPEEPAY", true],
    ["BPR1234", true],
    // A BIC has eight or eleven characters and up to five digits.
    ["CENAIDJA", true],
    ["BOFAUS3N", true],
    ["DEUTDEFF500", true],
    ["CHASUS33500", true],
    ["NO9386011117947", false],
    ["DE89370400", false],
    ["AB1234567890", false],
    ["A12345", false],
    ["BPR12345", false],
    // Five digits, and nine characters: no BIC.
    ["CHASUS335001", false],
    ["CHASU33500", false]
  ])("%s: %p, in the application and in the CHECK", (bankCode, accepted) => {
    const result = validatePayoutAccount({
      employmentId: EMPLOYMENT,
      payoutScheme: "bank",
      bankCode,
      holderName: "Siti",
      accountNumber: NUMBER
    });

    expect([result.valid, inDatabase(bankCode)]).toEqual([accepted, accepted]);
  });
});

describe("what an Idempotency-Key is compared with", () => {
  const input = {
    employmentId: EMPLOYMENT,
    payoutScheme: "bank" as const,
    bankCode: "014",
    holderName: "Siti",
    accountNumber: NUMBER
  };

  test("the number goes in as its keyed hash, so another number is another request", () => {
    const fingerprint = payoutAccountFingerprint(input, TENANT, OLD);

    expect(fingerprint).toEqual({
      employmentId: EMPLOYMENT,
      payoutScheme: "bank",
      bankCode: "014",
      holderName: "Siti",
      account: stored().account_hash
    });
    expect(JSON.stringify(fingerprint)).not.toContain(NUMBER);
    expect(
      payoutAccountFingerprint(
        { ...input, accountNumber: `${NUMBER}1` },
        TENANT,
        OLD
      ).account
    ).not.toBe(fingerprint.account);
  });

  // The handler needs a database, so what it hands over is read from its source.
  test("the add route hands over the fingerprint and never names the number", () => {
    const route = readFileSync(
      `${REPO_ROOT}/src/pages/api/v1/hr-payroll/payout-accounts/index.ts`,
      "utf8"
    );
    const call = route.slice(
      route.indexOf("runIdempotent(\n"),
      route.indexOf("async () => {")
    );

    expect(call).toContain(
      "payoutAccountFingerprint(prepared.input, tenantId, rings)"
    );
    expect(call.match(/prepared\.input/g)).toHaveLength(1);
    expect(route).not.toContain("accountNumber");
  });
});

/**
 * The store without a database: it answers each statement by what it reads, and
 * keeps what was retired, inserted and audited.
 */
describe("the store decides before the trigger does", () => {
  const ACTOR = { actorTenantUserId: "a9590000-0000-4000-8000-0000000000a1" };
  const IN_FORCE = "a9590000-0000-4000-8000-0000000000f1";
  const PROPOSAL = "a9590000-0000-4000-8000-0000000000f2";

  function fakeTx(answers: {
    same?: object[];
    openProposal?: string;
    account?: object;
    shared?: boolean;
    warned?: boolean;
    revealedRow?: boolean;
    revealedNumber?: boolean;
    deciders?: { proposer?: boolean; approver?: boolean };
  }) {
    const seen = {
      retired: [] as unknown[],
      inserted: 0,
      approved: 0,
      statements: [] as string[],
      revealHashes: [] as string[],
      audits: [] as {
        action: string;
        resource_id: string;
        attributes: object;
      }[]
    };
    const tx = async (parts: TemplateStringsArray, ...values: unknown[]) => {
      const text = parts.join("?").replace(/\s+/g, " ");

      if (text.includes("INSERT INTO awcms_audit_events")) {
        seen.audits.push(...(values[0] as typeof seen.audits));
        return [];
      }
      seen.statements.push(text);
      if (text.includes("AS revealed_this_row")) {
        return [{ revealed_this_row: answers.revealedRow ?? false }];
      }
      if (text.includes("AS revealed_this_number")) {
        seen.revealHashes = values.find(Array.isArray) as string[];
        return [{ revealed_this_number: answers.revealedNumber ?? false }];
      }
      if (text.includes("AS proposer_has_it")) {
        return [
          {
            proposer_has_it: answers.deciders?.proposer ?? false,
            approver_has_it: answers.deciders?.approver ?? false
          }
        ];
      }
      if (text.includes("AS warned")) {
        return [{ warned: answers.warned ?? false }];
      }
      if (text.includes("INSERT INTO awcms_hr_payout_accounts")) {
        seen.inserted += 1;
        return [];
      }
      if (text.includes("SET status = 'approved'")) {
        seen.approved += 1;
        return [{ proposed_at: new Date(0) }];
      }
      if (text.includes("SET status = 'retired'")) {
        if (values.at(-1) !== "proposed" || !answers.openProposal) return [];
        seen.retired.push(answers.openProposal);
        return [{ id: answers.openProposal }];
      }
      if (text.includes("AS shared")) {
        return [{ shared: answers.shared ?? false }];
      }
      if (text.includes("FROM awcms_hr_employments")) {
        return [{ deleted: false, own: false }];
      }
      if (text.includes("account_hash = ANY")) return answers.same ?? [];
      if (text.includes("FROM awcms_hr_payout_accounts")) {
        return [{ employment_id: EMPLOYMENT, ...answers.account }];
      }

      return [];
    };

    return {
      seen,
      tx: Object.assign(tx, {
        array: (list: unknown) => list,
        unsafe: (text: string) => text
      }) as unknown as Bun.SQL
    };
  }

  const add = (tx: Bun.SQL) =>
    addPayoutAccount(
      tx,
      TENANT,
      ACTOR,
      {
        employmentId: EMPLOYMENT,
        payoutScheme: "bank",
        bankCode: "014",
        holderName: "Siti",
        accountNumber: NUMBER
      },
      OLD
    );
  const row = (id: string, status: string) => ({
    id,
    employment_id: EMPLOYMENT,
    status,
    settled: true
  });

  test("adding the account in force retires an open proposal for another one", async () => {
    const { tx, seen } = fakeTx({
      same: [row(IN_FORCE, "approved")],
      openProposal: PROPOSAL
    });

    expect(await add(tx)).toEqual({ outcome: "ok" });
    expect(seen.retired).toEqual([PROPOSAL]);
    expect(seen.inserted).toBe(0);
    expect(
      seen.audits.map((entry) => [
        entry.action,
        entry.resource_id,
        entry.attributes
      ])
    ).toEqual([
      [
        "hr_payroll.payout_account.retired",
        PROPOSAL,
        {
          employmentId: EMPLOYMENT,
          reasonCode: "replaced",
          wasInForce: false
        }
      ],
      [
        "hr_payroll.payout_account.added",
        IN_FORCE,
        {
          employmentId: EMPLOYMENT,
          alreadyOnEmployment: true,
          onAnotherEmployment: false
        }
      ]
    ]);
  });

  test("adding the open proposal again leaves it open", async () => {
    const { tx, seen } = fakeTx({
      same: [row(PROPOSAL, "proposed")],
      openProposal: PROPOSAL
    });

    expect(await add(tx)).toEqual({ outcome: "ok" });
    expect([seen.retired, seen.inserted]).toEqual([[], 0]);
  });

  const eligible = () => ({
    ...stored(OLD, PROPOSAL),
    status: "proposed",
    proposed_it: false,
    proposer_is_paid: false,
    proposed_by: OTHER_ROW
  });
  const approve = (tx: Bun.SQL, accountNumber = NUMBER, acknowledge = false) =>
    approvePayoutAccount(
      tx,
      TENANT,
      ACTOR,
      PROPOSAL,
      "verified",
      { accountNumber, acknowledgeSharedAccount: acknowledge },
      OLD
    );
  const WRONG = `${NUMBER.slice(0, -5)}00000`;

  test("a proposal of the person it pays is not approved by anybody", async () => {
    const refused = fakeTx({
      account: { ...eligible(), proposer_is_paid: true }
    });
    const allowed = fakeTx({ account: eligible() });

    expect(await approve(refused.tx)).toEqual({ outcome: "own_account" });
    expect([refused.seen.approved, refused.seen.audits]).toEqual([0, []]);
    expect((await approve(allowed.tx)).outcome).toBe("ok");
    expect(allowed.seen.approved).toBe(1);
  });

  test("the number typed again has to be the stored one, and the trail never has it", async () => {
    const wrong = fakeTx({ account: eligible(), shared: true });

    expect(await approve(wrong.tx, WRONG, true)).toEqual({
      outcome: "number_mismatch"
    });
    expect(wrong.seen.approved).toBe(0);
    expect(
      wrong.seen.audits.map((entry) => [
        entry.action,
        entry.resource_id,
        entry.attributes
      ])
    ).toEqual([
      [
        "hr_payroll.payout_account.approve_mismatch",
        PROPOSAL,
        { employmentId: EMPLOYMENT }
      ]
    ]);
    const trail = JSON.stringify(wrong.seen.audits);
    for (const text of [WRONG, NUMBER, NUMBER.slice(-4)]) {
      expect(trail).not.toContain(text);
    }
  });

  test("a number that cannot be compared is refused, not counted as a guess", async () => {
    const gone = fakeTx({
      account: { ...eligible(), hash_key_id: "gone" }
    });

    expect(await approve(gone.tx)).toEqual({ outcome: "unreadable" });
    expect(gone.seen.approved).toBe(0);
    expect(gone.seen.audits.map((entry) => entry.action)).toEqual([
      "hr_payroll.payout_account.approve_failed"
    ]);
  });

  test("an account another employee has needs the approver to say they saw that", async () => {
    const warned = fakeTx({ account: eligible(), shared: true });

    expect(await approve(warned.tx)).toEqual({ outcome: "shared_account" });
    expect(warned.seen.approved).toBe(0);
    expect(
      warned.seen.audits.map((entry) => [
        entry.action,
        entry.resource_id,
        entry.attributes
      ])
    ).toEqual([
      [
        "hr_payroll.payout_account.approve_shared_unconfirmed",
        PROPOSAL,
        { employmentId: EMPLOYMENT }
      ]
    ]);

    const confirmed = fakeTx({ account: eligible(), shared: true });

    expect((await approve(confirmed.tx, NUMBER, true)).outcome).toBe("ok");
    expect(confirmed.seen.audits.at(-1)!.attributes).toMatchObject({
      onAnotherEmployee: true,
      sharedWarningGiven: false
    });
  });

  test("the approved row says whether the approver had been warned", async () => {
    const { tx, seen } = fakeTx({
      account: eligible(),
      shared: true,
      warned: true
    });

    expect((await approve(tx, NUMBER, true)).outcome).toBe("ok");
    expect(seen.audits.at(-1)!.attributes).toMatchObject({
      sharedWarningGiven: true
    });
  });

  test("who revealed this proposal is refused before the number is compared", async () => {
    const { tx, seen } = fakeTx({ account: eligible(), revealedRow: true });

    // A wrong number gets the same answer, so it is not a guess.
    for (const number of [NUMBER, WRONG]) {
      expect(await approve(tx, number, true)).toEqual({
        outcome: "revealed_by_approver"
      });
    }
    expect(seen.approved).toBe(0);
    expect(
      seen.audits.map((entry) => [entry.action, entry.attributes])
    ).toEqual(
      Array.from({ length: 2 }, () => [
        "hr_payroll.payout_account.approve_after_reveal",
        { employmentId: EMPLOYMENT }
      ])
    );
  });

  test("a reveal of the number on another row and a decider paid to it are asked only after the match", async () => {
    for (const [answers, outcome] of [
      [{ revealedNumber: true }, "revealed_by_approver"],
      [{ deciders: { proposer: true } }, "not_independent"],
      [{ deciders: { approver: true } }, "not_independent"]
    ] as const) {
      const wrong = fakeTx({ account: eligible(), ...answers });

      expect(await approve(wrong.tx, WRONG, true)).toEqual({
        outcome: "number_mismatch"
      });
      expect(wrong.seen.statements.join(" ")).not.toContain(
        "account_hash = ANY"
      );

      const right = fakeTx({ account: eligible(), shared: true, ...answers });

      // The acknowledgement of a shared account does not lift it.
      expect(await approve(right.tx, NUMBER, true)).toEqual({ outcome });
      expect(right.seen.approved).toBe(0);
      expect(right.seen.audits).toHaveLength(1);
      const trail = JSON.stringify(right.seen.audits);
      for (const text of [NUMBER, NUMBER.slice(-4)]) {
        expect(trail).not.toContain(text);
      }
    }
  });

  test("the refusal for a decider paid to the account records which, and answers neither", async () => {
    const { tx, seen } = fakeTx({
      account: eligible(),
      deciders: { proposer: true }
    });

    expect(await approve(tx)).toEqual({ outcome: "not_independent" });
    expect(seen.audits[0]).toMatchObject({
      action: "hr_payroll.payout_account.approve_not_independent",
      attributes: {
        employmentId: EMPLOYMENT,
        proposerHasIt: true,
        approverHasIt: false
      }
    });

    const answer = payoutAccountRefusal({ outcome: "not_independent" });

    expect(answer.status).toBe(403);
    expect((await answer.json()).error.code).toBe(
      "PAYOUT_ACCOUNT_NOT_INDEPENDENT"
    );
  });

  test("accounts once in force count, and a reveal counts for either scheme", async () => {
    const { tx, seen } = fakeTx({ account: eligible() });

    expect((await approve(tx)).outcome).toBe("ok");

    for (const marker of ["AS proposer_has_it", "AS shared"]) {
      expect(seen.statements.find((text) => text.includes(marker))).toContain(
        "(a.status <> 'retired' OR a.approved_at IS NOT NULL)"
      );
    }
    for (const scheme of ["bank", "wallet"] as const) {
      expect(seen.revealHashes).toContain(
        accountHashCandidates(NUMBER, { tenantId: TENANT, scheme }, OLD)[0]!
      );
    }
  });

  test("an approval locks out reveals before it reads anything", async () => {
    const { tx, seen } = fakeTx({ account: eligible() });

    await approve(tx);

    const lock = seen.statements.findIndex((text) =>
      text.includes("pg_advisory_xact_lock(")
    );
    const read = seen.statements.findIndex((text) => text.includes("FROM "));

    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(read);

    const reveal = readFileSync(
      `${REPO_ROOT}/src/pages/api/v1/hr-payroll/payout-accounts/[id]/reveal.ts`,
      "utf8"
    );

    expect(reveal.indexOf("await lockRevealAgainstApprovals(")).toBeGreaterThan(
      -1
    );
    expect(reveal.indexOf("await lockRevealAgainstApprovals(")).toBeLessThan(
      reveal.indexOf("await getSealedPayoutAccount(")
    );
  });
});

describe("guessing the number at the approval", () => {
  test("the stored hash is compared under the key it was made with", () => {
    const row = stored();

    expect(matchesStoredAccount(row, NUMBER, TENANT, NEW)).toBe(true);
    expect(matchesStoredAccount(row, `${NUMBER}1`, TENANT, NEW)).toBe(false);
    expect(matchesStoredAccount(row, NUMBER, OTHER_TENANT, NEW)).toBe(false);
    expect(
      matchesStoredAccount({ ...row, hash_key_id: "gone" }, NUMBER, TENANT, NEW)
    ).toBeNull();
  });

  test("the limit counts wrong numbers only and audits the first refusal", async () => {
    expect([
      PAYOUT_APPROVAL_MISMATCH_LIMIT,
      PAYOUT_APPROVAL_MISMATCH_WINDOW_SECONDS
    ]).toEqual([5, 3600]);

    const run = async (used: number, refused: number) => {
      const audits: { action: string }[] = [];
      const statements: unknown[][] = [];
      const tx = (async (parts: TemplateStringsArray, ...values: unknown[]) => {
        const text = parts.join("?");

        if (text.includes("INSERT INTO awcms_audit_events")) {
          audits.push(...(values[0] as typeof audits));
          return [];
        }
        statements.push(values);
        return text.includes("count(*)")
          ? [{ used, refused, retry_after: 1200 }]
          : [];
      }) as unknown as Bun.SQL;

      return {
        retryAfter: await refuseApprovalOverLimit(tx, TENANT, {
          actorTenantUserId: ROW
        }),
        audits: audits.map((entry) => entry.action),
        counted: JSON.stringify(statements.at(-1))
      };
    };

    expect((await run(4, 0)).retryAfter).toBeNull();
    const first = await run(5, 0);
    expect([first.retryAfter, first.audits]).toEqual([
      1200,
      ["hr_payroll.payout_account.approve_refused"]
    ]);
    expect((await run(9, 1)).audits).toEqual([]);
    expect(first.counted).toContain("approve_mismatch");
    expect(first.counted).not.toContain("payout_account.approved");
  });

  test("the approve route limits guesses and never hands the replay check a number", () => {
    const route = readFileSync(
      `${REPO_ROOT}/src/pages/api/v1/hr-payroll/payout-accounts/[id]/approve.ts`,
      "utf8"
    );

    for (const call of [
      "requirePayoutRings()",
      "refuseApprovalOverLimit(",
      "payoutApprovalFingerprint(",
      'rateLimit: { class: "sensitive_write" }'
    ]) {
      expect(route).toContain(call);
    }
    const fingerprint = payoutApprovalFingerprint(NUMBER, TENANT, OLD);

    expect(fingerprint).not.toContain(NUMBER);
    expect(fingerprint).not.toBe(
      payoutApprovalFingerprint(WRONG_TAIL, TENANT, OLD)
    );
  });

  test("the body of an approval is the number and the acknowledgement, nothing else", () => {
    const grouped = `${NUMBER.slice(0, 4)} ${NUMBER.slice(4, 8)}-${NUMBER.slice(8)}`;

    expect(validatePayoutApproval({ accountNumber: grouped })).toEqual({
      valid: true,
      value: { accountNumber: NUMBER, acknowledgeSharedAccount: false }
    });
    expect(
      validatePayoutApproval({
        accountNumber: NUMBER,
        acknowledgeSharedAccount: true
      }).valid
    ).toBe(true);

    for (const bad of [
      null,
      {},
      { accountNumber: Number(NUMBER) },
      { accountNumber: "123" },
      { accountNumber: NUMBER, acknowledgeSharedAccount: "yes" },
      { accountNumber: NUMBER, status: "approved" }
    ]) {
      const result = validatePayoutApproval(bad);

      expect(result.valid).toBe(false);
      expect(JSON.stringify(result)).not.toContain(NUMBER);
    }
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
        // An IBAN of fifteen characters, one cut short, and account numbers that
        // start with letters.
        "NO9386011117947",
        "DE89370400",
        "AB1234567890",
        "A12345",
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
      const text = readFileSync(`${REPO_ROOT}/${file}`, "utf8");

      expect(text).toContain(`PAYOUT_REVEAL_LIMIT = ${PAYOUT_REVEAL_LIMIT}`);
      expect(text).toContain(
        `PAYOUT_APPROVAL_MISMATCH_LIMIT = ${PAYOUT_APPROVAL_MISMATCH_LIMIT}`
      );
    }
  });

  test("no audit attribute of the payout store is redacted by accident", () => {
    const attributes = {
      employmentId: EMPLOYMENT,
      alreadyOnEmployment: false,
      onAnotherEmployment: true,
      onAnotherEmployee: true,
      sharedWarningGiven: true,
      proposerHasIt: true,
      approverHasIt: true,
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

describe("the owner of the retired-account purge (ADR-0175)", () => {
  test("the boundary list and the readiness pin name the same payroll privileges", () => {
    expect(PAYROLL_DEFINER_OWNER_GRANTS.map((entry) => entry.role)).toEqual([
      PAYROLL_RETENTION_ROLE
    ]);

    const listed = Object.entries(
      PAYROLL_DEFINER_OWNER_GRANTS[0]!.relations
    ).flatMap(([relation, grant]) => [
      ...grant.table.map((privilege) => `${relation}:${privilege}`),
      ...grant.columns.map((column) => `${relation}.${column}:SELECT`)
    ]);

    expect(listed.sort()).toEqual(
      PAYROLL_RETENTION_GRANTS.filter((grant) =>
        /^public\.awcms_hr_(payout|payroll)/.test(grant)
      )
    );
  });

  test("the role is not a general payroll grantee", () => {
    expect(PAYROLL_ALLOWED_GRANTEES).toEqual(["awcms_app"]);
  });
});

describe("the purge job while payroll is switched off", () => {
  /** A database client that records and refuses every use. */
  function untouchable() {
    const uses: string[] = [];
    const refuse = (use: string): never => {
      uses.push(use);
      throw new Error(`database used: ${use}`);
    };
    const sql = new Proxy(function () {}, {
      apply: () => refuse("query"),
      get: (_target, property) => refuse(String(property))
    }) as unknown as Bun.SQL;

    return { sql, uses };
  }

  const ctx = {
    runId: "test",
    correlationId: "test",
    dryRun: false,
    signal: new AbortController().signal
  };

  test("reports the run as skipped and calls the database not once", async () => {
    const { sql, uses } = untouchable();
    const result = await purgeRetiredPayoutAccounts(
      sql,
      ctx,
      {} as NodeJS.ProcessEnv
    );

    expect(result.itemCounts).toMatchObject({ skipped: 1, accounts: 0 });
    expect(result.detail).toStartWith("SKIPPED: payroll is switched off");
    expect(uses).toEqual([]);
  });

  test("the same call with an addendum on record does reach the database", async () => {
    const { sql, uses } = untouchable();

    await purgeRetiredPayoutAccounts(sql, ctx, {
      HR_PAYROLL_DPIA_ADDENDUM_REF: "acme-prod-2026",
      HR_PAYROLL_DPIA_ADDENDUM_APPROVED_ON: "2026-12-01",
      HR_PAYROLL_DPIA_ADDENDUM_SHA256: "a".repeat(64),
      HR_PAYROLL_DPIA_ADOPTED_VERSION: PAYROLL_DPIA_VERSION
    } as unknown as NodeJS.ProcessEnv).catch(() => {});

    expect(uses.length).toBeGreaterThan(0);
  });
});
