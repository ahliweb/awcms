/**
 * Test fixture worker (Issues #1502, #1505, #1506): answers with its cluster
 * worker id, has a slow route, and drains through the REAL
 * `installGracefulShutdown`. `/health` returns the REAL `describeProcessHealth()`
 * the health endpoint uses; `/log` writes a line through the REAL structured
 * logger. `FIXTURE_CRASH=1` makes it exit 1 right after it starts (a crash loop).
 */
import cluster from "node:cluster";
import http from "node:http";

import { log } from "../../../src/lib/logging/logger";
import { installGracefulShutdown } from "../../../src/lib/server/graceful-shutdown";
import {
  describeProcessHealth,
  installSupervisorStatusListener
} from "../../../src/lib/server/supervisor-status";

let served = 0;
const listenDelayMs = Number(process.env.FIXTURE_LISTEN_DELAY_MS ?? "0");

if (process.env.FIXTURE_CRASH === "1") {
  setTimeout(() => process.exit(1), 20);
}

installSupervisorStatusListener();

const server = http.createServer((req, res) => {
  served += 1;

  const respond = () =>
    res.end(
      JSON.stringify({ worker: cluster.worker?.id, pid: process.pid, served })
    );

  if (req.url === "/health") {
    res.setHeader("Connection", "close");
    res.end(JSON.stringify(describeProcessHealth()));

    return;
  }

  if (req.url === "/log") {
    log("info", "fixture.hello", { tenantId: "must-not-matter" });
    res.setHeader("Connection", "close");
    res.end("{}");

    return;
  }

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

// A delayed listen widens the window in which a restarted worker is "starting",
// so a test can observe the degraded health deterministically.
setTimeout(
  () => server.listen(Number(process.env.FIXTURE_PORT)),
  listenDelayMs
);
