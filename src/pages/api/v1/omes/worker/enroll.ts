/**
 * `POST /api/v1/omes/worker/enroll` — ahliweb/omes#199.
 *
 * Session-UNauthenticated by design (ADR-0027): the caller has no AWCMS
 * session, only a single-use enrollment challenge an operator minted via
 * `POST /api/v1/omes/servers/{id}/enrollment-challenges` (#198). Identity is
 * established here, not assumed — `redeemEnrollmentChallenge` requires the
 * caller to prove possession of the Ed25519 private key matching the
 * presented `public_key`. The signature is carried in
 * `X-Omes-Enrollment-Signature` (the vendored request schema has no body field
 * for it) and covers the bytes the challenge row's `signature_scheme` names
 * (ADR-0177): the raw challenge for `omes-worker-legacy`, the context-binding
 * `OMES-WORKER-ENROLL-V1` string for `omes-worker-sig-v1/v2`. The scheme comes
 * from the ROW, never from this request, so the proof is checked after the
 * challenge lookup and before any write.
 *
 * Every response — including a rejection — is validated against the pinned
 * `worker-enrollment.response` contract before being sent: this module never
 * sends the OMES-side worker a shape it does not itself enforce.
 */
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
import { redeemEnrollmentChallenge } from "../../../../../modules/omes-control/application/worker-enrollment-exchange";

const RATE_LIMIT = { maxAttempts: 20, windowMs: 60_000 };
/**
 * CONFIRMED LOW (independent review of PR #823): the per-(tenant, server)
 * limit above is keyed on ATTACKER-CLAIMED body fields, unverified at this
 * point in the request — an attacker who varies the claimed tenant/server
 * per request resets that bucket every time and is not bounded by it at
 * all. It still legitimately protects one REAL (tenant, server) pair from
 * being hammered under its own name. This second, per-source-IP limit is
 * the honest aggregate-volume backstop the PR's "bounded/rate-limited"
 * claim actually needs: coarser (a NAT/shared host can legitimately run
 * several worker processes) but keyed on something the caller does not
 * choose.
 */
const IP_RATE_LIMIT = { maxAttempts: 300, windowMs: 60_000 };
const DEFAULT_POLL_INTERVAL_SECONDS = 10;
const DEFAULT_HEARTBEAT_INTERVAL_SECONDS = 60;
/**
 * Informational placeholder, deliberately not a real key: this
 * implementation's transport trust boundary is mandatory outbound TLS
 * (ahliweb/omes#192's own requirement), not an application-layer
 * response-signing scheme the reference worker does not currently verify.
 * See `domain/worker-identity.ts`'s module doc for the full note.
 */
const CONTROL_CENTER_PUBLIC_KEY_PLACEHOLDER =
  "tls-transport-trust:no-response-signing-key-published";

type EnrollBody = {
  tenant_id?: unknown;
  server_id?: unknown;
  enrollment_challenge?: unknown;
  public_key?: unknown;
};

/**
 * The pinned `worker-enrollment.response` schema requires `tenant_id` and
 * `server_id` to match this pattern. A rejected enrollment can carry
 * whatever an unauthenticated caller sent (nothing, or arbitrary text), so
 * only echo a value that already conforms and otherwise answer `unknown`
 * (issue #1185: the empty-string echo violated the contract).
 */
const CONTRACT_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

function contractId(value: string): string {
  return CONTRACT_ID_PATTERN.test(value) ? value : "unknown";
}

function neutralResponse(
  status: "enrolled" | "rejected" | "token_expired",
  tenantId: string,
  serverId: string,
  workerId: string,
  now: Date,
  enrolledAtIso?: string
): Response {
  return jsonResponse(
    {
      tenant_id: contractId(tenantId),
      server_id: contractId(serverId),
      worker_id: workerId,
      status,
      control_center_public_key: CONTROL_CENTER_PUBLIC_KEY_PLACEHOLDER,
      poll_interval_seconds: DEFAULT_POLL_INTERVAL_SECONDS,
      heartbeat_interval_seconds: DEFAULT_HEARTBEAT_INTERVAL_SECONDS,
      enrolled_at: enrolledAtIso ?? now.toISOString()
    },
    { status: 200 }
  );
}

