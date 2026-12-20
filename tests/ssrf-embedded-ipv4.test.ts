/**
 * Issue #2110: the IPv6 block list must refuse the local-use NAT64 prefix
 * (RFC 8215, 64:ff9b:1::/48) outright (the embedded IPv4 position depends on
 * the operator's prefix length and cannot be decoded reliably), and must decode
 * the IPv4 address embedded by 6to4 (RFC 3056, 2002::/16) and Teredo (RFC 4380,
 * 2001::/32) and apply the IPv4 block list to it. A public address embedded by
 * 6to4/Teredo keeps its previous (allowed) treatment.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";

import {
  isBlockedAddress,
  isBlockedIpv6,
  ssrfSafeFetch,
  validateOutboundUrl
} from "../src/lib/auth/ssrf-guard";

const hex = (n: number): string => n.toString(16);

function v4Octets(ip: string): number[] {
  return ip.split(".").map(Number);
}

function sixToFour(ip: string, suffix = "1"): string {
  const [a, b, c, d] = v4Octets(ip) as [number, number, number, number];
  return `2002:${hex((a << 8) | b)}:${hex((c << 8) | d)}::${suffix}`;
}

/** Teredo: server v4 in the clear, client v4 XOR 0xffff in the last two groups. */
function teredo(server: string, client: string): string {
  const [s1, s2, s3, s4] = v4Octets(server) as [number, number, number, number];
  const [c1, c2, c3, c4] = v4Octets(client) as [number, number, number, number];
  return `2001:0:${hex((s1 << 8) | s2)}:${hex((s3 << 8) | s4)}:8000:63bf:${hex(
    ((c1 << 8) | c2) ^ 0xffff
  )}:${hex(((c3 << 8) | c4) ^ 0xffff)}`;
}

const BLOCKED_V4 = [
  "10.0.0.5",
  "127.0.0.1",
  "169.254.169.254", // cloud metadata
  "192.168.1.1",
  "172.16.0.1",
  "100.64.0.1",
  "0.0.0.0",
  "192.0.2.1", // TEST-NET-1: pins the third octet
  "192.88.99.1" // 6to4 relay anycast: pins the third octet
];

/** Differs from a blocked range only in the third octet (192.0.2.0/24). */
const PUBLIC_THIRD_OCTET = "192.0.3.1";

describe("SSRF - local NAT64 64:ff9b:1::/48 (RFC 8215), blocked outright", () => {
  test("refuses operator layouts of an embedded private/metadata IPv4", () => {
    for (const ip of [
      "64:ff9b:1:a00:0:500::", // /48 layout, 10.0.0.5
      "64:ff9b:1:a9fe:a9:fe00::", // /48 layout, metadata
      "64:ff9b:1:808::a9fe:a9fe", // /96 layout, metadata
      "64:ff9b:1:808:a9:fea9:fe00:0", // /56 layout, metadata
      "64:ff9b:1:8a9:fe:a9fe::", // /64 layout, metadata
      "64:ff9b:1:5db8:d8:2200:a9fe:a9fe", // /32 layout, metadata in the tail
      "64:ff9b:1::10.0.0.5" // dotted tail
    ]) {
      expect(isBlockedIpv6(ip)).toBe(true);
      expect(isBlockedAddress(ip)).toBe(true);
    }
  });

  test("refuses the whole /48, including a public embedded IPv4 (deliberate over-block)", () => {
    expect(isBlockedIpv6("64:ff9b:1::808:808")).toBe(true); // 8.8.8.8, /96 layout
    expect(isBlockedIpv6("64:ff9b:1:808:8:800::")).toBe(true); // 8.8.8.8, /48 layout
    expect(isBlockedIpv6("64:ff9b:1:ffff:ffff:ffff:ffff:ffff")).toBe(true);
  });

  test("handles alternative textual forms", () => {
    expect(isBlockedIpv6("64:FF9B:1::808:808")).toBe(true);
    expect(isBlockedIpv6("0064:ff9b:0001:0000:0000:0000:0808:0808")).toBe(true);
    expect(isBlockedIpv6("64:ff9b:0001::1")).toBe(true);
  });

  test("the /48 boundary: neighbours keep their previous treatment", () => {
    expect(isBlockedIpv6("64:ff9b:2::808:808")).toBe(false);
    expect(isBlockedIpv6("64:ff9b:0:ffff::808:808")).toBe(false); // not in the /48
    expect(isBlockedIpv6("64:ff9a:1::808:808")).toBe(false);
  });

  test("the well-known 64:ff9b::/96 is still decoded", () => {
    expect(isBlockedIpv6("64:ff9b::10.0.0.5")).toBe(true);
    expect(isBlockedIpv6("64:ff9b::808:808")).toBe(false);
  });
});

