/**
 * Issue #1962 (second slice): the two-pass shape every argon2id site uses.
 *
 * - `runWithOutsideWork` runs the transaction, runs the requested work with no
 *   transaction open, and runs the transaction again with the proof;
 * - `verifyCurrentPassword` writes nothing and takes no row lock in pass 1,
 *   takes the principal lock BEFORE it re-reads the identity in pass 2, counts a
 *   proof only against the credential that is still current, and charges a stale
 *   one like a wrong password.
 *
 * Pure: no database. The SQL is staged by pattern, and the statements are
 * recorded in order so the lock order is observable.
 */
import { randomBytes } from "node:crypto";
import { describe, expect, test } from "bun:test";

import {
  OutsideTransactionWork,
  runWithOutsideWork
} from "../src/lib/auth/outside-transaction-work";
import { PasswordHashBusyError } from "../src/lib/auth/password-hash-gate";
import {
  currentPasswordWork,
  verifyCurrentPassword
} from "../src/modules/identity-access/application/current-password";

describe("runWithOutsideWork", () => {
  test("a handler that asks for no work runs once", async () => {
    let runs = 0;
    const response = await runWithOutsideWork<string>(async () => {
      runs += 1;
      return new Response("done");
    }, undefined);

    expect(await response.text()).toBe("done");
    expect(runs).toBe(1);
  });

  test("the work runs between the two passes and its result is the second pass's proof", async () => {
    const events: string[] = [];
    const response = await runWithOutsideWork<string>(async (proof) => {
      events.push(proof === undefined ? "pass 1" : `pass 2 with ${proof}`);

      return proof === undefined
        ? new OutsideTransactionWork<string>(async () => {
            events.push("work");
            return "proof";
          })
        : new Response("ok");
    }, undefined);

    expect(response.status).toBe(200);
    expect(events).toEqual(["pass 1", "work", "pass 2 with proof"]);
  });

  test("a saturated gate answers 503 AUTH_BUSY before the second pass", async () => {
    let passes = 0;
    const response = await runWithOutsideWork<string>(async () => {
      passes += 1;

      return new OutsideTransactionWork<string>(async () => {
        throw new PasswordHashBusyError("queue_full");
      });
    }, undefined);

    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("2");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(passes).toBe(1);
  });

  test("a second pass that asks for work again is a programming error, not a loop", async () => {
    await expect(
      runWithOutsideWork<string>(
        async () => new OutsideTransactionWork<string>(async () => "proof"),
        undefined
      )
    ).rejects.toThrow("second pass");
  });

  test("an error other than a busy gate is not swallowed", async () => {
    await expect(
      runWithOutsideWork<string>(
        async () =>
          new OutsideTransactionWork<string>(async () => {
            throw new Error("boom");
          }),
        undefined
      )
    ).rejects.toThrow("boom");
  });
});

