import { defineProgressSseRoute } from "../../../../../modules/_shared/progress-sse-route";
import { emailDeliveryProgressTopic } from "../../../../../modules/email/application/email-delivery-progress";

/**
 * `GET /api/v1/email/progress/stream` (Issue #1597, ADR-0178) — the tenant's
 * email delivery progress as Server-Sent Events, on the existing Bun process (no
 * second listener, no WebSocket). There is no other email stream; the queue summary stays a
 * plain read under `email.message.read`, and this one also names
 * WHICH messages changed under its own permission.
 *
 * Authorization: `email.progress.read` through the chokepoint, decided
 * at open AND on every tick. A role or session removed mid-stream ends it on the
 * next tick with `authorization-revoked` (audited). Guarded by
 * `email.progress.read` — written out here as a literal for the gates
 * that read source text:
 *
 *   moduleKey: "email", activityCode: "progress", action: "read"
 *
 * Numbers, each chosen here as ADR-0075 requires:
 *
 * - `tickIntervalMs: 5000` — the revocation latency and the freshness.
 *   `email:dispatch` runs every two minutes; per tick per connection: one
 *   guard chain and three indexed reads.
 * - `heartbeatMs: 15000` — below the 60 s idle timeout of common proxies.
 * - `maxConnectionMs: 600000` — ten minutes, then `stream-expired`; the client
 *   reconnects with `Last-Event-ID` and loses nothing.
 * - `maxChangesPerFrame: 50`, `maxFrameBytes: 16384` — a larger change set is a
 *   `snapshot-required` event, never a bigger frame.
 */
export const GET = defineProgressSseRoute({
  topic: emailDeliveryProgressTopic,
  workClass: "interactive",
  tickIntervalMs: 5_000,
  heartbeatMs: 15_000,
  maxConnectionMs: 600_000,
  maxChangesPerFrame: 50,
  maxFrameBytes: 16_384,
  retryMs: 5_000
});
