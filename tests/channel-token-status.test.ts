/**
 * The operator status and the outcome metrics of the social token ingress
 * (ADR-0174 section 4, slice S4, Issue #1473), the parts that need no database:
 *
 *   - the days-to-expiry rule, on both sides of the 7-day warning and the
 *     14-day window, and the status the screen shows (days rounded UP, the
 *     warning at 7 or fewer, "Expired", nothing for a grant that is not live);
 *   - the labels, in both languages, and that only a warning or an ended grant
 *     tells a person what to DO;
 *   - the metric registry: three series, exact label keys, a provider that can
 *     only be one of the six social providers or `other`, outcomes that are the
 *     closed lists, and every one documented;
 *   - the recorders and the gauge: every provider and bucket is set (zeros
 *     included), the job-log line holds only non-empty cells;
 *   - both screens render the status and read the failure count in ONE
 *     statement per page, not per row.
 *
 * The statements themselves (the SQL buckets equal the rule, the counters from
 * a real run, the failure count) are in `tests/integration/`.
 */
import { readFileSync } from "node:fs";

import { afterEach, describe, expect, test } from "bun:test";

import { getTranslator } from "../src/lib/i18n";
import {
  channelRefreshFailuresLabel,
  channelTokenStatusLabel
} from "../src/lib/i18n/labels/channel-accounts";
import { createInMemoryMetricsPort } from "../src/lib/observability/in-memory-metrics-port";
import {
  METRIC_DEFINITIONS,
  recordCounter,
  recordGauge,
  resetMetricsPortForTests,
  setMetricsPort
} from "../src/lib/observability/metrics-port";
import { SOCIAL_TOKEN_PROVIDERS } from "../src/modules/channel-accounts/application/connection-directory";
import {
  TOKEN_EXCHANGE_OUTCOMES,
  TOKEN_REFRESH_OUTCOMES,
  formatTokenHealthLine,
  mergeExpiryCounts,
  recordTokenExchangeOutcome,
  recordTokenExpiryGauges,
  recordTokenExpiryProbeFailures,
  recordTokenRefreshOutcome,
  tokenProviderLabel,
  type TokenExpiryCounts
} from "../src/modules/channel-accounts/application/token-metrics";
import {
  SECONDS_PER_DAY,
  TOKEN_EXPIRY_BUCKETS,
  TOKEN_EXPIRY_WARNING_DAYS,
  TOKEN_EXPIRY_WINDOW_DAYS,
  tokenExpiryBucket,
  tokenExpiryStatus,
  type TokenExpiryBucket
} from "../src/modules/channel-accounts/domain/channel-token-status";

afterEach(() => resetMetricsPortForTests());

const counts = (
  entries: Record<string, Partial<Record<TokenExpiryBucket, number>>>
): TokenExpiryCounts =>
  new Map(
    Object.entries(entries).map(([provider, byBucket]) => [
      provider,
      new Map(Object.entries(byBucket) as [TokenExpiryBucket, number][])
    ])
  );

const NOW = new Date("2026-12-09T00:00:00.000Z");
const after = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
const DAY = SECONDS_PER_DAY;

describe("tokenExpiryBucket", () => {
  const bucket = (expiresAt: Date | null, grantState = "active") =>
    tokenExpiryBucket({ grantState, expiresAt, now: NOW });

  test("the two thresholds are the ADR's: 7 days to warn, 14 days the refresh window", () => {
    expect(TOKEN_EXPIRY_WARNING_DAYS).toBe(7);
    expect(TOKEN_EXPIRY_WINDOW_DAYS).toBe(14);
  });

  test("both edges are inclusive of the nearer bucket, and each is crossed by one second", () => {
    expect(bucket(after(7 * DAY))).toBe("within_7d");
    expect(bucket(after(7 * DAY + 1))).toBe("within_14d");
    expect(bucket(after(14 * DAY))).toBe("within_14d");
    expect(bucket(after(14 * DAY + 1))).toBe("later");
    expect(bucket(after(1))).toBe("within_7d");
    expect(bucket(after(0))).toBe("expired");
    expect(bucket(after(-1))).toBe("expired");
  });

  test("an ended grant is expired whatever its instant says; no expiry is its own bucket", () => {
    expect(bucket(after(30 * DAY), "expired")).toBe("expired");
    expect(bucket(null, "expired")).toBe("expired");
    expect(bucket(null)).toBe("no_expiry");
  });

  test("a grant that is not live has no bucket at all", () => {
    for (const state of ["pending", "revoked", "failed", "unknown"]) {
      expect(bucket(after(3 * DAY), state)).toBeNull();
    }
  });

  test("the buckets are exactly the closed list the gauge is labelled with", () => {
    expect([...TOKEN_EXPIRY_BUCKETS]).toEqual([
      "expired",
      "within_7d",
      "within_14d",
      "later",
      "no_expiry"
    ]);
  });
});

