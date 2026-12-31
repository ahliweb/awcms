/**
 * Ports for a fixture with one shared listener and one listener per worker,
 * used by the two-process coherence suites.
 */
import net from "node:net";

/** Linux gives ports from here up to outgoing connections by default. */
export const FIRST_EPHEMERAL_PORT = 32_768;

const LOWEST_BASE = 20_000;
const BASE_COUNT = 8_000;

/** Without `host` the check covers all addresses, like the shared listener. */
async function portFree(port: number, host?: string): Promise<boolean> {
  return await new Promise((resolve) => {
    const s = net
      .createServer()
      .once("error", () => resolve(false))
      .listen({ port, host }, () => s.close(() => resolve(true)));
  });
}

/** `base + 1` and `base + 2` are for the workers, `shared` is `base + 3`. */
export async function pickPorts(
  random: () => number = Math.random
): Promise<{ shared: number; base: number }> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    // Below the ephemeral range, so that no outgoing connection takes the port
    // between this check and the start of the worker.
    const base = LOWEST_BASE + Math.floor(random() * BASE_COUNT);
    const shared = base + 3;
    const free = await Promise.all([
      portFree(base + 1, "127.0.0.1"),
      portFree(base + 2, "127.0.0.1"),
      portFree(shared)
    ]);

    if (free.every(Boolean)) return { shared, base };
  }

  throw new Error("no free port range");
}

/** A worker that lost its port: `node:http` and `Bun.serve` say it differently. */
export function isPortTakenMessage(message: string): boolean {
  return /EADDRINUSE|Is port \d+ in use/i.test(message);
}
