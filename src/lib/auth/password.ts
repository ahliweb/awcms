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

export function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, PASSWORD_HASH_OPTIONS);
}

export function verifyPassword(
  password: string,
  hash: string
): Promise<boolean> {
  return Bun.password.verify(password, hash);
}
