/**
 * How one account number is stored and read back (Issue #959, ADR-0137). Pure: no
 * database and no environment. No function here logs, returns in an error or keeps
 * the number.
 */
import {
  decryptFieldToString,
  encryptField,
  envelopeKeyId,
  FieldEncryptionError,
  hashesEqual,
  keyedHash,
  keyedHashCandidates,
  keyedHashPrimary
} from "../../../lib/security/field-encryption";
import type { IdentifierRings } from "../../../lib/security/identifier-protection";
import type { PayoutAccountInput, PayoutScheme } from "./hr-payroll-validation";

/**
 * Bound into the ciphertext and the hash, with the tenant (both) and the row id
 * (ciphertext). The scheme is part of it: bank account 0812 is not wallet 0812.
 */
export function payoutAccountPurpose(scheme: PayoutScheme): string {
  return `hr_payout_account:v1:${scheme}`;
}

/** The last four characters, or none of a number shorter than eight. The stars do not say how long it is. */
export function maskAccountNumber(accountNumber: string): string {
  return accountNumber.length < 8 ? "****" : `****${accountNumber.slice(-4)}`;
}

export type StoredAccount = {
  account_ciphertext: string;
  account_hash: string;
  hash_key_id: string;
};

/** `account_hash` is `keyId:hex`; the key id is a column of its own as well. */
function storedHash(hash: string): Omit<StoredAccount, "account_ciphertext"> {
  return { account_hash: hash, hash_key_id: hash.slice(0, hash.indexOf(":")) };
}

export function protectAccountNumber(
  accountNumber: string,
  place: { tenantId: string; rowId: string; scheme: PayoutScheme },
  rings: IdentifierRings
): StoredAccount & { account_mask: string } {
  const purpose = payoutAccountPurpose(place.scheme);

  return {
    account_ciphertext: encryptField(
      accountNumber,
      { purpose, tenantId: place.tenantId, rowId: place.rowId },
      rings.encryption
    ),
    ...storedHash(
      keyedHashPrimary(
        accountNumber,
        { purpose, tenantId: place.tenantId },
        rings.hash
      )
    ),
    account_mask: maskAccountNumber(accountNumber)
  };
}

/** Every hash a stored row of this account may carry, one per key of the ring. */
export function accountHashCandidates(
  accountNumber: string,
  place: { tenantId: string; scheme: PayoutScheme },
  rings: IdentifierRings
): string[] {
  return keyedHashCandidates(
    accountNumber,
    { purpose: payoutAccountPurpose(place.scheme), tenantId: place.tenantId },
    rings.hash
  );
}

/**
 * Whether the number typed again is the one of the row (Issue #959). Keyed hashes
 * are compared, so the stored number is not decrypted. `null` when the key of the
 * row's hash is not in the ring: that says nothing about the number.
 */
export function matchesStoredAccount(
  row: Pick<StoredAccount, "account_hash" | "hash_key_id"> & {
    payout_scheme: PayoutScheme;
  },
  accountNumber: string,
  tenantId: string,
  rings: IdentifierRings
): boolean | null {
  const key = rings.hash.keys.find((entry) => entry.id === row.hash_key_id);

  if (!key) return null;

  return hashesEqual(
    keyedHash(
      accountNumber,
      { purpose: payoutAccountPurpose(row.payout_scheme), tenantId },
      key
    ),
    row.account_hash
  );
}

/**
 * The number of an approval as an `Idempotency-Key` compares it: under the hash
 * key, and under a purpose of its own, so it matches no stored hash.
 */
export function payoutApprovalFingerprint(
  accountNumber: string,
  tenantId: string,
  rings: IdentifierRings
): string {
  return keyedHashPrimary(
    accountNumber,
    { purpose: "hr_payout_account_approval:v1", tenantId },
    rings.hash
  );
}

/**
 * What a repeated `Idempotency-Key` is compared with. The table keeps a hash of it,
 * and an account number is short enough to guess behind a hash. That hash has a key
 * of its own (ADR-0145), but the key serves every route and may leak alone, so the
 * number goes in as its keyed hash.
 */
