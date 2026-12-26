/**
 * `SIGTERM` to a one-process server lets the request in flight finish and then
 * exits 0. Run against the drain the entry installs, in a child process so that
 * the signal is real.
 */
import { expect, test } from "bun:test";

test("a one-process server finishes the request in flight on SIGTERM", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
      import http from "node:http";
      import { installGracefulShutdown } from "./src/lib/server/graceful-shutdown";
      const server = http.createServer((req, res) => setTimeout(() => res.end("done"), 500));
      installGracefulShutdown({ server, closeResources: async () => {}, timeoutMs: 5000 });
      server.listen(0, "127.0.0.1", () => console.log(server.address().port));
      `
    ],
    { stdout: "pipe", stderr: "inherit" }
  );
  const reader = child.stdout.getReader();
  const port = Number(new TextDecoder().decode((await reader.read()).value));

  const pending = fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
  await Bun.sleep(100);
  child.kill("SIGTERM");

  expect(await pending).toBe("done");
  expect(await child.exited).toBe(0);
}, 20_000);
