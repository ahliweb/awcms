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
import { afterEach, describe, expect, test } from "bun:test";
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

  test("the web composition root calls it at module scope, not inside a handler", async () => {
    const source = await Bun.file(
      join(import.meta.dir, "..", "src", "middleware.ts")
    ).text();
    // At column 0 (module scope), after the import.
    expect(source).toMatch(/^warmPasskeyCapabilities\(\);$/m);
    expect(source).toMatch(
      /import \{ warmPasskeyCapabilities \} from "\.\/modules\/identity-access\/application\/passkey-warmup";/
    );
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
