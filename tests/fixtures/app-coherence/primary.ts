/** Test fixture (Issue #1508): the REAL supervisor forking coherence workers. */
import { runSupervisor } from "../../../src/lib/server/app-supervisor";

runSupervisor({
  count: Number(process.env.FIXTURE_COUNT ?? "2"),
  exec: new URL(process.env.FIXTURE_WORKER ?? "./worker.ts", import.meta.url)
    .pathname,
  log: (level, event, fields) =>
    console.error(JSON.stringify({ level, event, ...fields }))
});
