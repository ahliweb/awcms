/**
 * Issue #2048 — `ssrfSafeFetch` connects to the address it validated BY DEFAULT.
 *
 * A caller that passes no `pinResolvedAddress` must get the pin: the socket goes
 * to the validated IP, `Host` keeps the original authority and TLS verifies the
 * certificate against the original name. Before the default flipped, every
 * caller except `push-delivery` let `fetch` resolve the name a second time after
 * validation, which is the DNS-rebinding window (validate a public answer, dial
 * a private one).
 *
 * No network: `globalThis.fetch` is a recording stub and every name resolves
 * through an injected `resolver`. The hosts are NOT on the insecure allow-list
 * and are not IP literals, because both of those are unpinned by construction.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { ssrfSafeFetch } from "../src/lib/auth/ssrf-guard";

type Seen = {
  url: string;
  headers: Record<string, string>;
  tls?: { serverName?: string };
};

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Records every request; each call consumes the next scripted response (200 when empty). */
function stubFetch(script: Array<{ status: number; location?: string }> = []) {
  const seen: Seen[] = [];

  globalThis.fetch = (async (
    url: string,
    init: { headers?: Record<string, string>; tls?: Seen["tls"] }
  ) => {
    seen.push({
      url: String(url),
      headers: init.headers ?? {},
      tls: init.tls
    });
    const step = script.shift() ?? { status: 200 };

    return new Response(step.status === 200 ? "ok" : null, {
      status: step.status,
      headers: step.location ? { location: step.location } : {}
    });
  }) as unknown as typeof fetch;

  return seen;
}

const base = { timeoutMs: 1000, maxResponseBytes: 1024 } as const;

