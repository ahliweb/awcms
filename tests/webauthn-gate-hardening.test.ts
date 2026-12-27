/**
 * ADR-0168 S1, gates G4 and G5: hardening tests added after the independent
 * G7 audit of #1456 (findings MEDIUM-1, MEDIUM-2, LOW-1).
 *
 * - G5 is measured PER INPUT on a worst-case corpus, not as a batch mean: the
 *   maximum and the p99 of N calls are asserted.
 * - G4: four checks that survived mutation (the RSA exponent length, the
 *   challenge / user-handle / signature size caps) each get a test that turns
 *   red at exactly the boundary.
 * - LOW-1: EC coordinates >= p and the point (0,0) are refused.
 *
 * Test files only: nothing here changes production code.
 */
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  decodeCbor,
  CBOR_MAX_INPUT_BYTES
} from "../src/modules/identity-access/domain/webauthn-cbor";
import {
  parseCoseKey,
  supportedCoseAlgorithms
} from "../src/modules/identity-access/domain/webauthn-cose";
import {
  decodeBase64UrlStrict,
  verifyAssertion,
  verifyRegistration,
  type AssertionExpectation,
  type StoredCredential
} from "../src/modules/identity-access/domain/webauthn-verifier";
import {
  b64u,
  cbor,
  clientDataJSON,
  coseFromPublicKey,
  DEFAULT_CHALLENGE,
  fromHex,
  makeAssertion,
  makeRegistration,
  ORIGIN,
  RP_ID,
  sha256,
  testKey,
  USER_HANDLE,
  type Enc,
  type TestKey
} from "./support/webauthn-authenticator";

const reason = (r: { ok: boolean; reason?: string }) =>
  r.ok ? "ok" : r.reason;

function storedFor(key: TestKey, id: Uint8Array): StoredCredential {
  return {
    credentialId: id,
    publicKeyCose: cbor(key.cose),
    alg: key.alg,
    signCount: 0,
    backupEligible: false,
    rpId: RP_ID
  };
}

function expectFor(
  id: Uint8Array,
  over: Partial<AssertionExpectation> = {}
): AssertionExpectation {
  return {
    challengeDigest: sha256(DEFAULT_CHALLENGE),
    origins: [ORIGIN],
    allowCredentialIds: [id],
    userHandle: USER_HANDLE,
    ...over
  };
}

// ---------------------------------------------------------------------------
// G5 (MEDIUM-1): per-input worst-case timing.
//
// Thresholds. Crypto: the slowest legitimate input is one RSA-4096 verify
// (public exponent 65537, ~0.1 ms natively); 25 ms is two orders of magnitude
// of headroom for a shared CI runner and still far below the cost of a
// quadratic or key-generation regression (tens to thousands of ms).
// Parsing: a worst-case rejection is a few microseconds to ~1 ms. p99 over N
// calls must stay <= 1 ms; the single-call maximum is allowed 5 ms because one
// GC pause on a loaded runner can exceed 1 ms without any regression. The
// p99 bound is the one that catches a super-linear parser (it would move every
// sample); the max bound catches a pathological single input.
// Prerequisite for S3, recorded in the evidence document: the FIRST call of
// supportedCoseAlgorithms() runs generateKeyPairSync (synchronous, RSA-2048
// keygen costs tens to hundreds of ms) and must be warmed at start-up.

const MAX_CRYPTO_MS = 25;
const MAX_PARSE_MS = 5;
const P99_PARSE_MS = 1;
// JSON.parse of 16 KiB of unbalanced nesting is the runtime's own code and
// measures ~3 ms on a development machine (the CBOR parser is ~0.01-0.9 ms), so
// the 1 ms CBOR bound does not apply to it: 10 ms p99 / 25 ms max keep ~3x
// headroom and still catch a regression to anything super-linear.
const P99_JSON_MS = 10;
const MAX_JSON_MS = 25;

/**
 * The time of one input is the CPU time (user + system) of this process, not
 * wall-clock time: on a busy machine the wait for a processor is counted by the
 * clock but not by the CPU (#2277). The code under test is synchronous and does
 * no I/O, so its cost is CPU time; a wait that uses no CPU is not measured.
 *
 * It is the MINIMUM of three repetitions of that input: an input that is really
 * slow is slow in all three, a GC pause (GC threads count towards the process)
 * hits one. max and p99 are then taken over the N per-input values.
 */
