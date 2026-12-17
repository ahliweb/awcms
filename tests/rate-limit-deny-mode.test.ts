import { beforeEach, describe, expect, test } from "bun:test";

import {
  checkSharedRateLimit,
  resetRateLimitForTests
} from "../src/lib/security/rate-limit";

const failing = {
  async send(): Promise<unknown> {
    throw new Error("down");
  }
};

beforeEach(() => resetRateLimitForTests());

describe("checkSharedRateLimit onBackendError", () => {
  const config = { maxAttempts: 1, windowMs: 60_000 };

  test("deny fails closed and says the backend, not the client, is the reason", async () => {
    let failures = 0;
    const result = await checkSharedRateLimit("k", config, 1, {
      client: failing,
      onBackendError: "deny",
      onBackendFailure: () => {
        failures += 1;
      }
    });
    expect(result).toEqual({
      allowed: false,
      retryAfterSec: 5,
      unavailable: true
    });
    expect(failures).toBe(1);
  });

  test("allow stays the default; local counts in-process", async () => {
    expect(
      (await checkSharedRateLimit("a", config, 1, { client: failing })).allowed
    ).toBe(true);
    expect(
      (
        await checkSharedRateLimit("b", config, 1, {
          client: failing,
          onBackendError: "local"
        })
      ).allowed
    ).toBe(true);
    const second = await checkSharedRateLimit("b", config, 2, {
      client: failing,
      onBackendError: "local"
    });
    expect(second.allowed).toBe(false);
    expect((second as { unavailable?: true }).unavailable).toBeUndefined();
  });

  test("no Redis configured is not a backend failure, even for deny", async () => {
    const result = await checkSharedRateLimit("c", config, 1, {
      client: null,
      onBackendError: "deny"
    });
    expect(result.allowed).toBe(true);
  });
});
