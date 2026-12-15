/**
 * The argon2id parameters are explicit, equal Bun's measured defaults, and the
 * login anti-enumeration dummy hash is encoded with the same ones.
 */
import { describe, expect, test } from "bun:test";

import {
  hashPassword,
  PASSWORD_HASH_OPTIONS,
  verifyPassword
} from "../src/lib/auth/password";

const EXPECTED_PREFIX = "$argon2id$v=19$m=65536,t=2,p=1$";

describe("password hash parameters", () => {
  test("hashPassword writes m=65536,t=2,p=1 argon2id", async () => {
    const hash = await hashPassword("parameters-check");

    expect(hash.startsWith(EXPECTED_PREFIX)).toBe(true);
    expect(await verifyPassword("parameters-check", hash)).toBe(true);
    expect(await verifyPassword("other", hash)).toBe(false);
  });

  test("tripwire: the explicit options equal what this Bun produces by default", async () => {
    const byDefault = await Bun.password.hash("tripwire");
    const explicit = await Bun.password.hash("tripwire", PASSWORD_HASH_OPTIONS);

    expect(byDefault.split("$").slice(0, 4)).toEqual(
      explicit.split("$").slice(0, 4)
    );
  });

  test("a hash written under other parameters still verifies", async () => {
    const older = await Bun.password.hash("older", {
      algorithm: "argon2id",
      memoryCost: 19_456,
      timeCost: 2
    });

    expect(older.startsWith(EXPECTED_PREFIX)).toBe(false);
    expect(await verifyPassword("older", older)).toBe(true);
  });

  test("DUMMY_PASSWORD_HASH carries the same parameters as a real credential", async () => {
    const source = await Bun.file(
      "src/modules/identity-access/application/login-policy.ts"
    ).text();
    const dummy = /const DUMMY_PASSWORD_HASH =\s*"([^"]+)"/.exec(source)?.[1];

    expect(dummy).toBeDefined();
    expect(dummy!.startsWith(EXPECTED_PREFIX)).toBe(true);
    expect(await verifyPassword("anything", dummy!)).toBe(false);
  });
});