describe("default pinning", () => {
  test("a caller that passes no option connects to the validated address", async () => {
    const seen = stubFetch();

    const result = await ssrfSafeFetch(
      "https://api.example.org:8443/v1/x?q=1",
      {
        ...base,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        resolver: async () => ["2606:4700::1111", "93.184.216.34"]
      }
    );

    expect(result.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://93.184.216.34:8443/v1/x?q=1");
    expect(seen[0]!.headers).toEqual({
      "Content-Type": "application/json",
      Host: "api.example.org:8443"
    });
    // Certificate verification and SNI stay on the original name.
    expect(seen[0]!.tls).toEqual({ serverName: "api.example.org" });
  });

  test("an IPv6-only host is dialled by its bracketed address", async () => {
    const seen = stubFetch();

    await ssrfSafeFetch("https://v6.example.org/a", {
      ...base,
      resolver: async () => ["2606:4700::1111"]
    });

    expect(seen[0]!.url).toBe("https://[2606:4700::1111]/a");
    expect(seen[0]!.headers).toEqual({ Host: "v6.example.org" });
    expect(seen[0]!.tls).toEqual({ serverName: "v6.example.org" });
  });

  test("a caller-supplied Host header never overrides the original authority", async () => {
    const seen = stubFetch();

    await ssrfSafeFetch("https://api.example.org/a", {
      ...base,
      headers: { HOST: "metadata.internal", "X-Keep": "1" },
      resolver: async () => ["93.184.216.34"]
    });

    expect(seen[0]!.headers).toEqual({
      "X-Keep": "1",
      Host: "api.example.org"
    });
  });

  test("an explicit `pinResolvedAddress: false` still reaches the wire by name", async () => {
    const seen = stubFetch();

    // Opt-out reason (test only): proves the escape hatch is honored.
    await ssrfSafeFetch("https://api.example.org/a", {
      ...base,
      pinResolvedAddress: false,
      resolver: async () => ["93.184.216.34"]
    });

    expect(seen[0]!.url).toBe("https://api.example.org/a");
    expect(seen[0]!.tls).toBeUndefined();
  });

  test("an IP-literal host and an allow-listed insecure host are fetched as given", async () => {
    const seen = stubFetch();
    const neverResolve = async () => {
      throw new Error("a literal or allow-listed host must not be resolved");
    };

    await ssrfSafeFetch("https://93.184.216.34/a", {
      ...base,
      resolver: neverResolve
    });
    await ssrfSafeFetch("http://fake-idp.test:9000/a", {
      ...base,
      env: { AUTH_SSO_ALLOW_INSECURE_HOSTS: "fake-idp.test:9000" },
      resolver: neverResolve
    });

    expect(seen.map((s) => s.url)).toEqual([
      "https://93.184.216.34/a",
      "http://fake-idp.test:9000/a"
    ]);
    expect(seen.every((s) => s.tls === undefined)).toBe(true);
  });
});

describe("DNS rebinding", () => {
  test("a resolver that turns private after validation cannot redirect the connection", async () => {
    const seen = stubFetch();
    let lookups = 0;
    // The attacker-controlled name: public for the guard's lookup, internal for
    // any later lookup (what an unpinned `fetch` would perform).
    const rebinding = async () => {
      lookups += 1;
      return lookups === 1 ? ["93.184.216.34"] : ["169.254.169.254"];
    };

    const result = await ssrfSafeFetch("https://rebind.example.org/token", {
      ...base,
      resolver: rebinding
    });

    expect(result.ok).toBe(true);
    // The guard resolved the name once, and the socket went to THAT answer.
    expect(lookups).toBe(1);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://93.184.216.34/token");
    expect(seen.map((s) => s.url).join(" ")).not.toContain("169.254");
    expect(seen.map((s) => s.url).join(" ")).not.toContain(
      "rebind.example.org"
    );
  });

  test("a name that answers privately at validation is refused before any connection", async () => {
    const seen = stubFetch();

    const result = await ssrfSafeFetch("https://rebind.example.org/token", {
      ...base,
      resolver: async () => ["93.184.216.34", "169.254.169.254"]
    });

    expect(result).toEqual({ ok: false, reason: "blocked_address" });
    expect(seen).toHaveLength(0);
  });
});

describe("redirects", () => {
  test("every hop is validated and pinned to ITS OWN address, name and certificate name", async () => {
    const seen = stubFetch([
      { status: 302, location: "https://cdn.example.net:9443/next" }
    ]);
    const answers: Record<string, string[]> = {
      "api.example.org": ["93.184.216.34"],
      "cdn.example.net": ["198.51.101.7"]
    };
    const resolved: string[] = [];

    const result = await ssrfSafeFetch("https://api.example.org/start", {
      ...base,
      headers: { Authorization: "Bearer secret", "X-Keep": "1" },
      resolver: async (host) => {
        resolved.push(host);
        return answers[host] ?? [];
      }
    });

    expect(result.ok).toBe(true);
    expect(resolved).toEqual(["api.example.org", "cdn.example.net"]);
    expect(seen.map((s) => s.url)).toEqual([
      "https://93.184.216.34/start",
      "https://198.51.101.7:9443/next"
    ]);
    expect(seen[0]!.headers).toEqual({
      Authorization: "Bearer secret",
      "X-Keep": "1",
      Host: "api.example.org"
    });
    // Cross-origin hop: the credential is dropped, the Host is the new origin's.
    expect(seen[1]!.headers).toEqual({
      "X-Keep": "1",
      Host: "cdn.example.net:9443"
    });
    expect(seen[0]!.tls).toEqual({ serverName: "api.example.org" });
    expect(seen[1]!.tls).toEqual({ serverName: "cdn.example.net" });
  });

  test("a redirect to a name that resolves privately is blocked and never dialled", async () => {
    const seen = stubFetch([
      { status: 302, location: "https://internal.example.net/admin" }
    ]);

    const result = await ssrfSafeFetch("https://api.example.org/start", {
      ...base,
      resolver: async (host) =>
        host === "api.example.org" ? ["93.184.216.34"] : ["10.0.0.5"]
    });

    expect(result).toEqual({ ok: false, reason: "blocked_address" });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://93.184.216.34/start");
  });

  test("a same-host redirect is re-resolved and pinned to the new answer, not the old one", async () => {
    const seen = stubFetch([{ status: 307, location: "/again" }]);
    let lookups = 0;

    await ssrfSafeFetch("https://api.example.org/start", {
      ...base,
      resolver: async () => {
        lookups += 1;
        return lookups === 1 ? ["93.184.216.34"] : ["93.184.216.99"];
      }
    });

    expect(seen.map((s) => s.url)).toEqual([
      "https://93.184.216.34/start",
      "https://93.184.216.99/again"
    ]);
  });
});
