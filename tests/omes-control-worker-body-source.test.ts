/**
 * #1657 LOW-1 / INFO-3 source pins for the worker routes (no database).
 *
 * Every worker route must read its body through `readWorkerRequestBody` (bytes
 * under the cap, strict UTF-8) and hand `verifyWorkerEnvelope` those BYTES plus
 * the request headers, so the signed body hash is over what was received and the
 * scheme-specific header names are resolved inside the guard. A route that
 * drifts back to `readCappedText`/`request.text()`, or passes decoded text to
 * the guard, would silently re-open the LOW-1 gap that no scheme-level test can
 * see.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";

const DIR = path.join(
  import.meta.dir,
  "..",
  "src",
  "pages",
  "api",
  "v1",
  "omes",
  "worker"
);
const SIGNED = [
  "poll",
  "result",
  "heartbeat",
  "ai-privacy-posture",
  "hermes-orchestration-tree",
  "hermes-orchestration-event"
];

function source(name: string): string {
  return readFileSync(path.join(DIR, `${name}.ts`), "utf8");
}

describe("worker routes read the received bytes (#1657 LOW-1)", () => {
  for (const name of [...SIGNED, "enroll"]) {
    test(`${name}.ts reads its body through readWorkerRequestBody only`, () => {
      const src = source(name);
      expect(src).toContain("await readWorkerRequestBody(request)");
      expect(src).not.toMatch(
        /readCappedText|readTextBody|request\.text\(|request\.json\(|request\.arrayBuffer\(/
      );
    });
  }

  for (const name of SIGNED) {
    test(`${name}.ts hands the guard bytes and headers, never decoded text or a route-picked signature`, () => {
      const src = source(name);
      const call = src.slice(src.indexOf("verifyWorkerEnvelope("));
      const args = call.slice(0, call.indexOf("now\n"));
      expect(args).toContain("rawBody: bodyRead.bytes");
      expect(args).toContain("headers: request.headers");
      expect(args).not.toContain("bodyRead.text");
      // The signature header is chosen by the stored scheme inside the guard.
      expect(args).not.toMatch(/get\("x-omes-(worker-)?signature"\)/i);
    });
  }

  test("poll.ts is the only route that cross-checks body and header nonce/timestamp", () => {
    for (const name of SIGNED) {
      expect(source(name).includes("bodyEnvelopeFields")).toBe(name === "poll");
    }
  });

  test("the reader decodes strictly (fatal, BOM kept) and hashes bytes", () => {
    const reader = readFileSync(
      path.join(
        import.meta.dir,
        "..",
        "src",
        "modules",
        "omes-control",
        "application",
        "worker-request-body.ts"
      ),
      "utf8"
    );
    expect(reader).toContain("readCappedBytes(");
    expect(reader).toContain("decodeStrictUtf8(");
    const domain = readFileSync(
      path.join(
        import.meta.dir,
        "..",
        "src",
        "modules",
        "omes-control",
        "domain",
        "worker-identity.ts"
      ),
      "utf8"
    );
    expect(domain).toContain(
      'new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })'
    );
  });
});