describe("tokenExpiryStatus", () => {
  const status = (expiresAt: Date | null, grantState = "active") =>
    tokenExpiryStatus({ grantState, expiresAt, now: NOW });

  test("whole days, rounded UP: three hours left is one day, never zero while it works", () => {
    expect(status(after(3 * 3600))).toEqual({ kind: "warning", days: 1 });
    expect(status(after(DAY + 1))).toEqual({ kind: "warning", days: 2 });
    expect(status(after(7 * DAY))).toEqual({ kind: "warning", days: 7 });
    expect(status(after(8 * DAY))).toEqual({ kind: "ok", days: 8 });
    expect(status(after(40 * DAY))).toEqual({ kind: "ok", days: 40 });
  });

  test("never says to authorize again to a person who cannot", () => {
    const tn = (one: string, many: string, count: number) =>
      count === 1 ? one : many;

    for (const status of [
      { kind: "warning", days: 2 },
      { kind: "expired" }
    ] as const) {
      const hint = channelTokenStatusLabel(
        (message: string) => message,
        tn,
        status,
        false
      )!.hint!;

      expect(hint).toContain("cannot authorize");
      expect(hint).not.toMatch(/Authorise the provider again/);
    }
  });

  test("expired, no expiry and not-live", () => {
    expect(status(after(-5))).toEqual({ kind: "expired" });
    expect(status(null, "expired")).toEqual({ kind: "expired" });
    expect(status(null)).toEqual({ kind: "no_expiry" });
    expect(status(after(DAY), "revoked")).toEqual({ kind: "none" });
  });
});

describe("the labels", () => {
  for (const locale of ["en", "id"] as const) {
    const { t, tn } = getTranslator(locale);
    const label = (state: Parameters<typeof channelTokenStatusLabel>[2]) =>
      channelTokenStatusLabel(t, tn, state);

    test(`${locale}: only a warning or an ended grant says what to do`, () => {
      expect(label({ kind: "none" })).toBeNull();
      expect(label({ kind: "no_expiry" })).toMatchObject({
        tone: null,
        hint: null
      });
      expect(label({ kind: "ok", days: 20 })).toMatchObject({
        tone: null,
        hint: null
      });
      expect(label({ kind: "warning", days: 3 })).toMatchObject({
        tone: "warning"
      });
      expect(label({ kind: "warning", days: 3 })!.hint).not.toBeNull();
      expect(label({ kind: "expired" })).toMatchObject({ tone: "danger" });
      expect(label({ kind: "expired" })!.hint).not.toBeNull();
    });

    test(`${locale}: a day count reads as a count, and failures only when there are some`, () => {
      expect(label({ kind: "ok", days: 20 })!.text).toContain("20");
      expect(label({ kind: "warning", days: 1 })!.text).toContain("1");
      expect(channelRefreshFailuresLabel(tn, 0)).toBeNull();
      expect(channelRefreshFailuresLabel(tn, 3)).toContain("3");
    });
  }

  test("English singular and plural differ; Indonesian has no plural", () => {
    const en = getTranslator("en");

    expect(
      channelTokenStatusLabel(en.t, en.tn, { kind: "ok", days: 1 })!.text
    ).toBe("1 day left");
    expect(
      channelTokenStatusLabel(en.t, en.tn, { kind: "ok", days: 2 })!.text
    ).toBe("2 days left");
  });
});