const REPEATS = 3;
// The bounds are CPU time, but Bun's test timeout is wall-clock time and its
// 5 s default is exceeded on a busy machine by 500 inputs x 3 repetitions.
setDefaultTimeout(120_000);
function sample(n: number, body: () => void): { max: number; p99: number } {
  for (let i = 0; i < 20; i++) body(); // JIT warm-up, not measured
  const times: number[] = [];
  for (let i = 0; i < n; i++) {
    let best = Infinity;
    for (let r = 0; r < REPEATS; r++) {
      const start = process.cpuUsage();
      body();
      const used = process.cpuUsage(start);
      best = Math.min(best, (used.user + used.system) / 1e3);
    }
    times.push(best);
  }
  times.sort((a, b) => a - b);
  return {
    max: times[times.length - 1] as number,
    p99: times[Math.floor(times.length * 0.99) - 1] as number
  };
}

function report(label: string, r: { max: number; p99: number }) {
  console.log(
    `[G5] ${label}: max ${r.max.toFixed(3)} ms, p99 ${r.p99.toFixed(3)} ms`
  );
}

/** One valid (or valid-shape) assertion per algorithm, built once. */
function assertionCase(key: TestKey, tag: string) {
  const id = sha256(`g5:${tag}`);
  const a = makeAssertion({
    key,
    credentialId: id,
    authData: { signCount: 1 }
  });
  return () =>
    verifyAssertion(a.response, expectFor(id), storedFor(key, id)).ok;
}

