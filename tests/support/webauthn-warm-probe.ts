/**
 * Subprocess for `tests/webauthn-s3-prerequisites.test.ts` (#1608, item 1).
 *
 * Runs in a FRESH process so the algorithm probe of `webauthn-cose.ts` has not
 * been memoised by an earlier test, then counts how many key pairs the runtime
 * generates (a) while warming and (b) during the first real verification. The
 * fixtures are built BEFORE the spy is installed, and the verifier is imported
 * AFTER it, so only the code under test is counted.
 *
 * argv[2] = "warm" runs `warmPasskeyCapabilities` first; "cold" does not.
 * Prints one JSON line: { warmed: string|null, duringWarm, duringVerify, ok }.
 */
import { spyOn } from "bun:test";
import * as nodeCrypto from "node:crypto";
import {
  cbor,
  DEFAULT_CHALLENGE,
  makeAssertion,
  ORIGIN,
  RP_ID,
  sha256,
  testKey,
  USER_HANDLE
} from "./webauthn-authenticator";

const mode = process.argv[2] === "warm" ? "warm" : "cold";
const key = testKey(-7);
const { response } = makeAssertion({ alg: -7, authData: { signCount: 1 } });

const spy = spyOn(nodeCrypto, "generateKeyPairSync");
const { warmPasskeyCapabilities } =
  await import("../../src/modules/identity-access/application/passkey-warmup");
const { verifyAssertion } =
  await import("../../src/modules/identity-access/domain/webauthn-verifier");

const warmed =
  mode === "warm"
    ? (warmPasskeyCapabilities({ AUTH_PASSKEY_ENABLED: "true" }) ?? null)
    : null;
const duringWarm = spy.mock.calls.length;

const result = verifyAssertion(
  response,
  {
    challengeDigest: sha256(DEFAULT_CHALLENGE),
    origins: [ORIGIN],
    allowCredentialIds: [sha256("cred:-7")],
    userHandle: USER_HANDLE
  },
  {
    credentialId: sha256("cred:-7"),
    publicKeyCose: cbor(key.cose),
    alg: -7,
    signCount: 0,
    backupEligible: false,
    rpId: RP_ID
  }
);

console.log(
  JSON.stringify({
    warmed: warmed === null ? null : [...warmed].join(","),
    duringWarm,
    duringVerify: spy.mock.calls.length - duringWarm,
    ok: result.ok
  })
);
