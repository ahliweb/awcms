/**
 * Port choice of the two-process suites. A port from the ephemeral range made
 * a required CI job on `main` fail with `listen EADDRINUSE`, and the retry did
 * not know that message.
 */
import { describe, expect, test } from "bun:test";

import {
  FIRST_EPHEMERAL_PORT,
  isPortTakenMessage,
  pickPorts
} from "./fixtures/app-coherence/ports";

describe("ports of the two-process fixtures", () => {
  test.each([[0], [0.5], [0.999999]])(
    "stay below the ephemeral range when the random number is %d",
    async (start) => {
      let step = 0;
      // Moves on when a port of the first choice is taken on this machine.
      const random = () => Math.min(0.999999, Math.abs(start - step++ / 100));
      const { base, shared } = await pickPorts(random);

      expect(base).toBeGreaterThan(1024);
      expect(shared).toBe(base + 3);
      expect(shared).toBeLessThan(FIRST_EPHEMERAL_PORT);
    }
  );

  test.each([
    ["error: listen EADDRINUSE: address already in use :::43158", true],
    ["Failed to start server. Is port 43158 in use?", true],
    ["error: connect ECONNREFUSED 127.0.0.1:5432", false],
    ["process exited with code 1 before it was ready", false]
  ])("%s: a taken port? %p", (message, taken) => {
    expect(isPortTakenMessage(message)).toBe(taken);
  });
});