export const POST: APIRoute = async ({ request, clientAddress }) => {
  const bodyRead = await readWorkerRequestBody(request);

  if (bodyRead.tooLarge) {
    return jsonResponse({ status: "rejected" }, { status: 413 });
  }

  const now = new Date();

  const ipRateLimit = await checkSharedRateLimit(
    `omes-worker-enroll-ip:${rateLimitKeyForIp(resolveClientIp(request, clientAddress))}`,
    IP_RATE_LIMIT
  );

  if (!ipRateLimit.allowed) {
    return jsonResponse(
      { status: "rejected" },
      {
        status: 429,
        headers: { "retry-after": String(ipRateLimit.retryAfterSec) }
      }
    );
  }

  let parsed: EnrollBody;

  try {
    parsed = JSON.parse(bodyRead.text) as EnrollBody;
  } catch {
    return jsonResponse({ status: "rejected" }, { status: 400 });
  }

  const tenantId = typeof parsed.tenant_id === "string" ? parsed.tenant_id : "";
  const serverId = typeof parsed.server_id === "string" ? parsed.server_id : "";

  // Rate-limited per (tenant, server) BEFORE contract validation — an
  // unauthenticated endpoint that mints a real DB round trip per attempt
  // needs a source-scoped backstop regardless of whether the body even
  // parses as a valid envelope. Keyed on CLAIMED (unverified) identity —
  // see IP_RATE_LIMIT's comment above for why the IP check just above is
  // the actual aggregate-volume bound.
  const rateLimitKey = `omes-worker-enroll:${tenantId || "unknown"}:${serverId || "unknown"}`;
  const rateLimit = await checkSharedRateLimit(rateLimitKey, RATE_LIMIT);

  if (!rateLimit.allowed) {
    return jsonResponse(
      { status: "rejected" },
      {
        status: 429,
        headers: { "retry-after": String(rateLimit.retryAfterSec) }
      }
    );
  }

  const contractErrors = await validateOmesContractText(
    "worker-enrollment.request",
    bodyRead.text,
    { version: request.headers.get("x-omes-contract-version") ?? undefined }
  ).catch(() => ["unsupported_contract_version"]);

  if (contractErrors.length > 0) {
    return neutralResponse(
      "rejected",
      tenantId,
      serverId,
      "worker_unknown",
      now
    );
  }

  const rawChallenge = parsed.enrollment_challenge as string;
  const presentedPublicKey = parsed.public_key as string;

  const signatureHeader = request.headers.get("x-omes-enrollment-signature");

  if (!signatureHeader) {
    return neutralResponse(
      "rejected",
      tenantId,
      serverId,
      "worker_unknown",
      now
    );
  }

  let outcome;

  try {
    outcome = await runWorkerTenantWork(tenantId, (tx) =>
      redeemEnrollmentChallenge(
        tx,
        {
          tenantId,
          serverId,
          rawChallenge,
          presentedPublicKey,
          enrollmentSignatureBase64: signatureHeader
        },
        now
      )
    );
  } catch (error) {
    // A schema-legal but non-UUID tenant_id (the wire contract's pattern
    // does not require UUID shape) must answer the SAME neutral rejection
    // as any other pre-authentication failure — see
    // worker-route-runner.ts's module doc for why this is caught here
    // rather than upstream.
    if (error instanceof InvalidWorkerTenantIdError) {
      return neutralResponse(
        "rejected",
        tenantId,
        serverId,
        "worker_unknown",
        now
      );
    }
    throw error;
  }

  if (outcome instanceof Response) {
    // withTenant refused before running fn (DB busy / idempotency — neither
    // applies here since this write is not idempotency-keyed, but the
    // circuit-breaker/backpressure path still returns a real Response).
    return outcome;
  }

  if (outcome.outcome === "enrolled") {
    return neutralResponse(
      "enrolled",
      tenantId,
      serverId,
      outcome.workerId,
      now,
      outcome.enrolledAt
    );
  }

  if (outcome.outcome === "token_expired") {
    return neutralResponse(
      "token_expired",
      tenantId,
      serverId,
      "worker_unknown",
      now
    );
  }

  return neutralResponse("rejected", tenantId, serverId, "worker_unknown", now);
};
