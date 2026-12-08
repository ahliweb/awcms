/**
 * ADR-0186 section 6 (audit MEDIUM-2) — `checkSharedRateLimit`'s opt-in
 * `onBackendError: "local"`. The DEFAULT stays fail-OPEN (login relies on it,
 * ADR-0066); only a caller that asks falls back to the in-process counter.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import {
  checkSharedRateLimit,
  resetRateLimitForTests
} from "../src/lib/security/rate-limit";

const CONFIG = { maxAttempts: 3, windowMs: 60_000 };
const BROKEN = {
  send: async () => {
    throw new Error("redis unreachable");
  }
};
const GARBAGE = { send: async () => "not-a-number" };

describe("checkSharedRateLimit when the backend fails", () => {
  beforeEach(() => resetRateLimitForTests());

  test("the default is still fail-OPEN: every request is allowed", async () => {
    for (let index = 0; index < 10; index += 1) {
      expect(
        (
          await checkSharedRateLimit("k-default", CONFIG, 1000, {
            client: BROKEN
          })
        ).allowed
      ).toBe(true);
    }
  });

  test('"local" counts in-process: the request past the limit is refused', async () => {
    const results = [];

    for (let index = 0; index < 5; index += 1) {
      results.push(
        await checkSharedRateLimit("k-local", CONFIG, 1000, {
          client: BROKEN,
          onBackendError: "local"
        })
      );
    }

    expect(results.map((result) => result.allowed)).toEqual([
      true,
      true,
      true,
      false,
      false
    ]);
  });

  test('"local" also covers a reply that is not a counter', async () => {
    const results = [];

    for (let index = 0; index < 4; index += 1) {
      results.push(
        await checkSharedRateLimit("k-garbage", CONFIG, 1000, {
          client: GARBAGE,
          onBackendError: "local"
        })
      );
    }

    expect(results.map((result) => result.allowed)).toEqual([
      true,
      true,
      true,
      false
    ]);
  });

  test("a healthy backend is unaffected by the option", async () => {
    let count = 0;
    const healthy = {
      send: async (command: string) => (command === "INCR" ? ++count : "OK")
    };
    const results = [];

    for (let index = 0; index < 4; index += 1) {
      results.push(
        (
          await checkSharedRateLimit("k-ok", CONFIG, 1000, {
            client: healthy,
            onBackendError: "local",
            buildKey: (raw) => raw
          })
        ).allowed
      );
    }

    expect(results).toEqual([true, true, true, false]);
  });
});
