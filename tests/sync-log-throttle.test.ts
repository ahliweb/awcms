/**
 * The lines a caller can make the sync routes write stay bounded (ADR-0200
 * section 7): one per key per hour, a cap per hour on refusal lines, and a full
 * map that drops its oldest key instead of forgetting all of them.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";

import { resolveOrRegisterSyncNode } from "../src/modules/sync-storage/application/sync-auth";
import {
  logSyncThrottled,
  resetSyncLogThrottleForTests,
  SYNC_LOG_MAX_ENTRIES,
  SYNC_REFUSAL_LINES_PER_HOUR
} from "../src/modules/sync-storage/application/sync-log-throttle";
import { readLiveSyncNodeKeys } from "../src/modules/sync-storage/application/sync-node-auth";
import { resolveSyncNodeKeyRing } from "../src/modules/sync-storage/domain/sync-node-key-ring";
import type { KeyRing } from "../src/lib/security/field-encryption";

const HOUR = 3_600_000;
const T0 = 10 * HOUR;

let written: ReturnType<typeof spyOn>;

beforeEach(() => {
  resetSyncLogThrottleForTests();
  written = spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  written.mockRestore();
});

const lines = (event: string) =>
  written.mock.calls.filter((call: unknown[]) =>
    String(call[0]).includes(`"message":"${event}"`)
  ).length;

const refuse = (key: string, now: number) =>
  logSyncThrottled("warning", "t.refused", key, {}, { refusal: true, now });

describe("the sync log throttle", () => {
  test("writes one line per key per hour", () => {
    refuse("a", T0);
    refuse("a", T0 + HOUR - 1);
    expect(lines("t.refused")).toBe(1);
    refuse("a", T0 + HOUR);
    expect(lines("t.refused")).toBe(2);
  });

  test("caps the refusal lines of an hour and says so once", () => {
    for (let i = 0; i < SYNC_REFUSAL_LINES_PER_HOUR + 50; i += 1) {
      refuse(`node-${i}`, T0);
    }

    expect(lines("t.refused")).toBe(SYNC_REFUSAL_LINES_PER_HOUR);
    expect(lines("sync.refusal_lines_suppressed")).toBe(1);

    // A line that is no refusal is not held back by the cap.
    logSyncThrottled("error", "t.error", "k", {}, { now: T0 });
    expect(lines("t.error")).toBe(1);

    refuse("later", T0 + HOUR);
    expect(lines("t.refused")).toBe(SYNC_REFUSAL_LINES_PER_HOUR + 1);
  });

  test("a full map drops the oldest key and keeps the others", () => {
    const add = (i: number) =>
      logSyncThrottled("warning", "t.line", `k${i}`, {}, { now: T0 });

    for (let i = 0; i <= SYNC_LOG_MAX_ENTRIES; i += 1) add(i);

    const before = lines("t.line");

    add(SYNC_LOG_MAX_ENTRIES);
    add(1);
    expect(lines("t.line")).toBe(before);
    add(0);
    expect(lines("t.line")).toBe(before + 1);
  });

  test("a key that does not decrypt is logged once, not per request", async () => {
    const ring = resolveSyncNodeKeyRing({
      AWCMS_SYNC_NODE_ENCRYPTION_KEYS: `n1:${randomBytes(32).toString("base64")}`
    } as unknown as NodeJS.ProcessEnv) as KeyRing;
    const row = {
      key_id: randomUUID(),
      node_id: randomUUID(),
      ciphertext: "v2:not-a-ciphertext"
    };
    const tx = (async () => [row]) as unknown as Bun.SQL;

    for (let i = 0; i < 3; i += 1) {
      expect(await readLiveSyncNodeKeys(tx, "t", "n", ring)).toEqual([]);
    }

    expect(lines("sync.node_key_undecryptable")).toBe(1);
  });

  test("a refused registration is logged once, not per request", async () => {
    const tx = (async (strings: TemplateStringsArray) =>
      strings.join("").includes("count(*)")
        ? [{ waiting: 50 }]
        : []) as unknown as Bun.SQL;

    for (let i = 0; i < 3; i += 1) {
      expect(
        await resolveOrRegisterSyncNode(tx, "tenant", `forged-${i}`)
      ).toBeNull();
    }

    expect(lines("sync.node_registration_refused")).toBe(1);
  });
});