export function payoutAccountFingerprint(
  input: PayoutAccountInput,
  tenantId: string,
  rings: IdentifierRings
): Omit<PayoutAccountInput, "accountNumber"> & { account: string } {
  const { accountNumber, ...rest } = input;

  return {
    ...rest,
    account: accountHashCandidates(
      accountNumber,
      { tenantId, scheme: rest.payoutScheme },
      rings
    )[0]!
  };
}

export type AccountReadFailure =
  | FieldEncryptionError["code"]
  /** The hash of the row is under a key that is not in the ring. */
  | "UNKNOWN_HASH_KEY"
  /** The hash of the row is of another number. */
  | "HASH_MISMATCH";

export type AccountRead =
  | { ok: true; accountNumber: string }
  | { ok: false; failure: AccountReadFailure };

type AccountRow = StoredAccount & { id: string; payout_scheme: PayoutScheme };

function openAccount(
  row: AccountRow,
  tenantId: string,
  rings: IdentifierRings
): AccountRead & { hashFailure?: "UNKNOWN_HASH_KEY" | "HASH_MISMATCH" } {
  const purpose = payoutAccountPurpose(row.payout_scheme);
  let accountNumber: string;

  try {
    accountNumber = decryptFieldToString(
      row.account_ciphertext,
      { purpose, tenantId, rowId: row.id },
      rings.encryption
    );
  } catch (error) {
    if (error instanceof FieldEncryptionError) {
      return { ok: false, failure: error.code };
    }

    throw error;
  }

  const key = rings.hash.keys.find((entry) => entry.id === row.hash_key_id);

  if (!key) return { ok: true, accountNumber, hashFailure: "UNKNOWN_HASH_KEY" };

  return hashesEqual(
    keyedHash(accountNumber, { purpose, tenantId }, key),
    row.account_hash
  )
    ? { ok: true, accountNumber }
    : { ok: true, accountNumber, hashFailure: "HASH_MISMATCH" };
}

/**
 * The number of one row. It also has to match the row's hash: a row whose two
 * halves disagree was not written by this application, and is not read.
 */
export function readAccountNumber(
  row: AccountRow,
  tenantId: string,
  rings: IdentifierRings
): AccountRead {
  const opened = openAccount(row, tenantId, rings);

  if (!opened.ok) return opened;

  return opened.hashFailure
    ? { ok: false, failure: opened.hashFailure }
    : { ok: true, accountNumber: opened.accountNumber };
}

export type RekeyPlan =
  | { outcome: "current" }
  | { outcome: "unreadable"; failure: AccountReadFailure }
  | { outcome: "rekey"; stored: StoredAccount };

/**
 * What one row looks like under the first key of both rings. A hash under a key
 * that is gone is computed again: the ciphertext authenticates the number by
 * itself. A hash that is of another number is left alone and counted.
 */
export function planAccountRekey(
  row: AccountRow,
  tenantId: string,
  rings: IdentifierRings
): RekeyPlan {
  const staleCiphertext =
    envelopeKeyId(row.account_ciphertext) !== rings.encryption.keys[0]!.id;
  const staleHash = row.hash_key_id !== rings.hash.keys[0]!.id;

  if (!staleCiphertext && !staleHash) return { outcome: "current" };

  const opened = openAccount(row, tenantId, rings);

  if (!opened.ok) return { outcome: "unreadable", failure: opened.failure };
  if (opened.hashFailure === "HASH_MISMATCH") {
    return { outcome: "unreadable", failure: "HASH_MISMATCH" };
  }

  const fresh = protectAccountNumber(
    opened.accountNumber,
    { tenantId, rowId: row.id, scheme: row.payout_scheme },
    rings
  );

  return {
    outcome: "rekey",
    stored: {
      account_ciphertext: staleCiphertext
        ? fresh.account_ciphertext
        : row.account_ciphertext,
      account_hash: fresh.account_hash,
      hash_key_id: fresh.hash_key_id
    }
  };
}
