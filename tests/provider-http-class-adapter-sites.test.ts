/**
 * Issue #1412 (remainder, part 2): provider_call_http_class_total at the
 * outbound adapters that did not count a status class yet: Mailketing v1 and v2
 * (email), Meta Cloud / Fonnte / StarSender (whatsapp), the Telegram
 * engagement transport, and the social publishing dispatcher's per-request
 * HTTP wrapper. FCM and Web Push are in their own adapter test files.
 *
 * Contract per site (same as `provider-http-class-call-sites.test.ts`):
 * 429 -> "429", 503 -> "5xx", 404 -> "4xx", 2xx -> nothing, a network error ->
 * nothing (no status was seen; provider_call_total already counts it). The
 * `provider` label is the closed FAMILY: a tenant- or device-scoped breaker key
 * never reaches a label.
 *
 * MUTATION PROOF: delete any `recordProviderHttpStatusClass(...)` line at a
 * site below (or the `withStatusClassMetric` wrapper in the social dispatcher),
 * or the 429 branch of `classifyProviderHttpStatus` -> that site's 429 case
 * goes RED.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { resetProviderCircuitBreakersForTests } from "../src/lib/database/circuit-breaker";
import { createInMemoryMetricsPort } from "../src/lib/observability/in-memory-metrics-port";
import {
  METRIC_DEFINITIONS,
  resetMetricsPortForTests,
  setMetricsPort
} from "../src/lib/observability/metrics-port";
import type { EmailMessage } from "../src/modules/email/domain/email-provider-contract";
import { createMailketingEmailProvider } from "../src/modules/email/infrastructure/mailketing-provider";
import {
  createMailketingV2Provider,
  type MailketingV2TransportResult
} from "../src/modules/email/infrastructure/mailketing-v2-provider";
import { socialPublishBreakerKey } from "../src/modules/social-publishing/domain/social-publishing-constants";
import { withStatusClassMetric } from "../src/modules/social-publishing/infrastructure/social-token-http";
import { createBotApiTransport } from "../src/modules/telegram-engagement/infrastructure/bot-api-client";
import { whatsappSenderBreakerKey } from "../src/modules/whatsapp-delivery/domain/whatsapp-config";
import type { WhatsappSendRequest } from "../src/modules/whatsapp-delivery/domain/whatsapp-provider-contract";
import { createFonnteWhatsappProvider } from "../src/modules/whatsapp-delivery/infrastructure/fonnte-provider";
import { createMetaCloudWhatsappProvider } from "../src/modules/whatsapp-delivery/infrastructure/meta-cloud-provider";
import { createStarsenderWhatsappProvider } from "../src/modules/whatsapp-delivery/infrastructure/starsender-provider";
import type { WhatsappHttpClient } from "../src/modules/whatsapp-delivery/infrastructure/whatsapp-http-client";
import { DEVICE_KEY_A } from "./fixtures/starsender/contract-fixtures";

const NOW = new Date("2026-01-01T00:00:00Z");
const DEVICE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TENANT_LIKE_KEY = whatsappSenderBreakerKey(DEVICE);

let port: ReturnType<typeof createInMemoryMetricsPort>;

beforeEach(() => {
  port = createInMemoryMetricsPort();
  setMetricsPort(port);
  resetProviderCircuitBreakersForTests();
});

afterEach(() => {
  resetMetricsPortForTests();
  resetProviderCircuitBreakersForTests();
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

/** Runs `call(status)` for every class, then 2xx and a transport failure. */
function describeSite(
  name: string,
  provider: string,
  call: (status: number | "network") => Promise<unknown>
): void {
  describe(name, () => {
    for (const [code, cls] of CASES) {
      test(`HTTP ${code} -> ${cls}`, async () => {
        await call(code);
        expect(httpClassCounters()).toEqual({ [series(provider, cls)]: 1 });
      });
    }

    test("HTTP 200 emits nothing", async () => {
      await call(200);
      expect(httpClassCounters()).toEqual({});
    });

    test("a network failure emits nothing", async () => {
      await call("network");
      expect(httpClassCounters()).toEqual({});
    });
  });
}

const EMAIL: EmailMessage = {
  to: [{ address: "user@example.com" }],
  from: { address: "noreply@example.com" },
  subject: "Subject",
  textBody: "Body"
};