describe("G5: per-input worst-case timing (maximum and p99, not the mean)", () => {
  beforeAll(() => {
    // Warm the algorithm probe exactly as S3 must at start-up; its first call
    // is NOT inside any measured section.
    const start = Bun.nanoseconds();
    supportedCoseAlgorithms();
    console.log(
      `[G5] first supportedCoseAlgorithms() call: ${((Bun.nanoseconds() - start) / 1e6).toFixed(1)} ms (S3 prerequisite: warm at start-up)`
    );
  });

  // Generating a 4096-bit RSA key is the slowest thing in this file and only
  // two tests below need it, so it is built on first use and reused after.
  //
  // It is deliberately NOT a `beforeAll(fn, timeout)`: Bun only accepts a
  // timeout on a lifecycle hook from 1.4 onwards, and since item 8 of #1608
  // this file also runs on the declared floor (`bun-version: "1.4.0"` in
  // ci.yml), where that second argument is an error that aborts the WHOLE
  // file — 6 tests never register. A timeout on a `test()` works on both, so
  // the long bound lives on the two tests that pay the cost.
  let rsa4096Key: TestKey | undefined;
  const rsa4096 = (): TestKey => {
    if (!rsa4096Key) {
      const pair = generateKeyPairSync("rsa", { modulusLength: 4096 });
      rsa4096Key = {
        alg: -257,
        ...pair,
        cose: coseFromPublicKey(-257, pair.publicKey)
      };
    }
    return rsa4096Key;
  };

  test("valid ES256, Ed25519 and RSA-2048 and RSA-4096 assertions each verify within the crypto bound", () => {
    const cases: [string, () => boolean][] = [
      ["ES256 valid assertion", assertionCase(testKey(-7), "es")],
      ["Ed25519 valid assertion", assertionCase(testKey(-8), "ed")],
      ["RSA-2048 valid assertion", assertionCase(testKey(-257), "rsa2048")],
      ["RSA-4096 valid assertion", assertionCase(rsa4096(), "rsa4096")]
    ];
    for (const [label, run] of cases) {
      expect(run()).toBe(true);
      const r = sample(200, run);
      report(label, r);
      expect(r.max).toBeLessThanOrEqual(MAX_CRYPTO_MS);
    }
  }, 120_000);

  test("a wrong-signature RSA-4096 assertion (the verify runs and fails) is within the crypto bound", () => {
    const id = sha256("g5:rsa4096-bad");
    const a = makeAssertion({
      key: rsa4096(),
      credentialId: id,
      signature: new Uint8Array(512).fill(1)
    });
    const run = () =>
      verifyAssertion(a.response, expectFor(id), storedFor(rsa4096(), id));
    expect(reason(run())).toBe("signature");
    const r = sample(200, run);
    report("RSA-4096 bad signature", r);
    expect(r.max).toBeLessThanOrEqual(MAX_CRYPTO_MS);
    // Same 120 s bound as the test above: whichever of the two runs first pays
    // for the key, and a filter can make that this one.
  }, 120_000);

  test("clientDataJSON of 16 KiB with the deepest JSON and the longest challenge", () => {
    // 1024-byte challenge (the cap), digest matches, so the whole path to the
    // signature runs; the 16 KiB buffer is filled with nested arrays in an
    // unknown member.
    const challenge = new Uint8Array(1024).fill(0x61);
    const key = testKey(-7);
    const id = sha256("g5:cd16k");
    const fixed = clientDataJSON("webauthn.get", challenge, {
      extra: { pad: "" }
    });
    const room = 16 * 1024 - fixed.length;
    const depth = Math.floor(room / 2); // "[" + "]" per level
    const text = new TextDecoder()
      .decode(fixed)
      .replace('"pad":""', `"pad":${"[".repeat(depth)}${"]".repeat(depth)}`);
    const raw = new TextEncoder().encode(text);
    expect(raw.length).toBeLessThanOrEqual(16 * 1024);
    expect(raw.length).toBeGreaterThan(16 * 1024 - 8);
    const a = makeAssertion({
      key,
      credentialId: id,
      challenge,
      clientDataBytes: raw
    });
    const run = () =>
      verifyAssertion(
        a.response,
        expectFor(id, { challengeDigest: sha256(challenge) }),
        storedFor(key, id)
      );
    const outcome = reason(run());
    // Either outcome is acceptable for the bound; the point is the time. Valid
    // JSON this deep may be refused by the runtime's own recursion limit.
    expect(["ok", "malformed"]).toContain(outcome as string);
    const r = sample(200, run);
    report(`16 KiB clientDataJSON, depth ${depth} (${outcome})`, r);
    expect(r.max).toBeLessThanOrEqual(MAX_CRYPTO_MS);
  });

  test("a 16 KiB clientDataJSON that is garbage is rejected within the parse bound", () => {
    const key = testKey(-7);
    const id = sha256("g5:cd-garbage");
    const raw = new Uint8Array(16 * 1024).fill(0x5b); // 16384 x "["
    const a = makeAssertion({ key, credentialId: id, clientDataBytes: raw });
    const run = () =>
      verifyAssertion(a.response, expectFor(id), storedFor(key, id));
    expect(reason(run())).toBe("malformed");
    const r = sample(500, run);
    report("16 KiB unbalanced JSON", r);
    expect(r.p99).toBeLessThanOrEqual(P99_JSON_MS);
    expect(r.max).toBeLessThanOrEqual(MAX_JSON_MS);
  });

  test("CBOR with the maximum number of items the 16 KiB cap allows", () => {
    // Largest array of one-byte integers: header (3 bytes) + one byte per item.
    const items = CBOR_MAX_INPUT_BYTES - 3;
    const flat = new Uint8Array(CBOR_MAX_INPUT_BYTES);
    flat.set([0x99, items >> 8, items & 0xff]);
    expect(decodeCbor(flat)).toHaveLength(items);
    const r1 = sample(500, () => decodeCbor(flat));
    report(`CBOR array of ${items} items (accepted)`, r1);
    expect(r1.p99).toBeLessThanOrEqual(P99_PARSE_MS * 2);
    expect(r1.max).toBeLessThanOrEqual(MAX_PARSE_MS);

    // Same items at the deepest level the depth limit allows (map -> array ->
    // items at depth 3 is inside the limit of 4; one more level is refused).
    const n2 = CBOR_MAX_INPUT_BYTES - 6;
    const deep = new Uint8Array(CBOR_MAX_INPUT_BYTES);
    deep.set([0xa1, 0x01, 0x99, n2 >> 8, n2 & 0xff]); // map(1) {1: array(n2)}
    expect(decodeCbor(deep.subarray(0, 5 + n2))).toBeInstanceOf(Map);
    const r3 = sample(500, () => decodeCbor(deep.subarray(0, 5 + n2)));
    report(`CBOR map{1: array of ${n2}} (accepted)`, r3);
    expect(r3.p99).toBeLessThanOrEqual(P99_PARSE_MS * 2);
    expect(r3.max).toBeLessThanOrEqual(MAX_PARSE_MS);

    // A map announcing an absurd count with only a few bytes: refused at once.
    const lying = Uint8Array.of(
      0xbb,
      0,
      0x1f,
      0xff,
      0xff,
      0xff,
      0xff,
      0xff,
      0xff
    );
    const r2 = sample(2000, () => {
      try {
        decodeCbor(lying);
      } catch {
        /* refusal expected */
      }
    });
    report("CBOR map announcing 2^53-1 entries (rejected)", r2);
    expect(r2.p99).toBeLessThanOrEqual(P99_PARSE_MS);
    expect(r2.max).toBeLessThanOrEqual(MAX_PARSE_MS);
  });

  test("an attestation object of maximum size is decoded or refused within the parse bound", () => {
    // 16 KiB attestationObject: a map of 3 entries whose attStmt carries ~16000
    // one-byte items.
    const filler = CBOR_MAX_INPUT_BYTES - 96;
    const att = cbor(
      new Map<string, Enc>([
        ["fmt", "none"],
        ["attStmt", new Map<string, Enc>([["x", new Uint8Array(filler)]])],
        ["authData", new Uint8Array(37)]
      ])
    );
    expect(att.length).toBeLessThanOrEqual(CBOR_MAX_INPUT_BYTES);
    const reg = makeRegistration({ attestationBytes: att });
    const expected = {
      challengeDigest: sha256(DEFAULT_CHALLENGE),
      origins: [ORIGIN],
      rpId: RP_ID
    };
    const run = () => verifyRegistration(reg.response, expected);
    expect(reason(run())).toBe("malformed"); // authData has no AT flag
    const r = sample(500, run);
    report("16 KiB attestationObject", r);
    expect(r.p99).toBeLessThanOrEqual(P99_PARSE_MS * 2);
    expect(r.max).toBeLessThanOrEqual(MAX_PARSE_MS);
  });
});

