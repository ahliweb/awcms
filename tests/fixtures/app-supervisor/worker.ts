/** Test fixture worker: answers with its cluster worker id and counts requests (Issue #1502). */
import cluster from "node:cluster";
import http from "node:http";

let served = 0;

http
  .createServer((_req, res) => {
    served += 1;
    res.setHeader("Connection", "close");
    res.end(
      JSON.stringify({ worker: cluster.worker?.id, pid: process.pid, served })
    );
  })
  .listen(Number(process.env.FIXTURE_PORT));
