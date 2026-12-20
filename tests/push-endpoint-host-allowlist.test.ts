/**
 * Web Push endpoints are limited to known push service hosts, and the guarded
 * client pins the connection to the validated address and follows no redirect.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { ssrfSafeFetch } from "../src/lib/auth/ssrf-guard";
import { validateSubscriptionInput } from "../src/modules/push-delivery/domain/subscription-input";
import {
  DEFAULT_WEB_PUSH_HOST_SUFFIXES,
  isAllowedWebPushEndpoint,
  isAllowedWebPushHost,
  resolveWebPushHostSuffixes
} from "../src/modules/push-delivery/domain/web-push-service-hosts";
import type {
  PushMessage,
  PushTarget
} from "../src/modules/push-delivery/domain/push-provider-contract";
import { createWebPushProvider } from "../src/modules/push-delivery/infrastructure/web-push-provider";

const P256DH = Buffer.alloc(65, 7).toString("base64url");
const AUTH = Buffer.alloc(16, 9).toString("base64url");

function registration(endpoint: string) {
  return {
    transport: "web_push",
    endpoint,
    keys: { p256dh: P256DH, auth: AUTH }
  };
}

describe("isAllowedWebPushHost", () => {
  test.each([
    "fcm.googleapis.com",
    "updates.push.services.mozilla.com",
    "push.services.mozilla.com",
    "db5p.notify.windows.com",
    "web.push.apple.com",
    "FCM.GoogleAPIs.com",
    "fcm.googleapis.com."
  ])("admits %s", (host) => {
    expect(isAllowedWebPushHost(host)).toBe(true);
  });

  test.each([
    "evil.example",
    "googleapis.com",
    "storage.googleapis.com",
    "xfcm.googleapis.com",
    "fcm.googleapis.com.evil.example",
    "notify.windows.com.evil.example",
    "10.0.0.5",
    ""
  ])("refuses %s", (host) => {
    expect(isAllowedWebPushHost(host)).toBe(false);
  });
});

describe("resolveWebPushHostSuffixes", () => {
  test("defaults only when unset", () => {
    expect(resolveWebPushHostSuffixes({})).toEqual([
      ...DEFAULT_WEB_PUSH_HOST_SUFFIXES
    ]);
  });

  test("adds valid operator entries and ignores the rest", () => {
    const suffixes = resolveWebPushHostSuffixes({
      PUSH_WEB_PUSH_ALLOWED_HOST_SUFFIXES:
        " Push.Vendor.example , 10.0.0.1, *.evil.example, https://x.example, com, , push.vendor.example."
    } as NodeJS.ProcessEnv);

    expect(suffixes).toEqual([
      ...DEFAULT_WEB_PUSH_HOST_SUFFIXES,
      "push.vendor.example"
    ]);
  });
});

describe("isAllowedWebPushEndpoint", () => {
  test("needs https, no credentials and a listed host", () => {
    expect(isAllowedWebPushEndpoint("https://fcm.googleapis.com/wp/x")).toBe(
      true
    );
    expect(isAllowedWebPushEndpoint("http://fcm.googleapis.com/wp/x")).toBe(
      false
    );
    expect(
      isAllowedWebPushEndpoint("https://user:pw@fcm.googleapis.com/wp/x")
    ).toBe(false);
    expect(isAllowedWebPushEndpoint("not a url")).toBe(false);
    expect(isAllowedWebPushEndpoint("https://evil.example/wp/x")).toBe(false);
  });
});

describe("registration validation", () => {
  test("a public host that is not a push service is refused", () => {
    const result = validateSubscriptionInput(
      registration("https://evil.example/wpush/x")
    );

    expect(result.valid).toBe(false);
    if (result.valid) return;
    expect(result.errors.map((error) => error.field)).toContain("endpoint");
  });

  test("a known push service host is accepted", () => {
    expect(
      validateSubscriptionInput(
        registration("https://updates.push.services.mozilla.com/wpush/v2/a")
      ).valid
    ).toBe(true);
  });

  test("an operator-added host is accepted", () => {
    const env = {
      PUSH_WEB_PUSH_ALLOWED_HOST_SUFFIXES: "push.vendor.example"
    } as NodeJS.ProcessEnv;

    expect(
      validateSubscriptionInput(
        registration("https://gw.push.vendor.example/a"),
        env
      ).valid
    ).toBe(true);
    expect(
      validateSubscriptionInput(
        registration("https://gw.push.vendor.example/a")
      ).valid
    ).toBe(false);
  });

  test("an fcm token is not subject to the host list", () => {
    expect(
      validateSubscriptionInput({
        transport: "fcm",
        endpoint: "cXVpdGVhbG9uZ29wYXF1ZXRva2Vu:APA91bExample"
      }).valid
    ).toBe(true);
  });
});

describe("web push provider with the default client", () => {
  const message: PushMessage = {
    title: "t",
    body: "b",
    correlationId: "c"
  } as PushMessage;

  function target(endpoint: string): PushTarget {
    return {
      transport: "web_push",
      endpoint,
      endpointMasked: "masked",
      p256dhKey: P256DH,
      authSecret: AUTH
    } as PushTarget;
  }

  test("refuses an endpoint off the list without an HTTP call and non-retryably", async () => {
    let called = false;
    const provider = createWebPushProvider({
      vapid: {} as never,
      timeoutMs: 1000,
      http: async () => {
        called = true;
        return { ok: true, status: 201, body: "" };
      },
      allowedHostSuffixes: ["fcm.googleapis.com"]
    });

    const result = await provider.send(
      target("https://evil.example/wpush/x"),
      message
    );

    expect(called).toBe(false);
    expect(result).toMatchObject({ ok: false, retryable: false });
  });
});

describe("ssrfSafeFetch address pinning (the default since Issue #2048)", () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  type Seen = { url: string; headers: Record<string, string>; tls?: unknown };

  function stubFetch(seen: Seen[]) {
    globalThis.fetch = (async (
      url: string,
      init: { headers?: Record<string, string>; tls?: unknown }
    ) => {
      seen.push({
        url: String(url),
        headers: init.headers ?? {},
        tls: init.tls
      });
      return new Response("ok", { status: 201 });
    }) as unknown as typeof fetch;
  }

  const base = {
    timeoutMs: 1000,
    maxResponseBytes: 1024,
    method: "POST"
  } as const;

  test("connects to the validated address, keeping Host and the TLS name", async () => {
    const seen: Seen[] = [];
    stubFetch(seen);

    const result = await ssrfSafeFetch("https://push.example.org:8443/a?b=1", {
      ...base,
      headers: { host: "stale.example", "X-Keep": "1" },
      resolver: async () => ["2606:4700::1111", "93.184.216.34"]
    });

    expect(result.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://93.184.216.34:8443/a?b=1");
    expect(seen[0]!.headers).toEqual({
      "X-Keep": "1",
      Host: "push.example.org:8443"
    });
    expect(seen[0]!.tls).toEqual({ serverName: "push.example.org" });
  });

  test("brackets an IPv6 address", async () => {
    const seen: Seen[] = [];
    stubFetch(seen);

    await ssrfSafeFetch("https://push.example.org/a", {
      ...base,
      resolver: async () => ["2606:4700::1111"]
    });

    expect(seen[0]!.url).toBe("https://[2606:4700::1111]/a");
  });

  test("pins by default, and `pinResolvedAddress: false` opts out", async () => {
    const seen: Seen[] = [];
    stubFetch(seen);

    await ssrfSafeFetch("https://push.example.org/a", {
      ...base,
      resolver: async () => ["93.184.216.34"]
    });
    // Opt-out reason (test only): proves the opt-out still reaches the wire.
    await ssrfSafeFetch("https://push.example.org/a", {
      ...base,
      pinResolvedAddress: false,
      resolver: async () => ["93.184.216.34"]
    });

    expect(seen[0]!.url).toBe("https://93.184.216.34/a");
    expect(seen[0]!.tls).toEqual({ serverName: "push.example.org" });
    expect(seen[1]!.url).toBe("https://push.example.org/a");
    expect(seen[1]!.tls).toBeUndefined();
  });

  test("a blocked address is still refused before any connection", async () => {
    const seen: Seen[] = [];
    stubFetch(seen);

    const result = await ssrfSafeFetch("https://push.example.org/a", {
      ...base,
      resolver: async () => ["93.184.216.34", "10.0.0.5"]
    });

    expect(result).toEqual({ ok: false, reason: "blocked_address" });
    expect(seen).toHaveLength(0);
  });

  test("maxRedirects 0 treats a redirect as a refusal", async () => {
    globalThis.fetch = (async () =>
      new Response(null, {
        status: 307,
        headers: { location: "https://other.example/x" }
      })) as unknown as typeof fetch;

    const result = await ssrfSafeFetch("https://push.example.org/a", {
      ...base,
      maxRedirects: 0,
      resolver: async () => ["93.184.216.34"]
    });

    expect(result).toEqual({ ok: false, reason: "too_many_redirects" });
  });
});
