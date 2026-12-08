/** Test fixture process: makes N checkSharedRateLimit calls on one key and prints the verdicts (Issue #1503). */
import { checkSharedRateLimit } from "../../../src/lib/security/rate-limit";
import {
  closeRedisClient,
  getRedisClient
} from "../../../src/lib/redis/client";

// `enableOfflineQueue: false` makes a command issued before the socket is up
// throw, and the limiter then fails OPEN by design (ADR-0066). The fixture
// connects first so it measures the counting, not the connect race.
await getRedisClient()?.connect();

const attempts = Number(process.env.FIXTURE_ATTEMPTS ?? "3");
const verdicts: boolean[] = [];

for (let i = 0; i < attempts; i += 1) {
  const r = await checkSharedRateLimit(
    process.env.FIXTURE_KEY ?? "k",
    { maxAttempts: Number(process.env.FIXTURE_MAX ?? "3"), windowMs: 60_000 },
    Date.now()
  );

  verdicts.push(r.allowed);
}

console.log(JSON.stringify({ pid: process.pid, verdicts }));
closeRedisClient();
process.exit(0);