describe("verifyCurrentPassword in two passes", () => {
  const NOW = new Date("2026-12-16T00:00:00.000Z");
  const INPUT = {
    tenantId: "tenant-1",
    identityId: "identity-1",
    now: NOW,
    budget: { tokenHash: "token-hash" }
  };
  // These are placeholders shaped like argon2id hashes, compared as strings only.
  // Built at runtime: the secret scanners read every committed literal.
  const ARGON2_PREFIX = ["", "argon2id", "v=19", "m=65536,t=2,p=1"].join("$");
  const HASH = [ARGON2_PREFIX, "placeholder", "current"].join("$");
  const OTHER_HASH = [ARGON2_PREFIX, "placeholder", "replaced"].join("$");

  function stage(identityHash: () => string) {
    const calls: string[] = [];
    const tx = ((strings: TemplateStringsArray) => {
      const sql = strings.join(" ? ").replace(/\s+/g, " ").trim();

      calls.push(sql);

      if (/FROM awcms_identities/.test(sql)) {
        return Promise.resolve([
          {
            password_hash: identityHash(),
            principal_id: "principal-1",
            login_identifier: "alice@example.com"
          }
        ]);
      }

      if (/FROM awcms_principals/.test(sql)) {
        return Promise.resolve([
          {
            id: "principal-1",
            email_normalized: "alice@example.com",
            // Not promoted: the identity's own hash is the credential.
            password_hash: null,
            failed_login_count: 0,
            locked_until: null
          }
        ]);
      }

      if (/RETURNING id, reauth_failed_count/.test(sql)) {
        return Promise.resolve([{ id: "session-1", reauth_failed_count: 1 }]);
      }

      return Promise.resolve([]);
    }) as unknown as Bun.SQL;

    return { tx, calls };
  }

  test("pass 1 answers verify_required, writes nothing and takes no row lock", async () => {
    const { tx, calls } = stage(() => HASH);
    const result = await verifyCurrentPassword(tx, INPUT);

    expect(result).toEqual({
      outcome: "verify_required",
      credentialHash: HASH,
      loginIdentifier: "alice@example.com"
    });
    expect(calls.some((sql) => /^(UPDATE|INSERT|DELETE)\b/.test(sql))).toBe(
      false
    );
    expect(calls.some((sql) => /FOR (NO KEY )?UPDATE/.test(sql))).toBe(false);
  });

  test("pass 2 locks the principal BEFORE it re-reads the identity", async () => {
    const { tx, calls } = stage(() => HASH);

    await verifyCurrentPassword(tx, INPUT, {
      credentialHash: HASH,
      matched: true
    });

    const principalLock = calls.findIndex(
      (sql) =>
        /FROM awcms_principals/.test(sql) && /FOR NO KEY UPDATE/.test(sql)
    );
    const identityReads = calls
      .map((sql, index) => ({ sql, index }))
      .filter(({ sql }) => /FROM awcms_identities/.test(sql));

    expect(principalLock).toBeGreaterThan(-1);
    // The unlocked read that finds the person comes first; the read whose hash
    // is compared comes after the lock.
    expect(identityReads).toHaveLength(2);
    expect(identityReads[0]!.index).toBeLessThan(principalLock);
    expect(identityReads[1]!.index).toBeGreaterThan(principalLock);
  });

  test("a proof for the credential that is still current is accepted and resets the budget", async () => {
    const { tx, calls } = stage(() => HASH);
    const result = await verifyCurrentPassword(tx, INPUT, {
      credentialHash: HASH,
      matched: true
    });

    expect(result).toEqual({
      outcome: "ok",
      principalId: "principal-1",
      loginIdentifier: "alice@example.com"
    });
    expect(calls.some((sql) => /reauth_failed_count = 0/.test(sql))).toBe(true);
    expect(calls.some((sql) => /reauth_failed_count \+ 1/.test(sql))).toBe(
      false
    );
  });

  test("a matched proof for a credential that was replaced meanwhile is refused and charged", async () => {
    // The identity now holds OTHER_HASH; the password was verified against HASH.
    const { tx, calls } = stage(() => OTHER_HASH);
    const result = await verifyCurrentPassword(tx, INPUT, {
      credentialHash: HASH,
      matched: true
    });

    expect(result).toEqual({ outcome: "invalid", principalId: "principal-1" });
    expect(calls.some((sql) => /reauth_failed_count \+ 1/.test(sql))).toBe(
      true
    );
    expect(calls.some((sql) => /reauth_failed_count = 0/.test(sql))).toBe(
      false
    );
  });

  test("a proof that did not match is charged, and so is a missing one", async () => {
    for (const proof of [
      { credentialHash: HASH, matched: false },
      null
    ] as const) {
      const { tx, calls } = stage(() => HASH);
      const result = await verifyCurrentPassword(tx, INPUT, proof);

      expect(result.outcome).toBe("invalid");
      expect(calls.some((sql) => /reauth_failed_count \+ 1/.test(sql))).toBe(
        true
      );
    }
  });

  test("the work verifies against the hash it was given, gated, and reports it back", async () => {
    // Built at runtime: GitGuardian scans every committed literal.
    const right = `${randomBytes(9).toString("hex")}-right`;
    const wrong = `${randomBytes(9).toString("hex")}-wrong`;
    const stored = await Bun.password.hash(right, {
      algorithm: "argon2id",
      memoryCost: 65_536,
      timeCost: 2
    });

    expect(await currentPasswordWork(right, stored).run(undefined)).toEqual({
      credentialHash: stored,
      matched: true
    });
    expect(await currentPasswordWork(wrong, stored).run(undefined)).toEqual({
      credentialHash: stored,
      matched: false
    });
  });
});
