/**
 * ADR-0168 S3 prerequisites carried from the S1 security review (Issue #1608):
 *
 * 1. the algorithm probe is warmed at start-up, never inside a request;
 * 2. LOW-3: an empty `userHandle` means "no user handle";
 * 3. LOW-4: reserved flag bits are ignored (pinned), an unforeseen exception is
 *    `internal` (not `malformed`), logged, and counted per reason class.
 *
 * Each block names the production line whose removal turns it red; the PR body
 * carries the mutation table.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as nodeCrypto from "node:crypto";
import { join } from "node:path";
import { createInMemoryMetricsPort } from "../src/lib/observability/in-memory-metrics-port";
import {
  METRIC_DEFINITIONS,
  resetMetricsPortForTests,
  setMetricsPort
} from "../src/lib/observability/metrics-port";
import { setLogSink, type LogEntry } from "../src/lib/logging/logger";
import { warmPasskeyCapabilities } from "../src/modules/identity-access/application/passkey-warmup";
import {
  parseClientDataJSON,
  verifyAssertion,
  verifyRegistration,
  type AssertionExpectation,
  type RegistrationExpectation,
  type StoredCredential,
  type WebAuthnRejectReason
} from "../src/modules/identity-access/domain/webauthn-verifier";
import {
  b64u,
  cbor,
  clientDataJSON,
  concat,
  DEFAULT_CHALLENGE,
  FLAG,
  makeAssertion,
  makeRegistration,
  ORIGIN,
  RP_ID,
  sha256,
  testKey,
  USER_HANDLE
} from "./support/webauthn-authenticator";

const regExpect = (
  over: Partial<RegistrationExpectation> = {}
): RegistrationExpectation => ({
  challengeDigest: sha256(DEFAULT_CHALLENGE),
  origins: [ORIGIN],
  rpId: RP_ID,
  ...over
});

const stored = (over: Partial<StoredCredential> = {}): StoredCredential => ({
  credentialId: sha256("cred:-7"),
  publicKeyCose: cbor(testKey(-7).cose),
  alg: -7,
  signCount: 0,
  backupEligible: false,
  rpId: RP_ID,
  ...over
});

const authExpect = (
  over: Partial<AssertionExpectation> = {}
): AssertionExpectation => ({
  challengeDigest: sha256(DEFAULT_CHALLENGE),
  origins: [ORIGIN],
  allowCredentialIds: [sha256("cred:-7")],
  userHandle: USER_HANDLE,
  ...over
});

const reason = (r: { ok: boolean; reason?: string }) =>
  r.ok ? "ok" : r.reason;

afterEach(() => {
  resetMetricsPortForTests();
  setLogSink(null);
});

describe("item 1: the algorithm probe is warmed at start-up", () => {
  const probe = join(import.meta.dir, "support", "webauthn-warm-probe.ts");

  async function run(mode: "warm" | "cold") {
    const child = Bun.spawn([process.execPath, probe, mode], {
      stdout: "pipe",
      stderr: "pipe"
    });
    const [out, code] = await Promise.all([
      new Response(child.stdout).text(),
      child.exited
    ]);
    expect(code).toBe(0);
    return JSON.parse(out.trim().split("\n").pop() ?? "") as {
      warmed: string | null;
      duringWarm: number;
      duringVerify: number;
      ok: boolean;
    };
  }

  test("after the warm-up the first verification generates no key pair", async () => {
    const r = await run("warm");
    expect(r.ok).toBe(true);
    // One key pair per probed algorithm: ES256, EdDSA, RS256.
    expect(r.duringWarm).toBe(3);
    expect(r.warmed).toBe("-7,-8,-257");
    expect(r.duringVerify).toBe(0);
  });

  test("control: without the warm-up the first verification pays for the probe", async () => {
    const r = await run("cold");
    expect(r.ok).toBe(true);
    expect(r.duringWarm).toBe(0);
    expect(r.duringVerify).toBe(3);
  });

  test("the warm-up is a no-op unless passkeys are enabled", () => {
    for (const value of [undefined, "", "false", "TRUE", "1"]) {
      expect(
        warmPasskeyCapabilities({ AUTH_PASSKEY_ENABLED: value })
      ).toBeNull();
    }
    expect(warmPasskeyCapabilities({})).toBeNull();
    expect(warmPasskeyCapabilities({ AUTH_PASSKEY_ENABLED: "true" })).toContain(
      -7
    );
  });

  test("loading the real web composition root runs the probe once when the flag is on, never when off", async () => {
    const mw = join(import.meta.dir, "support", "webauthn-middleware-probe.ts");
    async function load(flag: string) {
      const child = Bun.spawn([process.execPath, mw], {
        env: { ...process.env, AUTH_PASSKEY_ENABLED: flag },
        stdout: "pipe",
        stderr: "pipe"
      });
      const [out, code] = await Promise.all([
        new Response(child.stdout).text(),
        child.exited
      ]);
      expect(code).toBe(0);
      return JSON.parse(out.trim().split("\n").pop() ?? "") as {
        generated: number;
        hasOnRequest: string;
      };
    }
    const on = await load("true");
    expect(on.hasOnRequest).toBe("function");
    // Three key pairs = the ES256, EdDSA and RS256 probes ran during module
    // evaluation, before any request handler exists.
    expect(on.generated).toBe(3);
    const off = await load("false");
    expect(off.hasOnRequest).toBe("function");
    expect(off.generated).toBe(0);
  });

  test("a runtime that cannot verify ES256 is logged once at start-up", () => {
    const logs: LogEntry[] = [];
    setLogSink((entry) => logs.push(entry));
    expect(
      warmPasskeyCapabilities({ AUTH_PASSKEY_ENABLED: "true" }, () => [
        -8, -257
      ])
    ).toEqual([-8, -257]);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.level).toBe("error");
    expect(logs[0]?.message).toBe("passkey.warmup.es256_unavailable");
    logs.length = 0;
    warmPasskeyCapabilities({ AUTH_PASSKEY_ENABLED: "true" }, () => [-7]);
    // Flag off: the probe is not even asked.
    warmPasskeyCapabilities({ AUTH_PASSKEY_ENABLED: "false" }, () => {
      throw new Error("must not run");
    });
    expect(logs).toEqual([]);
  });
});

describe("item 2 (LOW-3): the empty userHandle means no user handle", () => {
  function assertionWith(handle: string | null | "omit") {
    const a = makeAssertion({ userHandle: handle === "omit" ? null : handle });
    if (handle === "omit")
      delete (a.response.response as Record<string, unknown>).userHandle;
    return a.response;
  }

  test("absent, null and empty-string handles are all accepted", () => {
    for (const handle of ["omit", null, ""] as const) {
      expect(
        reason(verifyAssertion(assertionWith(handle), authExpect(), stored()))
      ).toBe("ok");
    }
  });

  test("the response really carries each shape", () => {
    expect("userHandle" in assertionWith("omit").response).toBe(false);
    expect(assertionWith(null).response.userHandle).toBeNull();
    expect(assertionWith("").response.userHandle).toBe("");
  });

  test("a present handle must still equal ours: right accepted, wrong refused", () => {
    expect(
      reason(
        verifyAssertion(
          assertionWith(b64u(USER_HANDLE)),
          authExpect(),
          stored()
        )
      )
    ).toBe("ok");
    expect(
      reason(
        verifyAssertion(
          assertionWith(b64u(new Uint8Array(32).fill(9))),
          authExpect(),
          stored()
        )
      )
    ).toBe("credential");
  });

  test("a non-empty invalid handle is still malformed, and a handle of the wrong principal is not rescued by being short", () => {
    for (const handle of ["AA==", " ", "A", "!!!!", "é"]) {
      expect(
        reason(verifyAssertion(assertionWith(handle), authExpect(), stored()))
      ).toBe("malformed");
    }
    // Over 64 bytes decoded.
    expect(
      reason(
        verifyAssertion(
          assertionWith(b64u(new Uint8Array(65).fill(1))),
          authExpect(),
          stored()
        )
      )
    ).toBe("malformed");
  });

  test("the empty handle does not weaken the other checks", () => {
    const a = makeAssertion({ userHandle: "", signature: new Uint8Array(64) });
    expect(reason(verifyAssertion(a.response, authExpect(), stored()))).toBe(
      "signature"
    );
  });
});

describe("item 3 (LOW-4): reserved flag bits are ignored (WebAuthn L3 6.1)", () => {
  // The spec makes the AUTHENTICATOR set RFU1 (bit 1) and RFU2 (bit 5) to zero
  // (section 6.1, "The RFU bits SHALL be set to zero") and gives the Relying
  // Party no step in 7.1 or 7.2 that rejects them. Refusing them would break
  // a future authenticator that assigns them a meaning; they are not covered
  // by the signature at registration with attestation none either, so a
  // refusal would add no security. Pinned: a change here is a decision.
  const RFU = 0x02 | 0x20;

  test("assertion with RFU1 and RFU2 set is accepted", () => {
    const a = makeAssertion({
      authData: { flags: FLAG.UP | FLAG.UV | RFU, signCount: 2 }
    });
    expect(reason(verifyAssertion(a.response, authExpect(), stored()))).toBe(
      "ok"
    );
  });

  test("registration with RFU1 and RFU2 set is accepted", () => {
    const r = makeRegistration({
      authData: { flags: FLAG.UP | FLAG.UV | FLAG.AT | RFU }
    });
    expect(reason(verifyRegistration(r.response, regExpect()))).toBe("ok");
  });

  test("each reserved bit alone is accepted, and the bits still do not change UP/UV/BE/BS", () => {
    for (const bit of [0x02, 0x20]) {
      const a = makeAssertion({
        authData: { flags: FLAG.UP | FLAG.UV | bit, signCount: 2 }
      });
      expect(reason(verifyAssertion(a.response, authExpect(), stored()))).toBe(
        "ok"
      );
    }
    // RFU bits are not a substitute for UV.
    const noUv = makeAssertion({ authData: { flags: FLAG.UP | RFU } });
    expect(reason(verifyAssertion(noUv.response, authExpect(), stored()))).toBe(
      "flags"
    );
  });
});

describe("item 3 (LOW-4): internal errors are told apart from malformed input", () => {
  function capture() {
    const metrics = createInMemoryMetricsPort();
    const logs: LogEntry[] = [];
    setMetricsPort(metrics);
    setLogSink((entry) => logs.push(entry));
    return { metrics, logs };
  }

  test("a misconfigured expectation is internal, not malformed", () => {
    const a = makeAssertion();
    expect(
      reason(
        verifyAssertion(
          a.response,
          authExpect({ challengeDigest: new Uint8Array(3) }),
          stored()
        )
      )
    ).toBe("internal");
    expect(
      reason(verifyAssertion(a.response, authExpect({ origins: [] }), stored()))
    ).toBe("internal");
  });

  test("a programmer defect (a wrongly typed stored credential) is internal", () => {
    const a = makeAssertion();
    const broken = {
      ...stored(),
      credentialId: undefined
    } as unknown as StoredCredential;
    expect(reason(verifyAssertion(a.response, authExpect(), broken))).toBe(
      "internal"
    );
    const reg = makeRegistration();
    expect(
      reason(
        verifyRegistration(reg.response, {
          ...regExpect(),
          origins: undefined
        } as unknown as RegistrationExpectation)
      )
    ).toBe("internal");
  });

  test("everything the CLIENT can send stays malformed, never internal", () => {
    const body = clientDataJSON("webauthn.get", DEFAULT_CHALLENGE);
    const nested = new TextEncoder().encode(
      `{"type":"webauthn.get","x":${"[".repeat(8000)}${"]".repeat(8000)}}`
    );
    const hostile: Uint8Array[] = [
      Uint8Array.of(0xff, 0xfe, 0xfd), // invalid UTF-8
      new TextEncoder().encode("{"), // invalid JSON
      new TextEncoder().encode("\u0000"),
      nested, // hostile nesting
      new TextEncoder().encode(`{"a":${"[".repeat(20000)}`),
      concat(Uint8Array.of(0xef, 0xbb, 0xbf), body)
    ];
    for (const bytes of hostile) {
      const a = makeAssertion({ clientDataBytes: bytes });
      expect(reason(verifyAssertion(a.response, authExpect(), stored()))).toBe(
        "malformed"
      );
      // The registration builder signs type "webauthn.get" into the
      // well-formed nested sample, so that one is a client_data refusal.
      const r = makeRegistration({ clientDataBytes: bytes });
      expect(["malformed", "client_data"] as string[]).toContain(
        String(reason(verifyRegistration(r.response, regExpect())))
      );
    }
    for (const input of [null, undefined, 1, "x", [], {}, { response: 3 }]) {
      expect(reason(verifyAssertion(input, authExpect(), stored()))).toBe(
        "malformed"
      );
      expect(reason(verifyRegistration(input, regExpect()))).toBe("malformed");
    }
  });

  test("parseClientDataJSON throws the plain reason for input faults, not a platform error", () => {
    for (const bytes of [Uint8Array.of(0xff), new TextEncoder().encode("{")]) {
      expect(() => parseClientDataJSON(bytes)).toThrow(/^malformed$/);
    }
  });

  test("random garbage never yields internal", () => {
    let seed = 0x9e3779b9;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    for (let i = 0; i < 300; i++) {
      const bytes = Uint8Array.from(
        { length: next() % 200 },
        () => next() & 255
      );
      const a = makeAssertion({
        clientDataBytes: i % 2 ? bytes : undefined,
        authDataBytes: i % 2 ? undefined : bytes
      });
      const result = verifyAssertion(a.response, authExpect(), stored());
      expect(result.ok).toBe(false);
      expect(reason(result)).not.toBe("internal");
    }
  });

  test("every outcome increments webauthn_verification_total once, by operation and class", () => {
    const { metrics } = capture();
    verifyAssertion(makeAssertion().response, authExpect(), stored()); // ok
    verifyAssertion(makeAssertion().response, authExpect(), stored()); // ok
    verifyAssertion(null, authExpect(), stored()); // malformed
    verifyAssertion(
      makeAssertion({ authData: { flags: FLAG.UP } }).response,
      authExpect(),
      stored()
    ); // flags
    verifyAssertion(
      makeAssertion().response,
      authExpect({ origins: [] }),
      stored()
    ); // internal
    verifyRegistration(makeRegistration().response, regExpect()); // ok
    verifyRegistration(makeRegistration().response, regExpect({ origins: [] })); // internal

    expect(metrics.getSnapshot().counters).toEqual({
      "webauthn_verification_total{operation=assertion,outcome=ok}": 2,
      "webauthn_verification_total{operation=assertion,outcome=malformed}": 1,
      "webauthn_verification_total{operation=assertion,outcome=flags}": 1,
      "webauthn_verification_total{operation=assertion,outcome=internal}": 1,
      "webauthn_verification_total{operation=registration,outcome=ok}": 1,
      "webauthn_verification_total{operation=registration,outcome=internal}": 1
    });
  });

  test("an internal error is logged once with the operation; malformed and rejected inputs are not", () => {
    const { logs } = capture();
    verifyAssertion(null, authExpect(), stored());
    verifyAssertion(
      makeAssertion({ authData: { flags: FLAG.UP } }).response,
      authExpect(),
      stored()
    );
    expect(logs).toEqual([]);

    verifyAssertion(
      makeAssertion().response,
      authExpect({ origins: [] }),
      stored()
    );
    expect(logs).toHaveLength(1);
    expect(logs[0]?.level).toBe("error");
    expect(logs[0]?.message).toBe("webauthn.verifier.internal_error");
    expect(logs[0]?.operation).toBe("assertion");
  });

  test("the log line of an internal error carries no credential, challenge or origin", () => {
    const { logs } = capture();
    const a = makeAssertion();
    verifyAssertion(a.response, authExpect({ origins: [] }), stored());
    const line = JSON.stringify(logs[0]);
    expect(line).not.toContain(b64u(sha256("cred:-7")));
    expect(line).not.toContain(ORIGIN);
    expect(line).not.toContain(b64u(DEFAULT_CHALLENGE));
  });

  test("the metric is declared with closed labels and a privacy note", () => {
    const definition = METRIC_DEFINITIONS.webauthn_verification_total;
    expect(definition.type).toBe("counter");
    expect([...definition.allowedLabelKeys]).toEqual(["operation", "outcome"]);
    expect(definition.privacyNote.length).toBeGreaterThan(20);
  });

  test("a label outside the declaration is dropped before the adapter", () => {
    const { metrics } = capture();
    // Reached through the real recorder: only operation and outcome survive.
    verifyAssertion(makeAssertion().response, authExpect(), stored());
    for (const key of Object.keys(metrics.getSnapshot().counters)) {
      expect(key).toMatch(
        /^webauthn_verification_total\{operation=(assertion|registration),outcome=[a-z_]+\}$/
      );
    }
  });

  test("the outcome label values are exactly ok plus the reason classes (cardinality bound)", () => {
    const classes: WebAuthnRejectReason[] = [
      "malformed",
      "client_data",
      "challenge",
      "origin",
      "rp_id",
      "flags",
      "credential",
      "algorithm",
      "signature",
      "counter_quarantine",
      "counter_synced",
      "internal"
    ];
    // 2 operations x (ok + 12 classes) = the approxCardinality the registry states.
    expect(2 * (1 + classes.length)).toBe(26);
    expect(
      METRIC_DEFINITIONS.webauthn_verification_total.approxCardinality
    ).toContain("26");
  });
});

describe("F2: stored data and runtime failures are not hostile-input classes", () => {
  const edgeKey = (over: Record<number, unknown>) => {
    const key = testKey(-7);
    const map = new Map<number, unknown>(
      [...(key.cose as Map<number, unknown>)].map(([k, v]) => [k, v])
    );
    for (const [k, v] of Object.entries(over)) map.set(Number(k), v);
    return cbor(map as never);
  };

  test("a stored key that does not parse (CBOR, shape, curve) is internal on assertion", () => {
    const a = makeAssertion();
    const offCurve = edgeKey({ [-3]: new Uint8Array(32).fill(1) });
    for (const publicKeyCose of [
      new Uint8Array([0xff, 0x00, 0x01]), // not CBOR
      new Uint8Array(0),
      cbor([1, 2, 3] as never), // not a map
      offCurve // EC point off the curve
    ]) {
      expect(
        reason(
          verifyAssertion(a.response, authExpect(), stored({ publicKeyCose }))
        )
      ).toBe("internal");
    }
  });

  test("the same off-curve key at REGISTRATION (client input) stays `algorithm`", () => {
    const r = makeRegistration({
      authData: {
        coseBytes: cbor(
          new Map<number, never>([
            [1, 2],
            [3, -7],
            [-1, 1],
            [-2, new Uint8Array(32).fill(2)],
            [-3, new Uint8Array(32).fill(1)]
          ] as never)
        )
      }
    });
    expect(reason(verifyRegistration(r.response, regExpect()))).toBe(
      "algorithm"
    );
  });

  test("a stored algorithm that disagrees with the stored key is internal", () => {
    const a = makeAssertion();
    expect(
      reason(verifyAssertion(a.response, authExpect(), stored({ alg: -8 })))
    ).toBe("internal");
  });

  test("the internal log names the cause chain without the key bytes", () => {
    const logs: LogEntry[] = [];
    setLogSink((entry) => logs.push(entry));
    const a = makeAssertion();
    verifyAssertion(
      a.response,
      authExpect(),
      stored({ publicKeyCose: new Uint8Array([0xff, 0x00, 0x01]) })
    );
    expect(logs).toHaveLength(1);
    const line = JSON.stringify(logs[0]);
    expect(line).toContain("the stored credential key is unusable");
    expect(line).not.toContain(
      Buffer.from([0xff, 0x00, 0x01]).toString("base64url")
    );
  });

  describe("parseCoseKey separates a refusal of the key from a runtime failure", () => {
    async function freshCose(tag: string) {
      return (await import(
        `../src/modules/identity-access/domain/webauthn-cose.ts?f2-${tag}`
      )) as typeof import("../src/modules/identity-access/domain/webauthn-cose");
    }
    const validKey = () => testKey(-7).cose as Map<number, never>;

    test("an unexpected runtime exception propagates as a plain Error", async () => {
      const spy = spyOn(nodeCrypto, "createPublicKey").mockImplementation(
        () => {
          throw new Error("boom");
        }
      );
      try {
        const cose = await freshCose("plain");
        let caught: unknown;
        try {
          cose.parseCoseKey(validKey());
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(Error);
        expect(caught).not.toBeInstanceOf(cose.CoseError);
        expect((caught as Error).message).toBe("boom");
      } finally {
        spy.mockRestore();
      }
    });

    test("a missing-property TypeError from the runtime is not a key refusal", async () => {
      const spy = spyOn(nodeCrypto, "createPublicKey").mockImplementation(
        () => {
          throw Object.assign(new TypeError("x"), {
            code: "ERR_INVALID_ARG_TYPE"
          });
        }
      );
      try {
        const cose = await freshCose("argtype");
        expect(() => cose.parseCoseKey(validKey())).toThrow(TypeError);
      } finally {
        spy.mockRestore();
      }
    });

    test("the runtime refusing the key material is a CoseError", async () => {
      for (const code of [
        "ERR_CRYPTO_INVALID_JWK",
        "ERR_OSSL_EC_POINT_IS_NOT_ON_CURVE"
      ]) {
        const spy = spyOn(nodeCrypto, "createPublicKey").mockImplementation(
          () => {
            throw Object.assign(new TypeError("x"), { code });
          }
        );
        try {
          const cose = await freshCose(code);
          expect(() => cose.parseCoseKey(validKey())).toThrow(cose.CoseError);
        } finally {
          spy.mockRestore();
        }
      }
    });
  });
});

describe("F3: checkExpectation validates the userHandle and the RP ID", () => {
  test("the expected userHandle must be 1 to 64 bytes", () => {
    const a = makeAssertion({ userHandle: b64u(new Uint8Array(1).fill(7)) });
    expect(
      reason(
        verifyAssertion(
          a.response,
          authExpect({ userHandle: new Uint8Array(1).fill(7) }),
          stored()
        )
      )
    ).toBe("ok");
    const b = makeAssertion({ userHandle: b64u(new Uint8Array(64).fill(7)) });
    expect(
      reason(
        verifyAssertion(
          b.response,
          authExpect({ userHandle: new Uint8Array(64).fill(7) }),
          stored()
        )
      )
    ).toBe("ok");
    for (const userHandle of [
      new Uint8Array(0),
      new Uint8Array(65),
      "handle",
      null,
      undefined
    ]) {
      expect(
        reason(
          verifyAssertion(
            makeAssertion().response,
            authExpect({ userHandle: userHandle as unknown as Uint8Array }),
            stored()
          )
        )
      ).toBe("internal");
    }
  });

  const BAD_RP_IDS = [
    "",
    "Auth.Example.Test",
    "https://auth.example.test",
    "auth.example.test:443",
    "auth.example.test.",
    "1.2.3.4",
    "auth example.test",
    undefined
  ];

  test("the registration RP ID must be an exact lower-case host", () => {
    expect(
      reason(verifyRegistration(makeRegistration().response, regExpect()))
    ).toBe("ok");
    for (const rpId of BAD_RP_IDS) {
      expect(
        reason(
          verifyRegistration(
            makeRegistration().response,
            regExpect({ rpId: rpId as unknown as string })
          )
        )
      ).toBe("internal");
    }
  });

  test("the stored RP ID (server data) must be an exact lower-case host too", () => {
    for (const rpId of BAD_RP_IDS) {
      expect(
        reason(
          verifyAssertion(
            makeAssertion().response,
            authExpect(),
            stored({ rpId: rpId as unknown as string })
          )
        )
      ).toBe("internal");
    }
  });

  test("the challenge digest and the origin list must be well formed", () => {
    const a = makeAssertion().response;
    for (const over of [
      { challengeDigest: "x".repeat(32) as unknown as Uint8Array },
      { challengeDigest: new Uint8Array(31) },
      { challengeDigest: new Uint8Array(33) },
      { origins: [""] },
      { origins: [ORIGIN, 5 as unknown as string] },
      { origins: "https://auth.example.test" as unknown as string[] }
    ]) {
      expect(reason(verifyAssertion(a, authExpect(over), stored()))).toBe(
        "internal"
      );
      // The expectation is checked BEFORE the client's input is read, so a
      // misconfigured caller is `internal` even for a garbage response.
      expect(reason(verifyAssertion(null, authExpect(over), stored()))).toBe(
        "internal"
      );
    }
  });
});

describe("F5: an empty allowCredentialIds never verifies", () => {
  test("empty, missing or null lists are refused for every algorithm", () => {
    for (const alg of [-7, -8, -257] as const) {
      const key = testKey(alg);
      const id = sha256(`cred:${alg}`);
      const a = makeAssertion({ alg });
      const storedFor: StoredCredential = {
        credentialId: id,
        publicKeyCose: cbor(key.cose),
        alg,
        signCount: 0,
        backupEligible: false,
        rpId: RP_ID
      };
      // Control: with the credential listed, the same response verifies.
      expect(
        reason(
          verifyAssertion(
            a.response,
            authExpect({ allowCredentialIds: [id] }),
            storedFor
          )
        )
      ).toBe("ok");
      for (const allowCredentialIds of [[], undefined, null]) {
        const outcome = reason(
          verifyAssertion(
            a.response,
            authExpect({
              allowCredentialIds: allowCredentialIds as unknown as Uint8Array[]
            }),
            storedFor
          )
        );
        expect(["credential", "internal"]).toContain(String(outcome));
      }
    }
  });
});
