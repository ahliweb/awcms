/**
 * Connection timeouts of the standalone server, and the drain of a one-process
 * boot. The behavior is measured here against a real `node:http` server under
 * the Bun in use, because a property that is set is not a limit that is applied.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";

import { RULES } from "../scripts/lib/env-rules";
import {
  applyServerTimeouts,
  resolveServerTimeouts,
  SERVER_TIMEOUT_SPECS
} from "../src/lib/server/server-timeouts";

const HEADERS = "APP_HEADERS_TIMEOUT_MS";
const REQUEST = "APP_REQUEST_TIMEOUT_MS";
const KEEP_ALIVE = "APP_KEEP_ALIVE_TIMEOUT_MS";

describe("resolveServerTimeouts", () => {
  test("has defaults that leave room for a 30 s request body allowance", () => {
    expect(resolveServerTimeouts({})).toEqual({
      headersTimeoutMs: 10_000,
      requestTimeoutMs: 120_000,
      keepAliveTimeoutMs: 5_000
    });
  });

  test("reads the environment", () => {
    expect(
      resolveServerTimeouts({
        [HEADERS]: "2000",
        [REQUEST]: "60000",
        [KEEP_ALIVE]: "95000"
      })
    ).toEqual({
      headersTimeoutMs: 2_000,
      requestTimeoutMs: 60_000,
      keepAliveTimeoutMs: 95_000
    });
  });

  test.each([
    [HEADERS, "0"],
    [HEADERS, "999"],
    [HEADERS, "12001"],
    [HEADERS, "abc"],
    [REQUEST, "0"],
    [REQUEST, "44999"],
    [REQUEST, "600001"],
    [KEEP_ALIVE, "999"],
    [KEEP_ALIVE, "600001"],
    [KEEP_ALIVE, "1.5"]
  ])("refuses %s=%s instead of falling back", (name, value) => {
    expect(() => resolveServerTimeouts({ [name]: value })).toThrow(name);
  });
});

test("config:validate and the boot agree on the bounds", () => {
  for (const spec of Object.values(SERVER_TIMEOUT_SPECS)) {
    expect(RULES.find((rule) => rule.name === spec.env)).toMatchObject({
      type: "int",
      min: spec.min,
      max: spec.max
    });
  }
});

describe("applyServerTimeouts against node:http under Bun", () => {
  /** How long the server keeps a connection that sends `bytes` and stops. */
  async function heldFor(bytes: string): Promise<number> {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => res.end("ok"));
    });
    applyServerTimeouts(server, {
      headersTimeoutMs: 1_000,
      requestTimeoutMs: 2_000,
      keepAliveTimeoutMs: 1_000
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );

    try {
      const { port } = server.address() as AddressInfo;
      const start = Date.now();

      await new Promise<void>((resolve) => {
        const socket = net.connect(port, "127.0.0.1", () => {
          socket.write(bytes);
        });
        socket.on("data", () => {});
        socket.on("error", () => {});
        socket.on("close", () => resolve());
      });

      return Date.now() - start;
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  test("an incomplete header, a stalled body and an idle connection are closed", async () => {
    const [header, body, idle] = await Promise.all([
      heldFor("GET / HTTP/1.1\r\nHost: x\r\n"),
      heldFor("POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 9\r\n\r\na"),
      heldFor("GET / HTTP/1.1\r\nHost: x\r\n\r\n")
    ]);

    expect(header).toBeLessThan(4_000);
    expect(body).toBeLessThan(5_000);
    expect(idle).toBeLessThan(4_000);
  }, 20_000);
});

test("a response outlives the request and keep-alive timeouts while it is silent", async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    res.write("first;");
    // Longer than both timeouts, as an event stream between heartbeats.
    setTimeout(() => res.end("last"), 4_000);
  });
  applyServerTimeouts(server, {
    headersTimeoutMs: 1_000,
    requestTimeoutMs: 2_000,
    keepAliveTimeoutMs: 1_000
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const { port } = server.address() as AddressInfo;
    const answer = await fetch(`http://127.0.0.1:${port}/`);

    expect(await answer.text()).toBe("first;last");
  } finally {
    server.closeAllConnections();
    server.close();
  }
}, 20_000);

describe("the standalone entry", () => {
  const source = readFileSync("src/lib/server/standalone-entry.ts", "utf8");

  test("applies the timeouts to the server it listens with", () => {
    expect(source).toMatch(/applyServerTimeouts\(server, timeouts\)/);
  });

  test("validates the timeouts before a primary forks its workers", () => {
    const main = source.slice(source.indexOf("async function main("));

    expect(main.indexOf("resolveServerTimeouts()")).toBeGreaterThan(-1);
    expect(main.indexOf("resolveServerTimeouts()")).toBeLessThan(
      main.indexOf("maybeSupervise()")
    );
  });

  test("ends the event streams when the drain starts", () => {
    expect(source).toMatch(/onDrainStart: announceDrain/);
  });

  test("drains on a signal at any process count", () => {
    const main = source.slice(source.indexOf("async function main("));

    // Indented one level: a statement of `main` itself, under no condition.
    expect(main).toMatch(/\n {2}installGracefulShutdown\(/);
  });
});
