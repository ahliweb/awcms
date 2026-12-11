/**
 * Issue #1987 — the Mailketing v1 adapter sends through `ssrfSafeFetch`: no
 * redirect is followed (the form body carries the API token), a response over
 * the cap is refused, the timeout aborts the connection, and a private or
 * loopback base URL is refused.
 *
 * Real sockets on loopback, reached through the guard's reviewed
 * `AUTH_SSO_ALLOW_INSECURE_HOSTS` escape hatch, the same seam
 * `oidc-ssrf.test.ts` uses.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import { resetProviderCircuitBreakersForTests } from "../src/lib/database/circuit-breaker";
import type { EmailMessage } from "../src/modules/email/domain/email-provider-contract";
import { createMailketingEmailProvider } from "../src/modules/email/infrastructure/mailketing-provider";

const MESSAGE: EmailMessage = {
  to: [{ address: "to@example.com" }],
  from: { address: "from@example.com" },
  subject: "Subject",
  textBody: "Body"
};

describe("Mailketing v1 guarded egress", () => {
  let target: ReturnType<typeof Bun.serve>;
  let redirector: ReturnType<typeof Bun.serve>;
  let targetHits = 0;
  let abortedByClient = false;
  let env: NodeJS.ProcessEnv;

  beforeAll(() => {
    target = Bun.serve({
      port: 0,
      async fetch(request) {
        targetHits += 1;
        const path = new URL(request.url).pathname;

        if (path === "/api/v1/send") {
          return Response.json({ status: "success", message_id: "m1" });
        }

        return new Response("unexpected", { status: 500 });
      }
    });

    redirector = Bun.serve({
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;

        if (path === "/redirect/api/v1/send") {
          return new Response(null, {
            status: 307,
            headers: {
              location: `http://127.0.0.1:${target.port}/api/v1/send`
            }
          });
        }

        if (path === "/big/api/v1/send") {
          return new Response("x".repeat(70_000));
        }

        if (path === "/slow/api/v1/send") {
          request.signal.addEventListener("abort", () => {
            abortedByClient = true;
          });
          await Bun.sleep(3_000);
          return Response.json({ status: "success" });
        }

        return new Response("not found", { status: 404 });
      }
    });

    env = {
      AUTH_SSO_ALLOW_INSECURE_HOSTS: `127.0.0.1:${target.port},127.0.0.1:${redirector.port}`
    } as NodeJS.ProcessEnv;
  });

  afterAll(() => {
    target.stop(true);
    redirector.stop(true);
  });

  beforeEach(() => {
    targetHits = 0;
    abortedByClient = false;
    resetProviderCircuitBreakersForTests();
  });

  function provider(baseUrl: string, timeoutMs = 2_000) {
    return createMailketingEmailProvider({
      apiToken: "token",
      baseUrl,
      timeoutMs,
      env
    });
  }

  test("a normal answer still works", async () => {
    const result = await provider(`http://127.0.0.1:${target.port}`).send(
      MESSAGE
    );

    expect(result).toEqual({ ok: true, providerMessageId: "m1" });
  });

  test("a redirect is refused and the target never sees the token", async () => {
    const result = await provider(
      `http://127.0.0.1:${redirector.port}/redirect`
    ).send(MESSAGE);

    expect(result).toMatchObject({ ok: false, retryable: true });
    expect(targetHits).toBe(0);
  });

  test("a response over the cap is refused", async () => {
    const result = await provider(
      `http://127.0.0.1:${redirector.port}/big`
    ).send(MESSAGE);

    expect(result).toMatchObject({ ok: false, retryable: true });
    expect(result).toMatchObject({
      error: expect.stringContaining("response_too_large")
    });
  });

  test("the timeout aborts the connection", async () => {
    const started = Date.now();
    const result = await provider(
      `http://127.0.0.1:${redirector.port}/slow`,
      200
    ).send(MESSAGE);

    expect(result).toMatchObject({ ok: false, retryable: true });
    expect(Date.now() - started).toBeLessThan(2_000);

    await Bun.sleep(100);
    expect(abortedByClient).toBe(true);
  });

  test("a loopback or private base URL is refused without a connection", async () => {
    const guarded = createMailketingEmailProvider({
      apiToken: "token",
      baseUrl: `https://127.0.0.1:${target.port}`,
      timeoutMs: 1_000,
      env: {} as NodeJS.ProcessEnv
    });

    expect(await guarded.send(MESSAGE)).toMatchObject({
      ok: false,
      error: expect.stringContaining("blocked_address")
    });
    expect(targetHits).toBe(0);

    const metadata = createMailketingEmailProvider({
      apiToken: "token",
      baseUrl: "https://169.254.169.254",
      timeoutMs: 1_000,
      env: {} as NodeJS.ProcessEnv
    });

    expect(await metadata.send(MESSAGE)).toMatchObject({
      ok: false,
      error: expect.stringContaining("blocked_address")
    });
  });

  test("the health check goes through the same guard", async () => {
    const health = await createMailketingEmailProvider({
      apiToken: "token",
      baseUrl: "https://10.0.0.5",
      timeoutMs: 1_000,
      env: {} as NodeJS.ProcessEnv
    }).healthCheck();

    expect(health).toMatchObject({
      ok: false,
      error: expect.stringContaining("blocked_address")
    });
  });
});
