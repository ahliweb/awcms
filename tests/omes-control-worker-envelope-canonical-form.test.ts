/**
 * Pins the canonical form of the OMES worker request envelope AS IT IS TODAY
 * (Issue #1630, ADR-0177, option C accepted but not yet implemented). The ADR does not endorse
 * this form as the end state: the test fails when the form
 * DRIFTS, so that a change to the wire format is always a deliberate step
 * that rewrites these literals in the same PR as the ADR decision, never a
 * side effect of a refactor. Pure: no database.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  buildCanonicalEnvelope,
  checkEnvelopeFreshness,
  ENVELOPE_TIMESTAMP_WINDOW_MS,
  isWellFormedNonce,
  NONCE_RETENTION_MS,
  validateEd25519PublicKeyPem,
  verifyEd25519Signature
} from "../src/modules/omes-control/domain/worker-identity";

const INPUT = {
  method: "post",
  path: "/api/v1/omes/worker/poll",
  tenantId: "11111111-1111-4111-8111-111111111111",
  serverId: "srv-1",
  workerId: "worker_abc",
  timestamp: "2026-09-24T00:00:00Z",
  nonce: "nonce_abcdefghijklmnop",
  rawBody: '{"a":1}'
};

// sha256 of the exact bytes `{"a":1}`.
const BODY_SHA256 =
  "015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862";

const GOLDEN_CANONICAL = [
  "POST",
  "/api/v1/omes/worker/poll",
  "11111111-1111-4111-8111-111111111111",
  "srv-1",
  "worker_abc",
  "2026-09-24T00:00:00Z",
  "nonce_abcdefghijklmnop",
  BODY_SHA256
].join("\n");

// A fixed key (seed = 32 bytes of 0x07) and the deterministic Ed25519
// signature over GOLDEN_CANONICAL: a drift in the signed bytes, the
// algorithm or the key encoding turns the verification below red.
const GOLDEN_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA6kpsY+KcUgq+9VB7Ey7F+ZVHdq6+vnuSQh7qaRRG0iw=
-----END PUBLIC KEY-----
`;
const GOLDEN_RAW_PUBLIC_KEY_BASE64 =
  "6kpsY+KcUgq+9VB7Ey7F+ZVHdq6+vnuSQh7qaRRG0iw=";
const GOLDEN_SIGNATURE_BASE64 =
  "Liiy4/BGRjG6FXCFAIYMuv0Gcguk6rokjoDIxjalAhPW7Zti/qldTDNITx0wYuJ8/nan8c+a/h8PIfT3CwsQBQ==";

describe("OMES worker envelope: the canonical form in force today", () => {
  test("the signed string is exactly eight newline-joined fields in this order", () => {
    expect(buildCanonicalEnvelope(INPUT)).toBe(GOLDEN_CANONICAL);
  });

  test("no version prefix, no trailing newline, method upper-cased", () => {
    const canonical = buildCanonicalEnvelope(INPUT);
    expect(canonical.startsWith("POST\n")).toBe(true);
    expect(canonical.endsWith("\n")).toBe(false);
    expect(canonical.split("\n")).toHaveLength(8);
    expect(canonical).not.toContain("OMES-WORKER-SIG-V1");
  });

  test("each field occupies its own fixed position", () => {
    const probe = buildCanonicalEnvelope({
      method: "M",
      path: "P",
      tenantId: "T",
      serverId: "S",
      workerId: "W",
      timestamp: "TS",
      nonce: "N",
      rawBody: ""
    }).split("\n");
    expect(probe.slice(0, 7)).toEqual(["M", "P", "T", "S", "W", "TS", "N"]);
    expect(probe[7]).toBe(createHash("sha256").update("").digest("hex"));
  });

  test("the body is bound by lowercase-hex SHA-256 of its UTF-8 bytes, not re-serialised", () => {
    expect(buildCanonicalEnvelope(INPUT).split("\n")[7]).toBe(BODY_SHA256);
    // Whitespace is part of the bytes: a re-serialisation is a different body.
    expect(
      buildCanonicalEnvelope({ ...INPUT, rawBody: '{ "a": 1 }' }).split("\n")[7]
    ).not.toBe(BODY_SHA256);
  });

  test("the builder signs exactly the path it is given (routes pass a per-route constant, never the request URL)", () => {
    expect(
      buildCanonicalEnvelope({ ...INPUT, path: `${INPUT.path}?x=1` })
    ).not.toBe(GOLDEN_CANONICAL);
  });

  test("a fixed key's golden signature verifies over the golden string, and over nothing else", () => {
    expect(
      verifyEd25519Signature(
        GOLDEN_PUBLIC_KEY_PEM,
        GOLDEN_CANONICAL,
        GOLDEN_SIGNATURE_BASE64
      )
    ).toBe(true);
    expect(
      verifyEd25519Signature(
        GOLDEN_PUBLIC_KEY_PEM,
        `${GOLDEN_CANONICAL}\n`,
        GOLDEN_SIGNATURE_BASE64
      )
    ).toBe(false);
  });

  test("the public key is a PEM SPKI Ed25519 key; the raw base64 form is refused", () => {
    expect(validateEd25519PublicKeyPem(GOLDEN_PUBLIC_KEY_PEM).valid).toBe(true);
    expect(
      validateEd25519PublicKeyPem(GOLDEN_RAW_PUBLIC_KEY_BASE64).valid
    ).toBe(false);
    expect(
      verifyEd25519Signature(
        GOLDEN_RAW_PUBLIC_KEY_BASE64,
        GOLDEN_CANONICAL,
        GOLDEN_SIGNATURE_BASE64
      )
    ).toBe(false);
  });

  test("it is NOT the producer's OMES-WORKER-SIG-V1 string (the incompatibility ADR-0177 records)", () => {
    // Producer form per ahliweb/omes contracts/README.md: six fields, with a
    // version line first and without tenant/server/worker.
    const producer = [
      "OMES-WORKER-SIG-V1",
      "POST",
      INPUT.path,
      BODY_SHA256,
      INPUT.nonce,
      INPUT.timestamp
    ].join("\n");
    expect(producer).not.toBe(buildCanonicalEnvelope(INPUT));
    expect(
      verifyEd25519Signature(
        GOLDEN_PUBLIC_KEY_PEM,
        producer,
        GOLDEN_SIGNATURE_BASE64
      )
    ).toBe(false);
  });

  test("freshness window, nonce retention and nonce shape are pinned", () => {
    expect(ENVELOPE_TIMESTAMP_WINDOW_MS).toBe(300_000);
    expect(NONCE_RETENTION_MS).toBe(900_000);
    expect(NONCE_RETENTION_MS).toBeGreaterThanOrEqual(
      2 * ENVELOPE_TIMESTAMP_WINDOW_MS
    );
    expect(isWellFormedNonce("a".repeat(15))).toBe(false);
    expect(isWellFormedNonce("a".repeat(16))).toBe(true);
    expect(isWellFormedNonce("a".repeat(128))).toBe(true);
    expect(isWellFormedNonce("a".repeat(129))).toBe(false);
    expect(isWellFormedNonce("nonce with space....")).toBe(false);
    const now = new Date("2026-09-24T00:00:00Z");
    expect(checkEnvelopeFreshness("2026-09-24T00:05:00Z", now).fresh).toBe(
      true
    );
    expect(checkEnvelopeFreshness("2026-09-24T00:05:01Z", now).fresh).toBe(
      false
    );
  });

  test("every worker route hands its headers to the envelope guard, which reads the legacy signature from X-Omes-Worker-Signature", () => {
    // Since #1630/#1662 (ADR-0177 option C) the scheme is pinned per
    // enrollment: a route no longer reads a signature header itself, it passes
    // the request headers to the ADR-0063 chokepoint, which reads the legacy
    // header for a legacy enrollment and the V1 header for a V1 one.
    const dir = join(import.meta.dir, "../src/pages/api/v1/omes/worker");
    for (const route of [
      "poll",
      "result",
      "heartbeat",
      "ai-privacy-posture",
      "hermes-orchestration-tree",
      "hermes-orchestration-event"
    ]) {
      const source = readFileSync(join(dir, `${route}.ts`), "utf8");
      expect(source).toContain("verifyWorkerEnvelope(");
      expect(source).toContain("headers: request.headers");
      expect(source).not.toMatch(
        /request\.headers\.get\("x-omes-(worker-)?signature"\)/
      );
    }

    const guard = readFileSync(
      join(
        import.meta.dir,
        "../src/modules/omes-control/application/worker-envelope-guard.ts"
      ),
      "utf8"
    );
    const identity = readFileSync(
      join(
        import.meta.dir,
        "../src/modules/omes-control/domain/worker-identity.ts"
      ),
      "utf8"
    );
    expect(guard).toContain("input.headers.get(WORKER_HEADER.legacySignature)");
    expect(identity).toContain('legacySignature: "x-omes-worker-signature"');
  });
});
