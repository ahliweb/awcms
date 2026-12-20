/**
 * Issue #2048, ADR-0192 — the contract the address pin rests on, against a real
 * TLS server.
 *
 * `ssrfSafeFetch` dials the validated IP and relies on `fetch` to verify the
 * server certificate against `tls.serverName` (the ORIGINAL host name), not
 * against the IP it dialled. The unit tests in `ssrf-pin-default.test.ts` stub
 * `fetch`, so they cannot see whether the runtime really does that. Bun 1.3.0
 * does not (every pinned call fails the certificate check against the IP);
 * Bun 1.4.0 and later do. This file fails on a runtime that does not, which is
 * why the minimum-supported CI cell runs it on the declared floor.
 *
 * The guard itself refuses loopback addresses, so the real `ssrfSafeFetch`
 * cannot be pointed at a local server, and its `fetch` call takes no `ca`.
 * The test therefore sends the guard's own pinned target (`pinnedTarget`, the
 * function the guard calls per hop) to a local TLS server, adding only `ca` so
 * the throwaway certificate is trusted.
 *
 * The certificate is generated at run time with `openssl` into a temporary
 * directory that is removed afterwards; no key material is committed. Where
 * `openssl` is missing the TLS tests skip, unless
 * `REQUIRE_SSRF_PIN_TLS_TEST=1` (set by the CI floor job), which turns a
 * missing `openssl` into a failure so the check cannot go quiet.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { pinnedTarget } from "../src/lib/auth/ssrf-guard";

const CERT_NAME = "pin.test";
const OPENSSL = Bun.which("openssl");
const REQUIRED = process.env.REQUIRE_SSRF_PIN_TLS_TEST === "1";

type TlsFixture = {
  dir: string;
  cert: string;
  server: ReturnType<typeof Bun.serve>;
};

let fixture: TlsFixture | null = null;

async function createFixture(openssl: string): Promise<TlsFixture> {
  const dir = await mkdtemp(path.join(tmpdir(), "awcms-ssrf-pin-tls-"));
  const keyFile = path.join(dir, "key.pem");
  const certFile = path.join(dir, "cert.pem");
  const generated = Bun.spawnSync([
    openssl,
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-keyout",
    keyFile,
    "-out",
    certFile,
    "-days",
    "2",
    "-subj",
    `/CN=${CERT_NAME}`,
    "-addext",
    `subjectAltName=DNS:${CERT_NAME}`
  ]);

  if (generated.exitCode !== 0) {
    throw new Error(
      `openssl could not create the test certificate: ${generated.stderr.toString().trim()}`
    );
  }

  const key = await readFile(keyFile, "utf8");
  const cert = await readFile(certFile, "utf8");
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { key, cert },
    fetch: (request) =>
      new Response(`host=${request.headers.get("host") ?? ""}`)
  });

  return { dir, cert, server };
}

beforeAll(async () => {
  if (OPENSSL) fixture = await createFixture(OPENSSL);
});

afterAll(async () => {
  fixture?.server.stop(true);
  if (fixture) await rm(fixture.dir, { recursive: true, force: true });
});

/** Sends the guard's pinned target for `https://<name>:<port>/probe` to the local server. */
async function sendPinned(name: string): Promise<Response> {
  const { server, cert } = fixture!;
  const target = pinnedTarget(
    `https://${name}:${server.port}/probe`,
    "127.0.0.1",
    undefined
  );

  return fetch(target.url, {
    headers: target.headers,
    tls: { serverName: target.serverName, ca: cert }
  } as RequestInit);
}

describe("the pinned target against a real TLS server", () => {
  test("openssl is available where the check is required", () => {
    if (REQUIRED) expect(OPENSSL).not.toBeNull();
  });

  test.skipIf(!OPENSSL)(
    "the certificate is verified against the original name, and Host stays the original authority",
    async () => {
      const response = await sendPinned(CERT_NAME);

      expect(response.status).toBe(200);
      expect(await response.text()).toBe(
        `host=${CERT_NAME}:${fixture!.server.port}`
      );
    }
  );

  test.skipIf(!OPENSSL)(
    "a different name fails certificate verification with ERR_TLS_CERT_ALTNAME_INVALID",
    async () => {
      let code: unknown;

      try {
        await sendPinned("other.test");
      } catch (error) {
        code = (error as { code?: unknown }).code;
      }

      expect(code).toBe("ERR_TLS_CERT_ALTNAME_INVALID");
    }
  );

  test.skipIf(!OPENSSL)(
    "dialling the IP without the server name does not pass verification",
    async () => {
      const { server, cert } = fixture!;
      let code: unknown;

      try {
        await fetch(`https://127.0.0.1:${server.port}/probe`, {
          tls: { ca: cert }
        } as RequestInit);
      } catch (error) {
        code = (error as { code?: unknown }).code;
      }

      expect(code).toBe("ERR_TLS_CERT_ALTNAME_INVALID");
    }
  );
});

describe("the declared runtime floor", () => {
  test("engines.bun is at least 1.4.0, the first release that honors tls.serverName", async () => {
    const pkg = JSON.parse(
      await readFile(path.join(import.meta.dir, "..", "package.json"), "utf8")
    ) as { engines?: { bun?: string } };
    const match = /^>=(\d+)\.(\d+)\.(\d+)$/.exec(pkg.engines?.bun ?? "");

    expect(match).not.toBeNull();
    const [major, minor] = [Number(match![1]), Number(match![2])];

    expect(major > 1 || (major === 1 && minor >= 4)).toBe(true);
  });
});