describe("SSRF - 6to4 2002::/16 (RFC 3056)", () => {
  test("refuses an embedded private/loopback/metadata IPv4", () => {
    for (const v4 of BLOCKED_V4) {
      expect(isBlockedIpv6(sixToFour(v4))).toBe(true);
      expect(isBlockedAddress(sixToFour(v4, "dead:beef"))).toBe(true);
    }
  });

  test("keeps an embedded public IPv4 allowed", () => {
    expect(isBlockedIpv6(sixToFour("8.8.8.8"))).toBe(false);
    expect(isBlockedIpv6(sixToFour("93.184.216.34"))).toBe(false);
    expect(isBlockedIpv6(sixToFour(PUBLIC_THIRD_OCTET))).toBe(false);
  });

  test("handles alternative textual forms", () => {
    expect(isBlockedIpv6("2002:A00:5::1")).toBe(true); // upper case hex
    expect(isBlockedIpv6("2002:0a00:0005:0000:0000:0000:0000:0001")).toBe(true);
    expect(isBlockedIpv6("2002:a9fe:a9fe::")).toBe(true);
    expect(isBlockedIpv6("2002:7f00:1::")).toBe(true);
    expect(isBlockedIpv6("2002:a00:5:1:2:3:4.5.6.7")).toBe(true); // dotted tail
    expect(isBlockedIpv6("2002:808:808::")).toBe(false);
  });

  test("does not widen to neighbouring prefixes", () => {
    expect(isBlockedIpv6("2003:a00:5::1")).toBe(false);
    expect(isBlockedIpv6("2001:a00:5::1")).toBe(false);
  });
});

describe("SSRF - Teredo 2001::/32 (RFC 4380)", () => {
  test("refuses an embedded private/loopback/metadata client IPv4", () => {
    for (const v4 of BLOCKED_V4) {
      expect(isBlockedIpv6(teredo("65.54.227.120", v4))).toBe(true);
      expect(isBlockedAddress(teredo("65.54.227.120", v4))).toBe(true);
    }
  });

  test("refuses an embedded private server IPv4 even with a public client", () => {
    expect(isBlockedIpv6(teredo("10.0.0.5", "8.8.8.8"))).toBe(true);
    expect(isBlockedIpv6(teredo("169.254.169.254", "8.8.8.8"))).toBe(true);
  });

  test("keeps public server and client allowed", () => {
    expect(isBlockedIpv6(teredo("65.54.227.120", "8.8.8.8"))).toBe(false);
    expect(isBlockedIpv6(teredo("65.54.227.120", PUBLIC_THIRD_OCTET))).toBe(
      false
    );
    expect(isBlockedIpv6(teredo(PUBLIC_THIRD_OCTET, "8.8.8.8"))).toBe(false);
  });

  test("refuses a blocked server IPv4 that pins the third octet", () => {
    expect(isBlockedIpv6(teredo("192.0.2.1", "8.8.8.8"))).toBe(true);
    expect(isBlockedIpv6(teredo("192.88.99.1", "8.8.8.8"))).toBe(true);
  });

  test("handles alternative textual forms", () => {
    expect(isBlockedIpv6("2001:0:4136:E378:8000:63BF:F5FF:FFFA")).toBe(true);
    expect(isBlockedIpv6("2001:0000:4136:e378:8000:63bf:f5ff:fffa")).toBe(true);
    expect(isBlockedIpv6("2001:0:4136:e378:8000:63bf:245.255.255.250")).toBe(
      true
    ); // client 10.0.0.5 as a dotted tail
    expect(isBlockedIpv6("2001::a00:5:8000:63bf:3f57:fefd")).toBe(true); // server 10.0.0.5, compressed zero
    expect(isBlockedIpv6("2001:0:4136:e378:8000:63bf:f7f7:f7f7")).toBe(false);
  });

  test("does not widen to neighbouring prefixes", () => {
    // 2001:1::/32 and the ORCHID-style 2001:10::/28 are not Teredo.
    expect(isBlockedIpv6("2001:1:a00:5:8000:63bf:f5ff:fffa")).toBe(false);
    expect(isBlockedIpv6("2606:4700:4700::1111")).toBe(false);
  });

  test("documentation prefix 2001:db8::/32 stays blocked", () => {
    expect(isBlockedIpv6("2001:db8::1")).toBe(true);
  });
});

describe("SSRF - validateOutboundUrl with translation-prefix answers", () => {
  test("refuses a name resolving into a prefix that embeds a private IPv4", async () => {
    for (const answer of [
      "64:ff9b:1:808::a9fe:a9fe",
      sixToFour("169.254.169.254"),
      teredo("65.54.227.120", "127.0.0.1")
    ]) {
      const result = await validateOutboundUrl(
        "https://idp.example.com/.well-known/openid-configuration",
        {},
        async () => [answer]
      );
      expect(result.ok).toBe(false);
    }
  });

  test("refuses when any answer embeds a blocked IPv4", async () => {
    const result = await validateOutboundUrl(
      "https://idp.example.com/",
      {},
      async () => ["93.184.216.34", sixToFour("10.0.0.5")]
    );
    expect(result.ok).toBe(false);
  });

  test("allows a name resolving to a prefix that embeds a public IPv4", async () => {
    const result = await validateOutboundUrl(
      "https://idp.example.com/",
      {},
      async () => [sixToFour("93.184.216.34")]
    );
    expect(result.ok).toBe(true);
  });
});

describe("SSRF - ssrfSafeFetch never connects to a refused prefix", () => {
  afterEach(() => {
    spyOn(globalThis, "fetch").mockRestore();
  });

  for (const [label, answer] of [
    ["6to4", sixToFour("169.254.169.254")],
    ["Teredo", teredo("65.54.227.120", "10.0.0.5")],
    ["local NAT64", "64:ff9b:1:808::a9fe:a9fe"]
  ] as const) {
    test(`${label}: fetch is not called`, async () => {
      const fetchSpy = spyOn(globalThis, "fetch");
      const result = await ssrfSafeFetch("https://idp.example.com/jwks", {
        timeoutMs: 1000,
        maxResponseBytes: 1024,
        resolver: async () => [answer]
      });
      expect(result.ok).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  }
});
