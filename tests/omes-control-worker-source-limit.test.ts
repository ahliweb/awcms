/**
 * The per-source ceiling in front of the OMES worker poll. It is charged before
 * the envelope is read, so a malformed body is enough to reach it, and it
 * counts one IPv6 /64 as one source.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { resetRateLimitForTests } from "../src/lib/security/rate-limit";
import { POST } from "../src/pages/api/v1/omes/worker/poll";

const LIMIT_PER_MINUTE = 600;

async function poll(clientAddress: string): Promise<number> {
  const response = await POST({
    request: new Request("https://example.test/api/v1/omes/worker/poll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not json"
    }),
    clientAddress
  } as unknown as Parameters<typeof POST>[0]);

  return response.status;
}

describe("OMES worker poll, per source", () => {
  beforeEach(() => resetRateLimitForTests());

  test("one IPv6 /64 shares the ceiling, another /64 has its own", async () => {
    for (let i = 1; i <= LIMIT_PER_MINUTE; i += 1) {
      expect(await poll(`2001:db8:b:1::${i.toString(16)}`)).toBe(200);
    }

    expect(await poll("2001:db8:b:1::ffff")).toBe(429);
    expect(await poll("2001:db8:b:2::1")).toBe(200);
  });
});
