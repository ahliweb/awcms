/**
 * The single chokepoint every session-UNauthenticated worker route
 * (`/worker/poll`, `/worker/result`, `/worker/heartbeat`) calls BEFORE any
 * side-effecting work, ahliweb/omes#199.
 *
 * This exists because of a recorded failure mode in this codebase (ADR-0063,
 * `access:chokepoint:check`): a route that does work in its own
 * `prepare`/setup phase before authorization runs, so a static "does this
 * route call the guard" check reads green while a bad-faith request still
 * reaches the handler. There is no session/RBAC guard to point a route
 * decorator at here (identity is asymmetric-signature-based, not a session),
 * so the discipline has to be "every one of the three routes calls this one
 * function, in this order, before touching `awcms_omes_jobs`/
 * `awcms_omes_worker_results`/`awcms_omes_servers`" — enforced by code
 * review and by `tests/omes-control-worker-guard-order.test.ts` asserting
 * each route file's source calls `verifyWorkerEnvelope` before its first
 * other `application/worker-*` import call.
 *
 * Order, and why:
 *   1. Identifier shape checks (tenant UUID, server/worker id pattern) — cheap,
 *      no DB, no leak. The identifiers come ONLY from the request BODY (the
 *      signed bytes); no header or query value ever supplies them.
 *   2. Enrollment lookup (`checkWorkerEnrollmentStatus`) — the one
 *      unavoidable pre-signature DB read (the stored public key AND the
 *      worker's `signature_scheme` have to come from somewhere). Read-only,
 *      no side effect, and its result never distinguishes "worker unknown"
 *      from "worker revoked" from "tenant unknown" in what it returns to the
 *      route (all three fold to the same `ok: false`).
 *   3. Scheme-specific extraction of timestamp, nonce and signature (ADR-0177
 *      option C). The scheme is the STORED one, so a request cannot pick a
 *      weaker scheme by editing a header; a signature presented in the header
 *      of a different scheme is simply absent for the stored one.
 *   4. Envelope freshness (bounded timestamp window, strict timestamp shape).
 *   5. Ed25519 signature verification over the scheme's canonical string, with
 *      the body hash over the RECEIVED BYTES — the actual identity proof.
 *   6. Nonce consumption — LAST, and only for an otherwise-valid envelope,
 *      so a captured-and-corrupted (bad signature) request never burns a
 *      nonce slot that the legitimate worker might still need.
 * A failure at any step returns the identical `{ ok: false }` — the route
 * never learns (and cannot leak) which step failed.
 */
import {
  buildCanonicalEnvelope,
  buildCanonicalEnvelopeV1,
  buildCanonicalEnvelopeV2,
  checkEnvelopeFreshness,
  isWellFormedNonce,
  verifyEd25519Signature,
  NONCE_RETENTION_MS,
  WORKER_HEADER,
  type EnvelopeTimestampFormat,
  type WorkerRoute,
  type WorkerSignatureScheme
} from "../domain/worker-identity";
import { checkWorkerEnrollmentStatus } from "./worker-enrollment-exchange";
import { consumeWorkerNonce } from "./worker-nonce-store";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCOPE_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

export type VerifyWorkerEnvelopeInput = {
  route: WorkerRoute;
  method: string;
  /**
   * The ONE documented path rule: the route's own constant URL path
   * (`/api/v1/omes/worker/<route>`, no scheme, host or query), i.e. the path
   * the verifier serves. A worker signs the path it POSTs to; a reverse proxy
   * that rewrites the path would make the signed and verified paths differ, so
   * the deployment must forward the path unchanged.
   */
  path: string;
  /** Body-derived identifiers (the signed bytes); `unknown` because they are unvalidated JSON. */
  tenantId: unknown;
  serverId: unknown;
  workerId: unknown;
  /** The RECEIVED request bytes — what the body hash covers. */
  rawBody: Uint8Array;
  headers: Pick<Headers, "get">;
  /**
   * `omes-worker-legacy` only: timestamp and nonce exactly as the route has
   * always sourced them (per-route, see `domain/worker-identity.ts`).
   */
  legacyTimestamp: unknown;
  legacyNonce: unknown;
  /**
   * `poll` only: the timestamp and nonce its body carries. The producer
   * contract makes them equal to `X-OMES-Timestamp`/`X-OMES-Nonce`, so for
   * `omes-worker-sig-v1/v2` a mismatch is refused. Left undefined on routes
   * whose body timestamp is stamped separately from the header (heartbeat).
   */
  bodyEnvelopeFields?: { timestamp: unknown; nonce: unknown };
};

export type VerifyWorkerEnvelopeResult =
  | { ok: true; tenantId: string; serverId: string; workerId: string }
  | { ok: false };

