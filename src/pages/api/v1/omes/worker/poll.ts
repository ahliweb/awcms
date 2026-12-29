/**
 * `POST /api/v1/omes/worker/poll` — ahliweb/omes#199.
 *
 * Session-UNauthenticated. `nonce`/`timestamp` are carried in the pinned
 * `worker-poll.request` body (its schema already commits to that shape) and
 * are the values signed for `omes-worker-legacy`; for `omes-worker-sig-v1/v2`
 * the signed values are the `X-OMES-Nonce`/`X-OMES-Timestamp` headers and the
 * body values must EQUAL them (producer contract). The Ed25519 signature over
 * the canonical envelope travels in the signature header of the worker's
 * stored scheme (see `domain/worker-identity.ts` for why it cannot be a body
 * field and for the scheme list). `verifyWorkerEnvelope` — the ADR-0063 chokepoint
 * — runs FIRST, inside the same transaction as everything else, before any
 * job-queue promotion/lease or nonce persistence becomes visible.
 *
 * A failed envelope check answers with the pinned contract's own
 * `re-enroll_required` status rather than an HTTP error — this is the wire
 * shape the real OMES worker (`lib/omes/py/jobs/worker.py`) already parses
 * without special-casing, and it never distinguishes WHY re-enrollment is
 * required (wrong tenant, expired signature window, replay, revoked
 * identity, unknown worker — all fold to the same response).
 */
import { readOutboundHold } from "../../../../../lib/database/outbound-hold";
import type { APIRoute } from "astro";

import { jsonResponse } from "../../../../../modules/_shared/api-response";
import {
  InvalidWorkerTenantIdError,
  runWorkerTenantWork
} from "../../../../../modules/omes-control/application/worker-route-runner";
import { readWorkerRequestBody } from "../../../../../modules/omes-control/application/worker-request-body";
import {
  checkSharedRateLimit,
  rateLimitKeyForIp,
  resolveClientIp
} from "../../../../../lib/security/rate-limit";
import { validateOmesContractText } from "../../../../../modules/omes-control/domain/contracts";
import { verifyWorkerEnvelope } from "../../../../../modules/omes-control/application/worker-envelope-guard";
import {
  leaseNextQueuedJob,
  promoteNextApprovedOperation
} from "../../../../../modules/omes-control/application/worker-job-queue";

const RATE_LIMIT = { maxAttempts: 120, windowMs: 60_000 };
/**
 * CONFIRMED LOW (independent review of PR #823): see `enroll.ts`'s matching
 * comment — the limit above is keyed on the ATTACKER-CLAIMED, unverified
 * (tenant, worker) pair, so rotating `worker_id` per request resets that
 * bucket. This per-source-IP limit is the actual aggregate-volume bound.
 */
const IP_RATE_LIMIT = { maxAttempts: 600, windowMs: 60_000 };
const POLL_INTERVAL_SECONDS = 10;
const PATH = "/api/v1/omes/worker/poll";

type PollBody = {
  tenant_id?: unknown;
  server_id?: unknown;
  worker_id?: unknown;
  nonce?: unknown;
  timestamp?: unknown;
};

function reEnrollRequired(tenantId: string, serverId: string): Response {
  return jsonResponse(
    {
      status: "re-enroll_required",
      server_id: serverId || "unknown",
      tenant_id: tenantId || "unknown",
      poll_interval_seconds: POLL_INTERVAL_SECONDS
    },
    { status: 200 }
  );
}

