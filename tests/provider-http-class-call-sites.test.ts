/**
 * Issue #1412 (remainder): provider_call_http_class_total wired at the call
 * sites that really see an HTTP status: object storage (sync-storage uploader),
 * SSO/OIDC (discovery, JWKS, token exchange) and Turnstile siteverify.
 *
 * Each site is driven against a LOCAL fake server. Contract per site:
 * 429 -> "429", 503 -> "5xx", 404 -> "4xx", 2xx -> nothing, network error ->
 * nothing (no status was seen; provider_call_total already counts it).
 *
 * MUTATION PROOF: remove any `recordProviderHttpStatusClass(...)` line at a
 * site below -> that site's tests go RED (counter snapshot is empty).
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test
} from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  exchangeAuthorizationCode,
  discoverOidcConfiguration,
  fetchProviderJwks,
  resetGenericOidcCachesForTests
} from "../src/lib/auth/generic-oidc-client";
import { resetProviderCircuitBreakersForTests } from "../src/lib/database/circuit-breaker";
import { createInMemoryMetricsPort } from "../src/lib/observability/in-memory-metrics-port";
import {
  resetMetricsPortForTests,
  setMetricsPort
} from "../src/lib/observability/metrics-port";
import { verifyTurnstileToken } from "../src/lib/security/turnstile";
import { createR2ObjectUploader } from "../src/modules/sync-storage/infrastructure/object-storage-uploader";

let status = 200;
let server: ReturnType<typeof Bun.serve>;
let base = "";
let port: ReturnType<typeof createInMemoryMetricsPort>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch() {
      return Response.json({ success: false }, { status });
    }
  });
  base = `127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
});

function arm(): void {
  port = createInMemoryMetricsPort();
  setMetricsPort(port);
  resetProviderCircuitBreakersForTests();
  resetGenericOidcCachesForTests();
}

afterEach(() => {
  resetMetricsPortForTests();
  resetProviderCircuitBreakersForTests();
  resetGenericOidcCachesForTests();
});

function httpClassCounters(): Record<string, number> {
  return Object.fromEntries(
    Object.entries(port.getSnapshot().counters).filter(([k]) =>
      k.startsWith("provider_call_http_class_total")
    )
  );
}

const series = (provider: string, cls: string): string =>
  `provider_call_http_class_total{provider=${provider},statusClass=${cls}}`;

const CASES: Array<[number, string]> = [
  [429, "429"],
  [503, "5xx"],
  [404, "4xx"]
];

describe("object storage uploader", () => {
  async function upload(): Promise<unknown> {
    const dir = await mkdtemp(path.join(tmpdir(), "awcms-1412-"));
    const prev = process.env.OBJECT_SYNC_LOCAL_ROOT_PATH;

    process.env.OBJECT_SYNC_LOCAL_ROOT_PATH = dir;

    try {
      await writeFile(path.join(dir, "f.bin"), "hello");
      const hasher = new Bun.CryptoHasher("sha256");

      hasher.update("hello");

      return await createR2ObjectUploader({
        accountId: "a",
        accessKeyId: "k",
        secretAccessKey: "s",
        bucket: "b",
        endpoint: `http://${base}`,
        timeoutMs: 2000
      })({
        objectKey: "k/1",
        localPath: "f.bin",
        checksumSha256: hasher.digest("hex"),
        tenantId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
      });
    } finally {
      if (prev === undefined) delete process.env.OBJECT_SYNC_LOCAL_ROOT_PATH;
      else process.env.OBJECT_SYNC_LOCAL_ROOT_PATH = prev;
      await rm(dir, { recursive: true, force: true });
    }
  }

  for (const [code, cls] of CASES) {
    test(`HTTP ${code} -> ${cls}, outcome unchanged`, async () => {
      arm();
      status = code;
      const result = (await upload()) as { ok: boolean; error?: string };

      expect(result.ok).toBe(false);
      expect(result.error).toBe(`Object storage responded with HTTP ${code}.`);
      expect(httpClassCounters()).toEqual({
        [series("object-storage", cls)]: 1
      });
    });
  }

  test("HTTP 200 emits nothing", async () => {
    arm();
    status = 200;
    expect(((await upload()) as { ok: boolean }).ok).toBe(true);
    expect(httpClassCounters()).toEqual({});
  });
});

describe("SSO/OIDC", () => {
  const env = {
    AUTH_SSO_ALLOW_INSECURE_HOSTS: "127.0.0.1"
  } as NodeJS.ProcessEnv;
  const tenant = "11111111-1111-4111-8111-111111111111";

  for (const [code, cls] of CASES) {
    test(`discovery ${code} -> ${cls}; no tenant/provider key in the label`, async () => {
      arm();
      status = code;
      const r = await discoverOidcConfiguration(
        tenant,
        "okta",
        `http://${base}`,
        env
      );

      expect(r.ok).toBe(false);
      expect(httpClassCounters()).toEqual({
        [series("sso-oidc-discovery", cls)]: 1
      });
    });

    test(`jwks ${code} -> ${cls}`, async () => {
      arm();
      status = code;
      const r = await fetchProviderJwks(
        tenant,
        "okta",
        `http://${base}/jwks`,
        env
      );

      expect(r.ok).toBe(false);
      expect(httpClassCounters()).toEqual({
        [series("sso-oidc-jwks", cls)]: 1
      });
    });

    test(`token exchange ${code} -> ${cls}, retryable verdict unchanged`, async () => {
      arm();
      status = code;
      const r = await exchangeAuthorizationCode({
        tenantId: tenant,
        providerKey: "okta",
        tokenEndpoint: `http://${base}/token`,
        code: "c",
        codeVerifier: "v",
        clientId: "id",
        clientSecret: "sec",
        redirectUri: "http://app.example.test/cb",
        env
      });

      expect(r).toEqual({ ok: false, retryable: code >= 500 });
      expect(httpClassCounters()).toEqual({
        [series("sso-oidc-token", cls)]: 1
      });
    });
  }

  test("network error (nothing listening) emits nothing", async () => {
    arm();
    const r = await exchangeAuthorizationCode({
      tenantId: tenant,
      providerKey: "okta",
      tokenEndpoint: "http://127.0.0.1:1/token",
      code: "c",
      codeVerifier: "v",
      clientId: "id",
      clientSecret: "sec",
      redirectUri: "http://app.example.test/cb",
      env: { AUTH_SSO_ALLOW_INSECURE_HOSTS: "127.0.0.1:1" } as NodeJS.ProcessEnv
    });

    expect(r).toEqual({ ok: false, retryable: true });
    expect(httpClassCounters()).toEqual({});
  });
});

describe("Turnstile siteverify", () => {
  const expectations = {
    action: "login",
    hostname: "app.example.test",
    maxTokenAgeSec: 300,
    now: new Date("2026-07-19T00:00:00.000Z")
  };
  const cfg = () => ({
    secretKey: `sk_${crypto.randomUUID()}`,
    verifyUrl: `http://${base}/siteverify`,
    timeoutMs: 1000
  });

  for (const [code, cls] of CASES) {
    test(`HTTP ${code} -> ${cls}`, async () => {
      arm();
      status = code;
      const r = await verifyTurnstileToken(
        `tok_${crypto.randomUUID()}`,
        cfg(),
        expectations
      );

      expect(r.ok).toBe(false);
      expect(httpClassCounters()).toEqual({ [series("turnstile", cls)]: 1 });
    });
  }

  test("HTTP 200 (even success:false) emits nothing; network error emits nothing", async () => {
    arm();
    status = 200;
    await verifyTurnstileToken(
      `tok_${crypto.randomUUID()}`,
      cfg(),
      expectations
    );
    await verifyTurnstileToken(
      `tok_${crypto.randomUUID()}`,
      { ...cfg(), verifyUrl: "http://127.0.0.1:1/siteverify" },
      expectations
    );
    expect(httpClassCounters()).toEqual({});
  });
});
