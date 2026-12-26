/**
 * The pace of a public answer (`lib/security/paced-response.ts`): the caller
 * sees a multiple of one step, not the time the work took.
 */
import { describe, expect, test } from "bun:test";

import { pacedResponse } from "../src/lib/security/paced-response";

/** Runs `pacedResponse` on a clock that only moves when told to. */
async function answeredAt(workMs: number, stepMs: number): Promise<number> {
  let now = 1_000;
  await pacedResponse(
    stepMs,
    async () => {
      now += workMs;
    },
    { now: () => now, sleep: async (ms) => void (now += ms) }
  );

  return now - 1_000;
}

describe("pacedResponse", () => {
  test("work that takes less than one step is answered at one step", async () => {
    expect(await answeredAt(0, 500)).toBe(500);
    expect(await answeredAt(3, 500)).toBe(500);
    expect(await answeredAt(499, 500)).toBe(500);
  });

  test("slower work is answered at the next step, not when it finishes", async () => {
    expect(await answeredAt(501, 500)).toBe(1000);
    expect(await answeredAt(740, 500)).toBe(1000);
    expect(await answeredAt(1000, 500)).toBe(1000);
  });

  test("the result is passed on, and a failure is paced as well", async () => {
    const slept: number[] = [];
    const clock = {
      now: () => 0,
      sleep: async (ms: number) => void slept.push(ms)
    };

    expect(await pacedResponse(500, async () => "answer", clock)).toBe(
      "answer"
    );
    expect(
      pacedResponse(
        500,
        async () => {
          throw new Error("failed");
        },
        clock
      )
    ).rejects.toThrow("failed");
    await Bun.sleep(0);
    expect(slept).toEqual([500, 500]);
  });
});