export const POST: APIRoute = async ({ request, clientAddress }) => {
  const bodyRead = await readWorkerRequestBody(request);

  if (bodyRead.tooLarge) {
    return jsonResponse({ status: "re-enroll_required" }, { status: 413 });
  }

  const ipRateLimit = await checkSharedRateLimit(
    `omes-worker-poll-ip:${rateLimitKeyForIp(resolveClientIp(request, clientAddress))}`,
    IP_RATE_LIMIT
  );

  if (!ipRateLimit.allowed) {
    return jsonResponse(
      { status: "re-enroll_required" },
      {
        status: 429,
        headers: { "retry-after": String(ipRateLimit.retryAfterSec) }
      }
    );
  }

  let parsed: PollBody;

  try {
    parsed = JSON.parse(bodyRead.text) as PollBody;
  } catch {
    return reEnrollRequired("unknown", "unknown");
  }

  const tenantId = typeof parsed.tenant_id === "string" ? parsed.tenant_id : "";
  const serverId = typeof parsed.server_id === "string" ? parsed.server_id : "";
  const workerId = typeof parsed.worker_id === "string" ? parsed.worker_id : "";

  const rateLimit = await checkSharedRateLimit(
    `omes-worker-poll:${tenantId || "unknown"}:${workerId || "unknown"}`,
    RATE_LIMIT
  );

  if (!rateLimit.allowed) {
    return jsonResponse(
      { status: "re-enroll_required" },
      {
        status: 429,
        headers: { "retry-after": String(rateLimit.retryAfterSec) }
      }
    );
  }

  const contractErrors = await validateOmesContractText(
    "worker-poll.request",
    bodyRead.text,
    { version: request.headers.get("x-omes-contract-version") ?? undefined }
  ).catch(() => ["unsupported_contract_version"]);

  if (contractErrors.length > 0 || !tenantId) {
    return reEnrollRequired(tenantId, serverId);
  }

  const now = new Date();
  let result;

  try {
    result = await runWorkerTenantWork(tenantId, async (tx) => {
      const verification = await verifyWorkerEnvelope(
        tx,
        {
          route: "poll",
          method: "POST",
          path: PATH,
          tenantId: parsed.tenant_id,
          serverId: parsed.server_id,
          workerId: parsed.worker_id,
          rawBody: bodyRead.bytes,
          headers: request.headers,
          legacyTimestamp: parsed.timestamp,
          legacyNonce: parsed.nonce,
          bodyEnvelopeFields: {
            timestamp: parsed.timestamp,
            nonce: parsed.nonce
          }
        },
        now
      );

      if (!verification.ok) {
        return { kind: "denied" as const };
      }

      // A restored database (Issue #2437): its queue may already have been
      // carried out, so nothing is queued or leased until the release.
      const { held } = await readOutboundHold(tx as Bun.TransactionSQL);
      if (held) return { kind: "ok" as const, leased: null };

      // Best-effort: promote at most one approved-but-not-yet-jobbed operation
      // request into the queue before attempting to lease. A promotion
      // failure here is not this poll's identity/security concern — swallow
      // and fall through to "nothing to lease" rather than turning a queue
      // bookkeeping hiccup into a re-enroll signal.
      await tx
        .savepoint((sp) =>
          promoteNextApprovedOperation(
            sp,
            verification.tenantId,
            verification.serverId
          )
        )
        .catch(() => null);

      const leased = await leaseNextQueuedJob(
        tx,
        verification.tenantId,
        verification.serverId,
        verification.workerId,
        now
      );

      return { kind: "ok" as const, leased };
    });
  } catch (error) {
    // A schema-legal but non-UUID tenant_id must answer the same neutral
    // re-enroll_required as any other pre-authentication failure — see
    // worker-route-runner.ts's module doc.
    if (error instanceof InvalidWorkerTenantIdError) {
      return reEnrollRequired(tenantId, serverId);
    }
    throw error;
  }

  if (result instanceof Response) {
    return result;
  }

  if (result.kind === "denied") {
    return reEnrollRequired(tenantId, serverId);
  }

  if (!result.leased) {
    return jsonResponse(
      {
        status: "idle",
        server_id: serverId,
        tenant_id: tenantId,
        poll_interval_seconds: POLL_INTERVAL_SECONDS
      },
      { status: 200 }
    );
  }

  const job = result.leased;

  return jsonResponse(
    {
      status: "job_available",
      server_id: serverId,
      tenant_id: tenantId,
      poll_interval_seconds: POLL_INTERVAL_SECONDS,
      // Conforms EXACTLY to the pinned `operation-request.schema.json`
      // (additionalProperties: false — no `job_id` property exists on this
      // schema; see worker-result-ingestion.ts's header for why the
      // durable cross-system handle is `idempotency_key`, not a job id).
      job: {
        tenant_id: tenantId,
        correlation_id: job.correlationId,
        idempotency_key: job.idempotencyKey,
        actor: { type: "service", id: "control-center" },
        operation: job.operation,
        target: { server_id: serverId },
        permission: {
          granted: true,
          policy_id: "omes_control.safe_operation_allowlist"
        },
        ...(Object.keys(job.parameters).length > 0
          ? { parameters: job.parameters }
          : {})
      }
    },
    { status: 200 }
  );
};
