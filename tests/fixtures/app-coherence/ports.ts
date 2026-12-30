/**
 * Ports for a fixture with one shared listener and one listener per worker,
 * used by the two-process coherence suites.
 */
import net from "node:net";

/** Linux gives ports from here up to outgoing connections by default. */
export const FIRST_EPHEMERAL_PORT = 32_768;

const LOWEST_BASE = 20_000;
const BASE_COUNT = 8_000;

async function portFree(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const s = net
      .createServer()
      .once("error", () => resolve(false))
      .listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

/** `base + 1` and `base + 2` are for the workers, `shared` is `base + 3`. */
export async function pickPorts(
  random: () => number = Math.random
): Promise<{ shared: number; base: number }> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    // Below the ephemeral range: a port that an outgoing connection holds
    // passes the check on 127.0.0.1, but the shared listener, which uses all
    // addresses, cannot have it.
    const base = LOWEST_BASE + Math.floor(random() * BASE_COUNT);
    const ports = [base, base + 1, base + 2, base + 3];

    if ((await Promise.all(ports.map(portFree))).every(Boolean)) {
      return { shared: base + 3, base };
    }
  }

  throw new Error("no free port range");
}

/** A worker that lost its port: `node:http` and `Bun.serve` say it differently. */
export function isPortTakenMessage(message: string): boolean {
  return /EADDRINUSE|Is port \d+ in use/i.test(message);
}