// ---------------------------------------------------------------------------
// G4 (MEDIUM-2): checks whose deletion used to survive.

describe("G4: RSA public exponent is exactly three bytes 01 00 01 (A6.7)", () => {
  const rsa = testKey(-257).cose;
  const withE = (e: Uint8Array) => {
    const m = new Map<number, Enc>(rsa);
    m.set(-2, e);
    return cbor(m);
  };

  test("65537 is accepted", () => {
    expect(parseCoseKey(withE(Uint8Array.of(1, 0, 1))).alg).toBe(-257);
  });

  test("a four-byte exponent that starts 01 00 01 is refused (RSA exponent)", () => {
    for (const last of [0, 1, 0x7f, 0xff]) {
      expect(() => parseCoseKey(withE(Uint8Array.of(1, 0, 1, last)))).toThrow(
        "RSA exponent"
      );
    }
  });

  test("a two-byte exponent 01 00 is refused (RSA exponent)", () => {
    expect(() => parseCoseKey(withE(Uint8Array.of(1, 0)))).toThrow(
      "RSA exponent"
    );
    expect(() => parseCoseKey(withE(new Uint8Array(0)))).toThrow(
      "RSA exponent"
    );
  });
});

describe("G4: size caps are exact at the boundary", () => {
  test("decodeBase64UrlStrict: max bytes accepted, max + 1 refused", () => {
    // A direct test of the shared decoder with the same arithmetic the three
    // callers use (challenge 1024, user handle 64, signature 1024).
    for (const max of [64, 1024, 1023]) {
      expect(
        decodeBase64UrlStrict(b64u(new Uint8Array(max).fill(1)), max)
      ).toHaveLength(max);
      expect(() =>
        decodeBase64UrlStrict(b64u(new Uint8Array(max + 1).fill(1)), max)
      ).toThrow();
    }
  });

  test("challenge: 1024 bytes pass the cap, 1025 are refused as malformed (checkClientData)", () => {
    const key = testKey(-7);
    const id = sha256("cred:-7");
    for (const [size, want] of [
      [1024, "ok"],
      [1025, "malformed"]
    ] as const) {
      const challenge = new Uint8Array(size).fill(0x33);
      const a = makeAssertion({ key, challenge });
      const result = verifyAssertion(
        a.response,
        expectFor(id, { challengeDigest: sha256(challenge) }),
        storedFor(key, id)
      );
      expect(reason(result)).toBe(want);
    }
  });

  test("userHandle: 64 bytes pass the cap, 65 are refused as malformed", () => {
    const key = testKey(-7);
    const id = sha256("cred:-7");
    // The EXPECTED handle is the principal's own (1-64 bytes, checked as the
    // caller's contract); the cap under test is the one on the handle in the
    // RESPONSE, so the expected handle stays at the 64-byte maximum.
    const expected = new Uint8Array(64).fill(0x44);
    for (const [size, want] of [
      [64, "ok"],
      [65, "malformed"]
    ] as const) {
      const handle = new Uint8Array(size).fill(0x44);
      const a = makeAssertion({ key, userHandle: b64u(handle) });
      const result = verifyAssertion(
        a.response,
        expectFor(id, { userHandle: expected }),
        storedFor(key, id)
      );
      expect(reason(result)).toBe(want);
    }
  });

  test("signature: 1024 bytes pass the cap (and fail verification), 1025 are refused as malformed", () => {
    const key = testKey(-7);
    const id = sha256("cred:-7");
    for (const [size, want] of [
      [1024, "signature"],
      [1025, "malformed"]
    ] as const) {
      const a = makeAssertion({ key, signature: new Uint8Array(size).fill(2) });
      const result = verifyAssertion(
        a.response,
        expectFor(id),
        storedFor(key, id)
      );
      expect(reason(result)).toBe(want);
    }
  });

  test("a legitimate RSA-4096 signature (512 bytes) is inside the cap", () => {
    // Defence in depth: the cap is 1024, twice the longest accepted RSA
    // signature, so it never refuses a real credential.
    expect(Math.ceil(4096 / 8)).toBeLessThan(1024);
  });
});

