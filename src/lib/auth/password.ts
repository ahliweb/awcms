import { withPasswordHashSlot } from "./password-hash-gate";
import { checkPasswordBounds, MAX_PASSWORD_LENGTH } from "./password-policy";

/**
 * The argon2id cost parameters, written out instead of inherited from Bun's
 * defaults so a Bun upgrade can never change what a new credential costs.
 * They equal the defaults of the pinned Bun (`m=65536,t=2,p=1`: 64 MiB, two
 * passes, one lane), so no stored hash changes meaning. `verify` reads the
 * parameters from each stored hash, so hashes written under other parameters
 * keep verifying.
 *
 * `DUMMY_PASSWORD_HASH` in `identity-access/application/login-policy.ts` is
 * encoded with these same parameters (that is what keeps a miss and a hit
 * costing the same); `tests/password-hash-parameters.test.ts` fails when the
 * two drift apart. If these values change, regenerate that hash.
 */
export const PASSWORD_HASH_OPTIONS = {
  algorithm: "argon2id",
  memoryCost: 65_536,
  timeCost: 2
} as const;

/**
 * Options every hash and verify accepts. `signal` lets a request-path caller
 * leave the `auth_hash` queue when its client disconnects (see
 * `password-hash-gate.ts`); a hash that has started always finishes.
 */
export type PasswordHashCallOptions = { signal?: AbortSignal };

/**
 * `hashPassword` and `verifyPassword` run under the `auth_hash` gate (Issue
 * #1962). A refusal throws `PasswordHashBusyError` before any work is done, and
 * a caller answers it with `error.response` (`503 AUTH_BUSY`).
 *
 * They must NOT be called while a database transaction is open: a caller that
 * waits in the gate queue inside a transaction holds a pool connection and a
 * work-class slot for up to the queue timeout and then fails, which is worse
 * than not gating at all. Login and password reset are the callers, and they
 * hash between two transactions. The few sites that still hash inside one use
 * the `...InTransactionUngated` entry points below, which never queue.
 */
export function hashPassword(
  password: string,
  options?: PasswordHashCallOptions
): Promise<string> {
  // Backstop for the policy in `password-policy.ts`, which refuses an oversized
  // password at the edge: a path that forgot to call it must still not hand
  // argon2id an unbounded input.
  if (checkPasswordBounds(password) === "too_long") {
    throw new RangeError(
      `A password longer than ${MAX_PASSWORD_LENGTH} characters is never hashed.`
    );
  }

  return withPasswordHashSlot(
    () => Bun.password.hash(password, PASSWORD_HASH_OPTIONS),
    options
  );
}

/**
 * A new password hashed AHEAD of the transaction that stores it (Issue #1962),
 * kept together with the plaintext it was made from so the writer can
 * re-validate the policy on exactly the password whose hash it writes. Never
 * logged, returned or persisted as a whole: only `hash` reaches the database.
 */
export type HashedPassword = {
  readonly plaintext: string;
  readonly hash: string;
};

export async function hashNewPassword(
  plaintext: string,
  options?: PasswordHashCallOptions
): Promise<HashedPassword> {
  return { plaintext, hash: await hashPassword(plaintext, options) };
}

export function verifyPassword(
  password: string,
  hash: string,
  options?: PasswordHashCallOptions
): Promise<boolean> {
  return withPasswordHashSlot(
    () => Bun.password.verify(password, hash),
    options
  );
}

/**
 * The ungated entry points (Issue #1962) for the call sites that still run
 * argon2id INSIDE a database transaction and are not part of this issue's
 * login/reset scope: own-password change, current-password re-authentication,
 * registration approval, membership materialization, SSO just-in-time
 * provisioning and bootstrap.
 *
 * They behave exactly as `hashPassword`/`verifyPassword` did before the gate
 * existed: they never queue and never throw `PasswordHashBusyError`. Putting
 * them behind the gate would make each of those paths wait up to the queue
 * timeout while holding a transaction, a pool connection and an `interactive`
 * slot, and then fail with a 500, so a login flood could starve them. They are
 * temporary: the follow-up that moves those sites out of their transactions
 * deletes these two functions.
 *
 * `tests/password-hash-outside-transaction.test.ts` pins that ONLY the listed
 * files call them. Do not add a caller; hash outside the transaction instead.
 */
export function hashPasswordInTransactionUngated(
  password: string
): Promise<string> {
  if (checkPasswordBounds(password) === "too_long") {
    throw new RangeError(
      `A password longer than ${MAX_PASSWORD_LENGTH} characters is never hashed.`
    );
  }

  return Bun.password.hash(password, PASSWORD_HASH_OPTIONS);
}

export function verifyPasswordInTransactionUngated(
  password: string,
  hash: string
): Promise<boolean> {
  return Bun.password.verify(password, hash);
}
