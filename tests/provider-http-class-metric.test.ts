/**
 * Issue #1412 (remainder): provider_call_http_class_total separates a
 * provider outage (429/5xx) from our own faulty request (other 4xx), with a
 * closed four-value label and no raw status/tenant on any label.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { resetProviderCircuitBreakersForTests } from "../src/lib/database/circuit-breaker";
import { createInMemoryMetricsPort } from "../src/lib/observability/in-memory-metrics-port";
import {
  METRIC_DEFINITIONS,
  resetMetricsPortForTests,
  setMetricsPort
} from "../src/lib/observability/metrics-port";
import {
  classifyProviderHttpStatus,
  recordProviderHttpStatusClass
} from "../src/lib/observability/provider-http-class";
import { createTelegramBotProvider } from "../src/modules/telegram-delivery/infrastructure/telegram-bot-provider";

const TOKEN = "123456789:AAH_fake_token_value_for_tests_0123456789";

afterEach(() => {
  resetMetricsPortForTests();
  resetProviderCircuitBreakersForTests();
});

describe("classifyProviderHttpStatus", () => {
  test("closed four-value mapping; success and redirects are not counted", () => {
    expect(classifyProviderHttpStatus(200)).toBeNull();
    expect(classifyProviderHttpStatus(302)).toBeNull();
    expect(classifyProviderHttpStatus(429)).toBe("429");
    expect(classifyProviderHttpStatus(500)).toBe("5xx");
    expect(classifyProviderHttpStatus(503)).toBe("5xx");
    expect(classifyProviderHttpStatus(404)).toBe("4xx");
    expect(classifyProviderHttpStatus(0)).toBe("other");
    expect(classifyProviderHttpStatus(700)).toBe("other");
    expect(classifyProviderHttpStatus(Number.NaN)).toBe("other");
  });

  test("label keys are exactly provider + statusClass", () => {
    expect([
      ...METRIC_DEFINITIONS.provider_call_http_class_total.allowedLabelKeys
    ]).toEqual(["provider", "statusClass"]);
  });
});

describe("recordProviderHttpStatusClass", () => {
  test("a tenant-scoped breaker key is reduced to its family; 2xx emits nothing", () => {
    const port = createInMemoryMetricsPort();
    setMetricsPort(port);

    recordProviderHttpStatusClass("sso-oidc-token:tenant-x:okta", 503);
    recordProviderHttpStatusClass("sso-oidc-token:tenant-x:okta", 200);

    expect(port.getSnapshot().counters).toEqual({
      "provider_call_http_class_total{provider=sso-oidc-token,statusClass=5xx}": 1
    });
  });
});

describe("telegram provider emits the class", () => {
  test("a 502 and a 429 are counted (a 429 pauses the provider, so it goes last)", async () => {
    const port = createInMemoryMetricsPort();
    setMetricsPort(port);
    const statuses = [502, 429];
    const provider = createTelegramBotProvider({
      token: TOKEN,
      timeoutMs: 50,
      minSendIntervalMs: 0,
      retryAfterCapSeconds: 300,
      http: async () => {
        const status = statuses.shift() as number;

        return {
          ok: true,
          status,
          body: JSON.stringify(
            status === 200
              ? { ok: true, result: { message_id: 1 } }
              : { ok: false, description: "x", parameters: { retry_after: 1 } }
          )
        };
      },
      sleep: async () => {}
    });
    const send = { chatId: "777", text: "Hello" };

    await provider.send(send as never);
    await provider.send(send as never);

    const counters = port.getSnapshot().counters;

    expect(
      counters[
        "provider_call_http_class_total{provider=telegram-delivery,statusClass=429}"
      ]
    ).toBe(1);
    expect(
      counters[
        "provider_call_http_class_total{provider=telegram-delivery,statusClass=5xx}"
      ]
    ).toBe(1);
    expect(
      Object.keys(counters).filter((k) => k.includes("statusClass=2"))
    ).toEqual([]);
  });
});