describe("Mailketing v1 (global fetch)", () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  describeSite("email-mailketing", "email-mailketing", async (status) => {
    globalThis.fetch = (async () => {
      if (status === "network") throw new Error("down");

      return new Response(JSON.stringify({ status: "success" }), { status });
    }) as unknown as typeof fetch;

    return createMailketingEmailProvider({
      apiToken: "token",
      baseUrl: "http://mailketing.invalid",
      timeoutMs: 1_000
    }).send(EMAIL);
  });
});

describeSite("Mailketing v2 (transport seam)", "email-mailketing", (status) =>
  createMailketingV2Provider({
    apiToken: "token",
    breakerKey: "email-mailketing:tenant-x",
    now: () => NOW,
    transport: async (): Promise<MailketingV2TransportResult> =>
      status === "network"
        ? { ok: false, reason: "network" }
        : {
            ok: true,
            status,
            retryAfter: null,
            body: JSON.stringify({ success: status === 200 })
          }
  }).send(EMAIL)
);

const WA_REQUEST: WhatsappSendRequest = {
  to: "+6281234567890",
  toMasked: "+*********7890",
  body: "Hello",
  templateKey: "system.notice",
  parameters: []
};

function waHttp(status: number | "network"): WhatsappHttpClient {
  return async () =>
    status === "network"
      ? { ok: false, reason: "network" }
      : { ok: true, status, body: "{}" };
}

describeSite("WhatsApp Meta Cloud", "whatsapp-delivery", (status) =>
  createMetaCloudWhatsappProvider({
    accessToken: "META-TOKEN",
    phoneNumberId: "123456789012",
    apiVersion: "v21.0",
    timeoutMs: 1000,
    http: waHttp(status),
    now: () => NOW
  }).send({ ...WA_REQUEST, serviceWindowOpen: true })
);

describeSite("WhatsApp Fonnte", "whatsapp-delivery", (status) =>
  createFonnteWhatsappProvider({
    token: "FONNTE-TOKEN",
    timeoutMs: 1000,
    http: waHttp(status),
    now: () => NOW
  }).send(WA_REQUEST)
);

describeSite(
  "WhatsApp StarSender (device-scoped breaker key -> family label)",
  "whatsapp-delivery",
  (status) =>
    createStarsenderWhatsappProvider({
      deviceKey: DEVICE_KEY_A,
      timeoutMs: 1000,
      breakerKey: TENANT_LIKE_KEY,
      http: waHttp(status),
      now: () => NOW
    })!.send(WA_REQUEST)
);

describeSite("Telegram engagement transport", "telegram-engagement", (status) =>
  createBotApiTransport((async () =>
    status === "network"
      ? { ok: false, reason: "request_failed" }
      : {
          ok: true,
          response: new Response(JSON.stringify({ ok: status === 200 }), {
            status
          })
        }) as unknown as Parameters<typeof createBotApiTransport>[0])(
    "123456789:AAH_fake_token_value_for_tests_0123456789",
    "sendMessage",
    { chat_id: 1, text: "x" },
    1000
  )
);

describeSite(
  "Social publishing per-request wrapper (account-scoped key -> family label)",
  "social_publishing",
  async (status) => {
    const http = withStatusClassMetric(
      async () =>
        status === "network"
          ? { ok: false, reason: "request_failed" }
          : { ok: true, response: new Response("{}", { status }) },
      socialPublishBreakerKey("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
    );

    return http("https://graph.facebook.com/x", { method: "POST" });
  }
);

describe("label contract", () => {
  test("only the two closed keys, never a raw status, tenant, device or URL", async () => {
    await createMetaCloudWhatsappProvider({
      accessToken: "META-TOKEN",
      phoneNumberId: "123456789012",
      apiVersion: "v21.0",
      timeoutMs: 1000,
      http: waHttp(503),
      now: () => NOW
    }).send({ ...WA_REQUEST, serviceWindowOpen: true });

    expect([
      ...METRIC_DEFINITIONS.provider_call_http_class_total.allowedLabelKeys
    ]).toEqual(["provider", "statusClass"]);

    for (const key of Object.keys(httpClassCounters())) {
      const labels = key.slice(key.indexOf("{") + 1, -1);
      const classes = labels
        .split(",")
        .find((l) => l.startsWith("statusClass="))!
        .split("=")[1];

      expect(["429", "5xx", "4xx", "other"]).toContain(classes!);
      expect(labels).not.toContain("503");
      expect(labels).not.toContain(DEVICE);
    }
  });
});
