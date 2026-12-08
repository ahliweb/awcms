/**
 * ADR-0177 option C and ahliweb/awcms#1657 — pure-unit coverage (no database).
 *
 * 1. PIN tests: the exact bytes each scheme signs, with a golden Ed25519
 *    signature from a fixed seed (Ed25519 is deterministic). Any accidental
 *    change to a wire form fails here before it reaches a worker. The v1 form
 *    follows the producer's `OMES-WORKER-SIG-V1` (ahliweb/omes
 *    `lib/omes/py/jobs/worker_signing.py` `canonical_string`; compared by
 *    reading its source and contract README, not by running it).
 * 2. #1657 LOW-1 (bytes are hashed, UTF-8 decoded strictly), INFO-2 (canonical
 *    signature, strict timestamp), LOW-3 (enrollment proof binds its context).
 * 3. The schema-drift test ADR-0177 requires as compensation (c) for v1.
 * 4. The guard's pre-database refusals for every scheme.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign
} from "node:crypto";

import {
  buildCanonicalEnvelope,
  buildCanonicalEnvelopeV1,
  buildCanonicalEnvelopeV2,
  buildEnrollmentProofMessage,
  checkEnvelopeFreshness,
  decodeCanonicalSignature,
  decodeStrictUtf8,
  isWorkerSignatureScheme,
  parseEnvelopeTimestamp,
  rawEd25519KeyToSpkiPem,
  verifyEd25519Signature,
  WORKER_SIGNATURE_SCHEMES
} from "../src/modules/omes-control/domain/worker-identity";
import { verifyWorkerEnvelope } from "../src/modules/omes-control/application/worker-envelope-guard";

// Fixed key: seed = bytes 0..31.
const seed = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const privateKey = createPrivateKey({
  key: Buffer.concat([
    Buffer.from("302e020100300506032b657004220420", "hex"),
    seed
  ]),
  format: "der",
  type: "pkcs8"
});
const publicKeyPem = createPublicKey(privateKey)
  .export({ type: "spki", format: "pem" })
  .toString();
const RAW_PUBLIC_KEY_B64 = "A6EHv/POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg=";

const TENANT = "11111111-1111-4111-8111-111111111111";
const input = {
  method: "post",
  path: "/api/v1/omes/worker/poll",
  tenantId: TENANT,
  serverId: "srv-1",
  workerId: "worker_abc",
  timestamp: "2026-12-01T00:00:00Z",
  nonce: "nonce_0123456789abcdef",
  rawBody: '{"a":1}'
};
const BODY_HASH =
  "015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862";

function sign(data: string): string {
  return cryptoSign(null, Buffer.from(data, "utf8"), privateKey).toString(
    "base64"
  );
}

describe("PIN: omes-worker-legacy (the form in force before ADR-0177)", () => {
  const expected = [
    "POST",
    "/api/v1/omes/worker/poll",
    TENANT,
    "srv-1",
    "worker_abc",
    "2026-12-01T00:00:00Z",
    "nonce_0123456789abcdef",
    BODY_HASH
  ].join("\n");

  test("eight lines, no version line, no trailing newline", () => {
    expect(buildCanonicalEnvelope(input)).toBe(expected);
    expect(sha(input.rawBody)).toBe(BODY_HASH);
  });

  test("golden signature", () => {
    expect(sign(expected)).toBe(
      "ryM5BPN8mxd2TGr1KcN7HVbnaR+HM1Fyk80lspJi034MVunBOg3mT70XCAur/xVNJof1ji8kO4orvvadNAizBA=="
    );
  });
});

describe("PIN: omes-worker-sig-v1 (producer OMES-WORKER-SIG-V1)", () => {
  const expected = [
    "OMES-WORKER-SIG-V1",
    "POST",
    "/api/v1/omes/worker/poll",
    BODY_HASH,
    "nonce_0123456789abcdef",
    "2026-12-01T00:00:00Z"
  ].join("\n");

  test("six lines: version, METHOD, path, body hash, nonce, timestamp", () => {
    expect(buildCanonicalEnvelopeV1(input)).toBe(expected);
  });

  test("golden signature verifies with the stored PEM", () => {
    const golden =
      "dJG4MsgEEY7DNKef3y6x4vYD1wAM6zuaOpOFxghDZfabVHi02uiupDYXGPNWZAciqmdLuidjpFqr7Z8UNZyhBw==";
    expect(sign(expected)).toBe(golden);
    expect(verifyEd25519Signature(publicKeyPem, expected, golden)).toBe(true);
  });

  test("refuses a line break in any component, like the producer's signer", () => {
    for (const field of ["method", "path", "nonce", "timestamp"] as const) {
      expect(() =>
        buildCanonicalEnvelopeV1({ ...input, [field]: "a\nb" })
      ).toThrow();
      expect(() =>
        buildCanonicalEnvelopeV1({ ...input, [field]: "a\rb" })
      ).toThrow();
    }
  });
});

describe("PIN: omes-worker-sig-v2 (v1 framing + explicit tenant/server/worker)", () => {
  const expected = [
    "OMES-WORKER-SIG-V2",
    "POST",
    "/api/v1/omes/worker/poll",
    TENANT,
    "srv-1",
    "worker_abc",
    BODY_HASH,
    "nonce_0123456789abcdef",
    "2026-12-01T00:00:00Z"
  ].join("\n");

  test("nine lines in the documented order", () => {
    expect(buildCanonicalEnvelopeV2(input)).toBe(expected);
  });

  test("golden signature", () => {
    expect(sign(expected)).toBe(
      "LZKxmGhE3/p5VbS8PJVcEY7do5DnbT4N/hoPkbFRjG77stA5k53bSNtBGsdg4MqdRXWiDd2Jvg3GBKPSC3PWCQ=="
    );
  });

  test("tenant, server and worker are signed: changing any one changes the string", () => {
    const base = buildCanonicalEnvelopeV2(input);
    expect(
      buildCanonicalEnvelopeV2({
        ...input,
        tenantId: "22222222-2222-4222-8222-222222222222"
      })
    ).not.toBe(base);
    expect(buildCanonicalEnvelopeV2({ ...input, serverId: "srv-2" })).not.toBe(
      base
    );
    expect(
      buildCanonicalEnvelopeV2({ ...input, workerId: "worker_xyz" })
    ).not.toBe(base);
  });

  test("a signature never verifies across schemes (distinct version lines / framing)", () => {
    const v1Sig = sign(buildCanonicalEnvelopeV1(input));
    const v2Sig = sign(buildCanonicalEnvelopeV2(input));
    const legacySig = sign(buildCanonicalEnvelope(input));

    for (const [sig, owner] of [
      [v1Sig, "v1"],
      [v2Sig, "v2"],
      [legacySig, "legacy"]
    ] as const) {
      const builders = {
        v1: buildCanonicalEnvelopeV1(input),
        v2: buildCanonicalEnvelopeV2(input),
        legacy: buildCanonicalEnvelope(input)
      };
      for (const [name, canonical] of Object.entries(builders)) {
        expect(verifyEd25519Signature(publicKeyPem, canonical, sig)).toBe(
          name === owner
        );
      }
    }
  });
});

describe("PIN: enrollment proof of possession (OMES-WORKER-ENROLL-V1, #1657 LOW-3)", () => {
  const message = buildEnrollmentProofMessage({
    challenge: "chal_0123456789abcdef",
    tenantId: TENANT,
    serverId: "srv-1",
    publicKey: RAW_PUBLIC_KEY_B64
  });

  test("five lines: version, challenge, tenant, server, key", () => {
    expect(message).toBe(
      [
        "OMES-WORKER-ENROLL-V1",
        "chal_0123456789abcdef",
        TENANT,
        "srv-1",
        RAW_PUBLIC_KEY_B64
      ].join("\n")
    );
  });

  test("golden signature, and it does not verify over a different context", () => {
    const golden =
      "xWh+xb5Kj/VUPbtsVpuFDLT2L+OR60ykQNzEyHs6xVSsQU1lo7NBftm3sglDKYyjsbYdZuERBqwvF/5vXScgDQ==";
    expect(sign(message)).toBe(golden);
    expect(verifyEd25519Signature(publicKeyPem, message, golden)).toBe(true);
    for (const other of [
      { tenantId: "22222222-2222-4222-8222-222222222222" },
      { serverId: "srv-2" },
      { challenge: "chal_ffffffffffffffff" }
    ]) {
      expect(
        verifyEd25519Signature(
          publicKeyPem,
          buildEnrollmentProofMessage({
            challenge: "chal_0123456789abcdef",
            tenantId: TENANT,
            serverId: "srv-1",
            publicKey: RAW_PUBLIC_KEY_B64,
            ...other
          }),
          golden
        )
      ).toBe(false);
    }
    // The raw challenge alone (the pre-ADR-0177 proof) is not a valid proof.
    expect(
      verifyEd25519Signature(publicKeyPem, "chal_0123456789abcdef", golden)
    ).toBe(false);
  });

  test("a line break in a component is refused", () => {
    expect(() =>
      buildEnrollmentProofMessage({
        challenge: "c\nx",
        tenantId: TENANT,
        serverId: "srv-1",
        publicKey: RAW_PUBLIC_KEY_B64
      })
    ).toThrow();
  });

  test("rawEd25519KeyToSpkiPem converts the producer encoding and refuses anything else", () => {
    expect(rawEd25519KeyToSpkiPem(RAW_PUBLIC_KEY_B64)).toBe(publicKeyPem);
    for (const bad of [
      publicKeyPem, // a PEM is not the producer encoding
      RAW_PUBLIC_KEY_B64.slice(0, -1), // short
      RAW_PUBLIC_KEY_B64.replace("=", "A"), // not padded
      `${RAW_PUBLIC_KEY_B64}\n`,
      "A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg=", // URL alphabet
      "A".repeat(43) + "B=", // non-canonical trailing bits
      undefined,
      42
    ]) {
      expect(rawEd25519KeyToSpkiPem(bad)).toBeNull();
    }
  });
});

describe("#1657 LOW-1: the body hash covers the RECEIVED BYTES", () => {
  test("two byte strings that decode to the same text hash differently", () => {
    const plain = new TextEncoder().encode('{"a":1}');
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...plain]);

    // The old reader (`new TextDecoder().decode`) dropped the BOM, so both
    // decoded to the same string and the hash could not tell them apart.
    expect(new TextDecoder().decode(withBom)).toBe(
      new TextDecoder().decode(plain)
    );

    for (const build of [
      buildCanonicalEnvelope,
      buildCanonicalEnvelopeV1,
      buildCanonicalEnvelopeV2
    ]) {
      expect(build({ ...input, rawBody: withBom })).not.toBe(
        build({ ...input, rawBody: plain })
      );
    }
  });

  test("bytes that are not valid UTF-8 hash differently from their U+FFFD rendering", () => {
    const invalid = new Uint8Array([0x7b, 0xff, 0x7d]);
    const rendered = new TextDecoder().decode(invalid); // "{�}"
    expect(buildCanonicalEnvelopeV1({ ...input, rawBody: invalid })).not.toBe(
      buildCanonicalEnvelopeV1({ ...input, rawBody: rendered })
    );
  });

  test("a string body is hashed as its UTF-8 bytes (identical to passing the bytes)", () => {
    const text = '{"naïve":"日本"}';
    expect(buildCanonicalEnvelopeV1({ ...input, rawBody: text })).toBe(
      buildCanonicalEnvelopeV1({
        ...input,
        rawBody: new TextEncoder().encode(text)
      })
    );
  });

  test("decodeStrictUtf8 refuses invalid UTF-8 and keeps a BOM", () => {
    expect(decodeStrictUtf8(new Uint8Array([0x7b, 0xff, 0x7d]))).toBeNull();
    expect(decodeStrictUtf8(new Uint8Array([0xc3, 0x28]))).toBeNull();
    expect(decodeStrictUtf8(new Uint8Array([0xef, 0xbb, 0xbf, 0x7b]))).toBe(
      "﻿{"
    );
    expect(decodeStrictUtf8(new TextEncoder().encode("ok"))).toBe("ok");
  });
});

describe("#1657 INFO-2: strict parsing", () => {
  test("decodeCanonicalSignature accepts only canonical base64 of 64 bytes", () => {
    const good = sign("x");
    expect(decodeCanonicalSignature(good)?.length).toBe(64);

    const noPadding = good.replace(/=+$/, "");
    const urlAlphabet = good.replace(/\+/g, "-").replace(/\//g, "_");
    // Same 64 bytes, but the last base64 digit carries non-zero spare bits.
    const nonCanonical = `${good.slice(0, 85)}${good[85] === "A" ? "B" : "A"}==`;

    for (const bad of [
      "",
      noPadding,
      ` ${good}`,
      `${good}\n`,
      good.slice(0, 40) + "\n" + good.slice(40),
      nonCanonical,
      Buffer.alloc(63).toString("base64"),
      Buffer.alloc(65).toString("base64"),
      undefined,
      null,
      7
    ]) {
      expect(decodeCanonicalSignature(bad)).toBeNull();
    }
    // The URL alphabet only matters when the signature actually uses '-'/'_'.
    if (urlAlphabet !== good) {
      expect(decodeCanonicalSignature(urlAlphabet)).toBeNull();
    }
  });

  test("a non-canonical signature is refused even when it would verify after lenient decoding", () => {
    const data = "payload";
    const good = sign(data);
    const nonCanonical = `${good.slice(0, 85)}${good[85] === "A" ? "B" : "A"}==`;
    // Buffer.from is lenient and would decode both to the same 64 bytes.
    if (
      Buffer.from(nonCanonical, "base64").equals(Buffer.from(good, "base64"))
    ) {
      expect(verifyEd25519Signature(publicKeyPem, data, nonCanonical)).toBe(
        false
      );
    }
    expect(verifyEd25519Signature(publicKeyPem, data, `${good}\n`)).toBe(false);
  });

  test("strict-seconds accepts YYYY-MM-DDTHH:MM:SSZ only", () => {
    const ok = "2026-12-01T00:00:00Z";
    expect(parseEnvelopeTimestamp(ok, "strict-seconds")).toBe(Date.parse(ok));
    for (const bad of [
      "2026-12-01T00:00:00.000Z",
      "2026-12-01T00:00:00+00:00",
      "2026-12-01T00:00:00",
      "2026-12-01 00:00:00Z",
      "Tue, 01 Dec 2026 00:00:00 GMT",
      "2026-02-31T00:00:00Z",
      "2026-12-01T24:00:00Z",
      " 2026-12-01T00:00:00Z",
      "2026-12-01T00:00:00z",
      "1796083200000",
      "",
      undefined,
      1796083200
    ]) {
      expect(parseEnvelopeTimestamp(bad, "strict-seconds"), String(bad)).toBe(
        null
      );
    }
  });

  test("the legacy format still takes milliseconds (an enrolled worker must not break) but not RFC 1123 or offsets", () => {
    const now = new Date("2026-12-01T00:00:00Z");
    expect(checkEnvelopeFreshness(now.toISOString(), now).fresh).toBe(true);
    for (const bad of [
      "Tue, 01 Dec 2026 00:00:00 GMT",
      "2026-12-01T00:00:00+00:00",
      "2026-12-01T00:00:00"
    ]) {
      expect(checkEnvelopeFreshness(bad, now).fresh).toBe(false);
    }
  });
});

describe("scheme registry", () => {
  test("exactly the three schemes of ADR-0177 plus the legacy default", () => {
    expect([...WORKER_SIGNATURE_SCHEMES]).toEqual([
      "omes-worker-legacy",
      "omes-worker-sig-v1",
      "omes-worker-sig-v2"
    ]);
    expect(isWorkerSignatureScheme("omes-worker-sig-v1")).toBe(true);
    expect(isWorkerSignatureScheme("OMES-WORKER-SIG-V1")).toBe(false);
    expect(isWorkerSignatureScheme(undefined)).toBe(false);
  });

  test("sql/500 CHECK constraint lists exactly these values (drift)", () => {
    const sql = readFileSync(
      path.join(
        import.meta.dir,
        "..",
        "sql",
        "500_awcms_omes_enrollments_signature_scheme.sql"
      ),
      "utf8"
    );
    const listed = [...sql.matchAll(/'(omes-worker-[a-z0-9-]+)'/g)].map(
      (m) => m[1]
    );
    expect(new Set(listed)).toEqual(new Set(WORKER_SIGNATURE_SCHEMES));
  });
});

describe("ADR-0177 compensation (c): schema drift", () => {
  const contractsDir = path.join(
    import.meta.dir,
    "..",
    "src",
    "modules",
    "omes-control",
    "contracts"
  );
  // Every vendored worker REQUEST schema of every contract version, found by
  // glob so a newly vendored one cannot escape the check. The enrollment
  // request is excluded: it carries no worker_id yet and is not signed by a
  // request signature.
  const files = [
    ...new Bun.Glob("*/worker-*.request.schema.json").scanSync({
      cwd: contractsDir
    })
  ]
    .filter((f) => !f.includes("worker-enrollment"))
    .sort();

  test("the glob is not vacuous: the known worker request schemas are all found", () => {
    for (const known of ["poll", "result", "heartbeat"]) {
      expect(files).toContain(`v1/worker-${known}.request.schema.json`);
    }
  });

  // The identifiers the producer scheme does not sign must travel INSIDE the
  // signed body. Every vendored worker request schema must keep requiring all
  // three and stay closed, or the v1 binding silently disappears.
  for (const file of files) {
    test(`${file} requires tenant_id, server_id and worker_id and forbids extra properties`, () => {
      const schema = JSON.parse(
        readFileSync(path.join(contractsDir, file), "utf8")
      ) as {
        required: string[];
        additionalProperties: boolean;
        properties: Record<string, { pattern?: string }>;
      };
      for (const id of ["tenant_id", "server_id", "worker_id"]) {
        expect(schema.required).toContain(id);
        expect(schema.properties[id]).toBeDefined();
      }
      expect(schema.additionalProperties).toBe(false);
    });
  }

  test("the three AWCMS-owned projection envelopes are covered by the guard itself: a missing/invalid identifier fails before any database read, for every scheme", async () => {
    // `tx` throws if touched: the refusal must happen before the enrollment lookup.
    const tx = new Proxy(
      {},
      {
        get() {
          throw new Error("database touched");
        },
        apply() {
          throw new Error("database touched");
        }
      }
    ) as unknown as Bun.SQL;
    const headers = new Headers({
      "x-omes-signature": sign("x"),
      "x-omes-worker-id": "worker_abc",
      "x-omes-timestamp": "2026-12-01T00:00:00Z",
      "x-omes-nonce": "nonce_0123456789abcdef"
    });
    const base = {
      route: "ai-privacy-posture" as const,
      method: "POST",
      path: "/api/v1/omes/worker/ai-privacy-posture",
      rawBody: new Uint8Array(),
      headers,
      legacyTimestamp: "2026-12-01T00:00:00Z",
      legacyNonce: "nonce_0123456789abcdef"
    };
    const now = new Date("2026-12-01T00:00:00Z");

    for (const bad of [
      { tenantId: undefined, serverId: "srv-1", workerId: "worker_abc" },
      { tenantId: "not-a-uuid", serverId: "srv-1", workerId: "worker_abc" },
      { tenantId: TENANT, serverId: undefined, workerId: "worker_abc" },
      { tenantId: TENANT, serverId: "srv 1", workerId: "worker_abc" },
      { tenantId: TENANT, serverId: "srv-1", workerId: undefined },
      { tenantId: TENANT, serverId: "srv-1", workerId: "w\nx" },
      { tenantId: TENANT, serverId: "srv-1", workerId: 7 }
    ]) {
      expect(await verifyWorkerEnvelope(tx, { ...base, ...bad }, now)).toEqual({
        ok: false
      });
    }
  });
});

function sha(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
