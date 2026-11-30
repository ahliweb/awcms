/** Test fixture: runs the REAL supervisor with a trivial worker (Issue #1502). */
import { runSupervisor } from "../../../src/lib/server/app-supervisor";

runSupervisor({
  count: Number(process.env.FIXTURE_COUNT ?? "2"),
  exec: new URL("./worker.ts", import.meta.url).pathname,
  log: (level, event, fields) =>
    console.error(JSON.stringify({ level, event, ...fields }))
});