const FAIL: VerifyWorkerEnvelopeResult = { ok: false };

type ResolvedEnvelopeFields = {
  timestamp: unknown;
  nonce: unknown;
  signature: string | null;
  timestampFormat: EnvelopeTimestampFormat;
};

function resolveEnvelopeFields(
  scheme: WorkerSignatureScheme,
  input: VerifyWorkerEnvelopeInput,
  workerId: string
): ResolvedEnvelopeFields | null {
  if (scheme === "omes-worker-legacy") {
    return {
      timestamp: input.legacyTimestamp,
      nonce: input.legacyNonce,
      signature: input.headers.get(WORKER_HEADER.legacySignature),
      timestampFormat: "iso-utc"
    };
  }

  // omes-worker-sig-v1 / omes-worker-sig-v2.
  //
  // ADR-0177 compensation (a): the worker id the producer sends in a header
  // must equal the body `worker_id` the enrollment was looked up by. The id
  // used below is ONLY the body one (compensation (b)).
  if (input.headers.get(WORKER_HEADER.workerId) !== workerId) {
    return null;
  }

  const timestamp = input.headers.get(WORKER_HEADER.timestamp);
  const nonce = input.headers.get(WORKER_HEADER.nonce);

  if (input.bodyEnvelopeFields) {
    if (
      input.bodyEnvelopeFields.timestamp !== timestamp ||
      input.bodyEnvelopeFields.nonce !== nonce
    ) {
      return null;
    }
  }

  return {
    timestamp,
    nonce,
    signature: input.headers.get(WORKER_HEADER.signature),
    timestampFormat: "strict-seconds"
  };
}

export async function verifyWorkerEnvelope(
  tx: Bun.SQL,
  input: VerifyWorkerEnvelopeInput,
  now: Date
): Promise<VerifyWorkerEnvelopeResult> {
  const { tenantId, serverId, workerId } = input;

  if (
    typeof tenantId !== "string" ||
    !UUID_PATTERN.test(tenantId) ||
    typeof serverId !== "string" ||
    !SCOPE_ID_PATTERN.test(serverId) ||
    typeof workerId !== "string" ||
    !SCOPE_ID_PATTERN.test(workerId)
  ) {
    return FAIL;
  }

  const enrollment = await checkWorkerEnrollmentStatus(
    tx,
    tenantId,
    serverId,
    workerId
  );

  if (
    enrollment.status !== "active" ||
    !enrollment.publicKeyPem ||
    !enrollment.signatureScheme
  ) {
    return FAIL;
  }

  const scheme = enrollment.signatureScheme;
  const fields = resolveEnvelopeFields(scheme, input, workerId);

  if (
    !fields ||
    typeof fields.timestamp !== "string" ||
    !isWellFormedNonce(fields.nonce) ||
    !fields.signature
  ) {
    return FAIL;
  }

  const { timestamp, nonce, signature } = fields;

  const freshness = checkEnvelopeFreshness(
    timestamp,
    now,
    undefined,
    fields.timestampFormat
  );

  if (!freshness.fresh) {
    return FAIL;
  }

  let canonical: string;

  try {
    canonical = buildCanonicalString(scheme, input, {
      tenantId,
      serverId,
      workerId,
      timestamp,
      nonce
    });
  } catch {
    return FAIL;
  }

  const signatureValid = verifyEd25519Signature(
    enrollment.publicKeyPem,
    canonical,
    signature
  );

  if (!signatureValid) {
    return FAIL;
  }

  const nonceOutcome = await consumeWorkerNonce(
    tx,
    tenantId,
    serverId,
    workerId,
    nonce,
    input.route,
    now,
    NONCE_RETENTION_MS
  );

  if (nonceOutcome === "replayed") {
    return FAIL;
  }

  return { ok: true, tenantId, serverId, workerId };
}

function buildCanonicalString(
  scheme: WorkerSignatureScheme,
  input: VerifyWorkerEnvelopeInput,
  ids: {
    tenantId: string;
    serverId: string;
    workerId: string;
    timestamp: string;
    nonce: string;
  }
): string {
  switch (scheme) {
    case "omes-worker-legacy":
      return buildCanonicalEnvelope({
        method: input.method,
        path: input.path,
        rawBody: input.rawBody,
        ...ids
      });
    case "omes-worker-sig-v1":
      return buildCanonicalEnvelopeV1({
        method: input.method,
        path: input.path,
        rawBody: input.rawBody,
        timestamp: ids.timestamp,
        nonce: ids.nonce
      });
    case "omes-worker-sig-v2":
      return buildCanonicalEnvelopeV2({
        method: input.method,
        path: input.path,
        rawBody: input.rawBody,
        ...ids
      });
  }
}
