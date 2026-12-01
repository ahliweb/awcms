/**
 * Test fixture worker (Issue #1508, ADR-0172 measurement plan item 3): each
 * worker exercises the REAL module state that assumes one process — the tag-link
 * candidate cache and the shared rate limiter — and is addressable on its own
 * private port (`FIXTURE_PORT_BASE` + cluster worker id) so a test can talk to
 * a specific process, which a shared listener cannot do.
 */
import cluster from "node:cluster";
import fs from "node:fs";
import http from "node:http";

import {
  getCachedTagLinkCandidates,
  invalidateTagLinkCandidates
} from "../../../src/modules/blog-content/application/tag-link-candidate-cache";
import { checkSharedRateLimit } from "../../../src/lib/security/rate-limit";

const workerId = cluster.worker?.id ?? 0;

const handler: http.RequestListener = async (req, res) => {
  const url = new URL(req.url ?? "/", "http://fixture");
  const send = (body: unknown) => {
    if (url.searchParams.get("keepalive") !== "1") {
      res.setHeader("Connection", "close");
    }

    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ worker: workerId, ...(body as object) }));
  };

  if (url.pathname === "/who") return send({});

  if (url.pathname === "/tag") {
    const rows = await getCachedTagLinkCandidates(
      url.searchParams.get("tenant") ?? "t",
      async () =>
        [
          { marker: fs.readFileSync(process.env.FIXTURE_SOURCE_FILE!, "utf8") }
        ] as never
    );

    return send({ marker: (rows[0] as unknown as { marker: string }).marker });
  }

  if (url.pathname === "/tag/invalidate") {
    invalidateTagLinkCandidates(url.searchParams.get("tenant") ?? "t");

    return send({});
  }

  if (url.pathname === "/rate") {
    const result = await checkSharedRateLimit(url.searchParams.get("key")!, {
      maxAttempts: Number(url.searchParams.get("max")),
      windowMs: Number(url.searchParams.get("windowMs") ?? "60000")
    });

    return send({ allowed: result.allowed });
  }

  res.statusCode = 404;
  send({});
};

http.createServer(handler).listen(Number(process.env.FIXTURE_PORT));
http
  .createServer(handler)
  .listen(Number(process.env.FIXTURE_PORT_BASE) + workerId, "127.0.0.1");