describe("the metric registry", () => {
  const defined = (name: keyof typeof METRIC_DEFINITIONS) =>
    METRIC_DEFINITIONS[name];

  test("the probe-failure counter has NO label at all", () => {
    expect([
      ...defined("channel_token_expiry_probe_failures_total").allowedLabelKeys
    ]).toEqual([]);
    expect(defined("channel_token_expiry_probe_failures_total").type).toBe(
      "counter"
    );
  });

  test("three series with EXACT label keys: provider and a closed enum, nothing else", () => {
    expect([
      ...defined("channel_token_refresh_total").allowedLabelKeys
    ]).toEqual(["provider", "outcome"]);
    expect([
      ...defined("channel_token_exchange_total").allowedLabelKeys
    ]).toEqual(["provider", "outcome"]);
    expect([...defined("channel_token_connections").allowedLabelKeys]).toEqual([
      "provider",
      "expiryBucket"
    ]);
    expect(defined("channel_token_refresh_total").type).toBe("counter");
    expect(defined("channel_token_exchange_total").type).toBe("counter");
    expect(defined("channel_token_connections").type).toBe("gauge");
  });

  test("the declared cardinality is true: providers x outcomes, and a stated privacy note", () => {
    const providers = SOCIAL_TOKEN_PROVIDERS.length;

    expect(providers).toBe(6);
    // Six providers plus `other`, times the closed outcome lists.
    expect((providers + 1) * TOKEN_REFRESH_OUTCOMES.length).toBe(49);
    expect((providers + 1) * TOKEN_EXCHANGE_OUTCOMES.length).toBe(35);
    expect(providers * TOKEN_EXPIRY_BUCKETS.length).toBe(30);
    expect(defined("channel_token_refresh_total").approxCardinality).toContain(
      "49"
    );
    expect(defined("channel_token_exchange_total").approxCardinality).toContain(
      "35"
    );
    expect(defined("channel_token_connections").approxCardinality).toContain(
      "30"
    );

    for (const name of [
      "channel_token_refresh_total",
      "channel_token_exchange_total",
      "channel_token_connections"
    ] as const) {
      expect(defined(name).privacyNote).toContain("never a tenant id");
    }
  });

  test("every series is documented in both languages", () => {
    for (const file of [
      "docs/awcms/observability-metrics.md",
      "docs/awcms/observability-metrics.id.md"
    ]) {
      const text = readFileSync(file, "utf8");

      for (const name of [
        "channel_token_refresh_total",
        "channel_token_exchange_total",
        "channel_token_connections",
        "channel_token_expiry_probe_failures_total"
      ]) {
        expect(text).toContain(name);
      }
    }
  });
});

describe("the recorders", () => {
  test("a provider outside the social set can never mint a series", () => {
    expect(tokenProviderLabel("facebook")).toBe("facebook");

    for (const provider of [
      "tenant-0f3a",
      "whatsapp_cloud",
      "",
      "facebook ",
      "FACEBOOK"
    ]) {
      expect(tokenProviderLabel(provider)).toBe("other");
    }

    const port = createInMemoryMetricsPort();

    setMetricsPort(port);
    recordTokenRefreshOutcome("tenant-0f3a", "refreshed");
    recordTokenExchangeOutcome("whatsapp_cloud", "failed");

    expect(port.getSnapshot().counters).toEqual({
      "channel_token_refresh_total{outcome=refreshed,provider=other}": 1,
      "channel_token_exchange_total{outcome=failed,provider=other}": 1
    });
  });

  test("a count of zero records nothing; a larger count adds that many", () => {
    const port = createInMemoryMetricsPort();

    setMetricsPort(port);
    recordTokenExchangeOutcome("facebook", "derived", 0);
    recordTokenExchangeOutcome("facebook", "derived", 3);

    expect(port.getSnapshot().counters).toEqual({
      "channel_token_exchange_total{outcome=derived,provider=facebook}": 3
    });
  });

  test("a label key the registry does not declare never reaches the adapter", () => {
    const port = createInMemoryMetricsPort();

    setMetricsPort(port);
    // A tenant id or a failure code passed as a label by a future call-site bug
    // is dropped by the port's own filter, on every one of the three series.
    recordCounter("channel_token_refresh_total", {
      provider: "youtube",
      outcome: "refreshed",
      tenantId: "0f3a0000-0000-4000-8000-000000000001",
      code: "INVALID_GRANT"
    });
    recordGauge("channel_token_connections", 1, {
      provider: "youtube",
      expiryBucket: "later",
      connectionId: "0f3a0000-0000-4000-8000-000000000002"
    });

    expect(Object.keys(port.getSnapshot().counters)).toEqual([
      "channel_token_refresh_total{outcome=refreshed,provider=youtube}"
    ]);
    expect(Object.keys(port.getSnapshot().gauges)).toEqual([
      "channel_token_connections{expiryBucket=later,provider=youtube}"
    ]);
  });

  test("the gauge sets EVERY provider and bucket, zeros included, and a bucket that emptied reads 0", () => {
    const port = createInMemoryMetricsPort();

    setMetricsPort(port);

    recordTokenExpiryGauges(counts({ youtube: { within_7d: 2 } }));

    const gauges = port.getSnapshot().gauges;

    expect(Object.keys(gauges)).toHaveLength(30);
    expect(
      gauges[
        "channel_token_connections{expiryBucket=within_7d,provider=youtube}"
      ]
    ).toBe(2);

    recordTokenExpiryGauges(new Map());

    expect(
      port.getSnapshot().gauges[
        "channel_token_connections{expiryBucket=within_7d,provider=youtube}"
      ]
    ).toBe(0);
  });

  test("counts from several tenants are summed, not overwritten", () => {
    const total: TokenExpiryCounts = new Map();

    mergeExpiryCounts(total, counts({ youtube: { later: 1 } }));
    mergeExpiryCounts(
      total,
      counts({ youtube: { later: 2 }, facebook: { no_expiry: 1 } })
    );

    expect(Object.fromEntries(total.get("youtube")!)).toEqual({ later: 3 });
    expect(Object.fromEntries(total.get("facebook")!)).toEqual({
      no_expiry: 1
    });
  });

  test("a failed probe is counted without a label, zero counts nothing, and the line says unknown, never none", () => {
    const port = createInMemoryMetricsPort();

    setMetricsPort(port);
    recordTokenExpiryProbeFailures(0);
    expect(port.getSnapshot().counters).toEqual({});
    recordTokenExpiryProbeFailures(2);
    expect(port.getSnapshot().counters).toEqual({
      "channel_token_expiry_probe_failures_total{}": 2
    });
    expect(formatTokenHealthLine(new Map(), 1)).toBe(
      "expiry unknown (1 tenant not probed)"
    );
    expect(formatTokenHealthLine(counts({ youtube: { later: 4 } }), 3)).toBe(
      "expiry unknown (3 tenants not probed)"
    );
  });

  test("the job-log line lists only non-empty cells, in code order, and says none when empty", () => {
    expect(formatTokenHealthLine(new Map())).toBe("expiry none");
    expect(
      formatTokenHealthLine(
        counts({
          youtube: { later: 1, expired: 2 },
          facebook: { no_expiry: 4, within_7d: 0 }
        })
      )
    ).toBe("expiry facebook=no_expiry:4 youtube=expired:2,later:1");
  });
});