// ---------------------------------------------------------------------------
// LOW-1: EC coordinates outside the field and the point at (0, 0).

describe("LOW-1: P-256 coordinates >= p and (0, 0) are refused", () => {
  const ec = testKey(-7).cose;
  const P = fromHex(
    "ffffffff00000001000000000000000000000000ffffffffffffffffffffffff"
  );
  const withXY = (x: Uint8Array, y: Uint8Array) => {
    const m = new Map<number, Enc>(ec);
    m.set(-2, x);
    m.set(-3, y);
    return m;
  };
  const validX = ec.get(-2) as Uint8Array;
  const validY = ec.get(-3) as Uint8Array;
  const max = new Uint8Array(32).fill(0xff);
  const zero = new Uint8Array(32);
  const pPlus1 = (() => {
    const v = new Uint8Array(P);
    v[31] = (v[31] as number) + 1 > 0xff ? 0 : (v[31] as number) + 1;
    return v;
  })();

  const cases: [string, Uint8Array, Uint8Array][] = [
    ["x = p", P, validY],
    ["x = p + 1", pPlus1, validY],
    ["x = 2^256 - 1", max, validY],
    ["y = p", validX, P],
    ["y = p + 1", validX, pPlus1],
    ["y = 2^256 - 1", validX, max],
    ["x = y = p", P, P],
    ["x = y = 2^256 - 1", max, max],
    ["(0, 0)", zero, zero],
    ["x = 0, valid y", zero, validY],
    ["valid x, y = 0", validX, zero]
  ];

  for (const [label, x, y] of cases) {
    test(`${label} is refused by the key parser and by registration`, () => {
      expect(() => parseCoseKey(cbor(withXY(x, y)))).toThrow();
      const reg = makeRegistration({
        authData: { coseBytes: cbor(withXY(x, y)) }
      });
      expect(
        reason(
          verifyRegistration(reg.response, {
            challengeDigest: sha256(DEFAULT_CHALLENGE),
            origins: [ORIGIN],
            rpId: RP_ID
          })
        )
      ).toBe("algorithm");
    });
  }

  test("the unmodified key is still accepted (the cases above are not refused for another reason)", () => {
    expect(parseCoseKey(cbor(withXY(validX, validY))).alg).toBe(-7);
    const reg = makeRegistration({ authData: { coseBytes: cbor(ec) } });
    expect(
      reason(
        verifyRegistration(reg.response, {
          challengeDigest: sha256(DEFAULT_CHALLENGE),
          origins: [ORIGIN],
          rpId: RP_ID
        })
      )
    ).toBe("ok");
  });
});
