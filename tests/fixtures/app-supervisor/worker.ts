/**
 * Test fixture worker (Issues #1502, #1505): answers with its cluster worker
 * id, has a slow route, and drains through the REAL `installGracefulShutdown`.
 * `FIXTURE_CRASH=1` makes it exit 1 right after it starts (a crash loop).
 */
import cluster from "node:cluster";
import http from "node:http";

import { installGracefulShutdown } from "../../../src/lib/server/graceful-shutdown";

let served = 0;

if (process.env.FIXTURE_CRASH === "1") {
  setTimeout(() => process.exit(1), 20);
}

const server = http.createServer((req, res) => {
  served += 1;

  const respond = () =>
    res.end(
      JSON.stringify({ worker: cluster.worker?.id, pid: process.pid, served })
    );

  if (req.url?.startsWith("/slow")) {
    setTimeout(respond, Number(process.env.FIXTURE_SLOW_MS ?? "800"));

    return;
  }

  res.setHeader("Connection", "close");
  respond();
});

installGracefulShutdown({
  server,
  closeResources: async () => {},
  timeoutMs: Number(process.env.FIXTURE_WORKER_TIMEOUT_MS ?? "5000")
});

server.listen(Number(process.env.FIXTURE_PORT));
