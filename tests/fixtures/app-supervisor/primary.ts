/** Test fixture: runs the REAL supervisor with a trivial worker (Issues #1502, #1505). */
import { runSupervisor } from "../../../src/lib/server/app-supervisor";

const optionalNumber = (name: string): number | undefined =>
  process.env[name] ? Number(process.env[name]) : undefined;

runSupervisor({
  count: Number(process.env.FIXTURE_COUNT ?? "2"),
  exec: new URL("./worker.ts", import.meta.url).pathname,
  restartBudget: optionalNumber("FIXTURE_BUDGET"),
  restartWindowMs: optionalNumber("FIXTURE_WINDOW_MS"),
  backoffBaseMs: optionalNumber("FIXTURE_BACKOFF_BASE_MS"),
  backoffMaxMs: optionalNumber("FIXTURE_BACKOFF_MAX_MS"),
  shutdownTimeoutMs: optionalNumber("FIXTURE_SHUTDOWN_TIMEOUT_MS"),
  log: (level, event, fields) =>
    console.error(JSON.stringify({ level, event, ...fields }))
});
