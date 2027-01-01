/**
 * v3 sync signatures (ADR-0200 section 3). The expected values were computed
 * with `sha256sum` and `openssl dgst -sha256 -hmac`, not with the code under
 * test, so a change of the signed material fails here. A node author can use
 * them to check a signer. The key is a made-up string.
 */
import { describe, expect, test } from "bun:test";

import {
  buildSyncSignatureMaterialV3,
  computeSyncSignatureV2,
  computeSyncSignatureV3,
  verifySyncSignatureV3,
  type SyncSignatureV3Input
} from "../src/modules/sync-storage/domain/sync-hmac";

const KEY =
  "awcmsn_000102030405060708090a0b0c0d0e0f_test-vector-only-not-a-real-key-00000000000";

const BASE: SyncSignatureV3Input = {
  method: "POST",
  path: "/api/v1/sync/push",
  tenantId: "11111111-1111-4111-8111-111111111111",
  nodeCode: "node-jkt-01",
  keyId: "000102030405060708090a0b0c0d0e0f",
  timestamp: "2027-01-02T03:04:05Z",
  nonce: "nonce-0000000001",
  body: '{"batchId":"batch-1","events":[]}'
};

const VECTORS: readonly [string, SyncSignatureV3Input, string][] = [
  [
    "a push with a JSON body",
    BASE,
    "ad14a541d0527f409e07c0e922226b3491aa75ff61a51cea7b96fdf93477447d"
  ],
  [
    "a GET with an empty body",
    {
      ...BASE,
      method: "GET",
      path: "/api/v1/sync/status",
      nonce: "nonce_0000.000:2",
      body: ""
    },
    "815783b7070fafb20b1f455a30f9f54a09e020e566a299c4c8eeb31bf071d8bb"
  ],
  [
    "printable node code and non-ASCII body",
    {
      ...BASE,
      path: "/api/v1/sync/objects",
      nodeCode: "gudang: utama/1",
      timestamp: "2027-12-31T23:59:59Z",
      nonce: "nonce-0000000003",
      body: '{"note":"héllo ☃"}'
    },
    "656895b19bcdbc2cb58369ff94f7f99b3ae46ef14e7b73932abc6d19ca8bb972"
  ]
];

describe("sync signature v3", () => {
  for (const [name, input, signature] of VECTORS) {
    test(`matches the fixed vector: ${name}`, () => {
      expect(computeSyncSignatureV3(KEY, input)).toBe(signature);
      expect(verifySyncSignatureV3(KEY, input, signature)).toBe(true);
    });
  }

  test("signs the nine lines, with no line feed at the end", () => {
    expect(buildSyncSignatureMaterialV3(BASE)).toBe(
      [
        "AWCMS-SYNC-V3",
        "POST",
        "/api/v1/sync/push",
        BASE.tenantId,
        "node-jkt-01",
        BASE.keyId,
        BASE.timestamp,
        BASE.nonce,
        "35f95afe5d9d7774fdec6e13352b96f5e28b4fb7526b593b9445d7c5893bdb08"
      ].join("\n")
    );
  });

  test("hashes the body bytes as received", () => {
    const body = new TextEncoder().encode(BASE.body as string);

    expect(computeSyncSignatureV3(KEY, { ...BASE, body })).toBe(VECTORS[0]![2]);
  });

  test("a change of any signed field or of the key fails", () => {
    const signature = VECTORS[0]![2];
    const changes: Partial<SyncSignatureV3Input>[] = [
      { method: "PUT" },
      { path: "/api/v1/sync/pull" },
      { tenantId: "22222222-2222-4222-8222-222222222222" },
      { nodeCode: "node-jkt-02" },
      { keyId: "f".repeat(32) },
      { timestamp: "2027-01-02T03:04:06Z" },
      { nonce: "nonce-0000000009" },
      { body: `${BASE.body} ` }
    ];

    for (const change of changes) {
      expect(
        verifySyncSignatureV3(KEY, { ...BASE, ...change }, signature)
      ).toBe(false);
    }

    expect(verifySyncSignatureV3(`${KEY}x`, BASE, signature)).toBe(false);
    expect(verifySyncSignatureV3("", BASE, signature)).toBe(false);
    expect(verifySyncSignatureV3(KEY, BASE, signature.slice(2))).toBe(false);
    expect(verifySyncSignatureV3(KEY, BASE, "")).toBe(false);
    expect(verifySyncSignatureV3(KEY, BASE, signature.toUpperCase())).toBe(
      false
    );
  });

  test("refuses a key text that is not the key of the signed key id", () => {
    const random = KEY.slice(-43);

    for (const key of [
      "",
      random,
      `awcmsn_${"f".repeat(32)}_${random}`,
      KEY.slice(0, -1),
      `${KEY}0`,
      `${KEY.slice(0, -1)}+`
    ]) {
      expect(() => computeSyncSignatureV3(key, BASE)).toThrow();
      expect(verifySyncSignatureV3(key, BASE, VECTORS[0]![2])).toBe(false);
    }
  });

  test("a v2 signature is not a v3 signature", () => {
    const v2 = computeSyncSignatureV2(
      KEY,
      BASE.tenantId,
      BASE.nodeCode,
      BASE.timestamp,
      BASE.body as string
    );

    expect(verifySyncSignatureV3(KEY, BASE, v2)).toBe(false);
  });

  test("refuses a field that is not in its accepted shape", () => {
    const bad: Partial<SyncSignatureV3Input>[] = [
      { method: "post" },
      { method: "" },
      { method: "POST\nGET" },
      { path: "api/v1/sync/push" },
      { path: "/api/v1/sync/push?x=1" },
      { path: "/api/v1/sync/push#x" },
      { path: "/api/v1/sync/push\n" },
      { tenantId: "tenant-a" },
      { nodeCode: "" },
      { nodeCode: "a\nb" },
      { nodeCode: "a\rb" },
      { nodeCode: "gudang:é" },
      { nodeCode: "a\tb" },
      { keyId: "00010203-0405-0607-0809-0a0b0c0d0e0f" },
      { keyId: "F".repeat(32) },
      { timestamp: "2027-01-02T03:04:05.000Z" },
      { timestamp: "2027-01-02T03:04:05+00:00" },
      { nonce: "short" },
      { nonce: "n".repeat(129) },
      { nonce: "nonce 0000000001" },
      { nonce: "nonce-0000000001\n" }
    ];

    for (const change of bad) {
      const input = { ...BASE, ...change };

      expect(buildSyncSignatureMaterialV3(input)).toBeNull();
      expect(() => computeSyncSignatureV3(KEY, input)).toThrow();
      expect(verifySyncSignatureV3(KEY, input, "00".repeat(32))).toBe(false);
    }
  });
});
