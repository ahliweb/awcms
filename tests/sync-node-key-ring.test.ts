/**
 * The sync node key ring setting (ADR-0200 section 2): optional, strict when
 * present, and shared with no other ring or secret.
 */
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { syncNodeKeyRingProblems } from "../scripts/validate-env";
import {
  resolveSyncNodeKeyRing,
  syncNodeKeyFieldContext
} from "../src/modules/sync-storage/domain/sync-node-key-ring";
import {
  decryptFieldToString,
  encryptField
} from "../src/lib/security/field-encryption";

const NAME = "AWCMS_SYNC_NODE_ENCRYPTION_KEYS";
const newKey = () => randomBytes(32).toString("base64");

describe("sync node key ring", () => {
  test("unset is not a problem, and resolves to no ring", () => {
    expect(syncNodeKeyRingProblems({})).toEqual([]);
    expect(resolveSyncNodeKeyRing({}).ok).toBe(false);
  });

  test("a valid ring is accepted, first key first", () => {
    const env = { [NAME]: `n2:${newKey()},n1:${newKey()}` };
    const ring = resolveSyncNodeKeyRing(env);

    expect(syncNodeKeyRingProblems(env)).toEqual([]);
    expect(ring.ok && ring.keys.map((key) => key.id)).toEqual(["n2", "n1"]);
  });

  test("a short, placeholder or malformed ring is refused", () => {
    for (const value of [
      `n1:${randomBytes(16).toString("base64")}`,
      "n1:changeme",
      newKey()
    ]) {
      expect(syncNodeKeyRingProblems({ [NAME]: value })).toHaveLength(1);
    }
  });

  test("a key shared with another ring or secret is refused, without echoing it", () => {
    for (const other of [
      "AWCMS_SYNC_HMAC_SECRET",
      "HR_PAYOUT_ENCRYPTION_KEYS",
      "CHANNEL_SECRETS_ENCRYPTION_KEYS"
    ]) {
      const shared = newKey();
      const problems = syncNodeKeyRingProblems({
        [NAME]: `n1:${shared}`,
        [other]: other.endsWith("_KEYS") ? `k1:${shared}` : shared
      });

      expect(problems.some((problem) => problem.includes(other))).toBe(true);
      expect(problems.join(" ")).not.toContain(shared);
    }
  });
});

describe("what a stored sync node key is bound to", () => {
  test("only the same tenant, node and key decrypt it", () => {
    const ring = resolveSyncNodeKeyRing({ [NAME]: `n1:${newKey()}` });

    if (!ring.ok) {
      throw new Error(ring.reason);
    }

    const ids = ["tenant-1", "node-1", "key-1"] as const;
    const envelope = encryptField(
      "not-a-real-key",
      syncNodeKeyFieldContext(...ids),
      ring
    );

    expect(
      decryptFieldToString(envelope, syncNodeKeyFieldContext(...ids), ring)
    ).toBe("not-a-real-key");

    for (const [tenantId, nodeId, keyId] of [
      ["tenant-2", "node-1", "key-1"],
      ["tenant-1", "node-2", "key-1"],
      ["tenant-1", "node-1", "key-2"]
    ] as [string, string, string][]) {
      expect(() =>
        decryptFieldToString(
          envelope,
          syncNodeKeyFieldContext(tenantId, nodeId, keyId),
          ring
        )
      ).toThrow();
    }
  });
});