describe("both screens show the status, and read the failure count once per page", () => {
  const list = readFileSync("src/pages/admin/channel-accounts.astro", "utf8");
  const detail = readFileSync(
    "src/pages/admin/channel-accounts/[id].astro",
    "utf8"
  );

  test("the list reads the failure counts in one statement over the page's connections, not per row", () => {
    expect([...list.matchAll(/listConnectionRefreshFailures\(/g)]).toHaveLength(
      1
    );
    expect(list).not.toMatch(
      /(?:for\s*\(|\.map\(|\.forEach\()[^]{0,200}listConnectionRefreshFailures\(/
    );
    expect(list).toContain("tokenExpiryStatus(");
    expect(list).toContain('t("Token")');
  });

  test("the failure counts are asked ONLY about the connections the caller already sees", () => {
    const call = list.slice(
      list.indexOf("listConnectionRefreshFailures("),
      list.indexOf("listConnectionRefreshFailures(") + 200
    );

    // `connections` is what `filterVisibleConnections` kept; `listedConnections`
    // is the unfiltered page, and asking about it would read rows the caller
    // may not see.
    expect(call).toContain("connections.map((connection) => connection.id)");
    expect(call).not.toContain("listedConnections");
    expect(list).toMatch(
      /const connections = await filterVisibleConnections\(/
    );
  });

  test("the table's column count equals the empty row's colspan", () => {
    const head = list.slice(
      list.indexOf('id="channel-connections-table"'),
      list.indexOf("</thead>", list.indexOf('id="channel-connections-table"'))
    );

    expect([...head.matchAll(/<th scope="col"/g)]).toHaveLength(7);
    expect(list).toContain("colspan={7}");
  });

  test("the detail asks only about the connection the caller already sees", () => {
    expect(detail).toContain("access.connection === null");
    expect(detail).toContain(
      "listConnectionRefreshFailures(tx, ssr.tenantId, ["
    );
    expect(detail).toContain("tokenExpiryStatus(");
    expect(detail).toContain('id="channel-account-token-status"');
  });

  test("the refresh-failure count is not part of the API's ConnectionView", () => {
    const view = readFileSync(
      "src/modules/channel-accounts/application/connection-directory.ts",
      "utf8"
    );
    const type = view.slice(
      view.indexOf("export type ConnectionView = {"),
      view.indexOf("};", view.indexOf("export type ConnectionView = {"))
    );

    expect(type).not.toMatch(/refresh(Failure|Lease)/i);
  });
});
