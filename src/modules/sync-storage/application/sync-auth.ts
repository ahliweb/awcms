import { log } from "../../../lib/logging/logger";
import {
  isTimestampWithinSkew,
  resolveSyncMaxSkewSeconds,
  resolveSyncSharedSecret,
  SYNC_SIGNATURE_VERSION_V2,
  verifySyncSignature,
  verifySyncSignatureV2
} from "../domain/sync-hmac";
import { logSyncThrottled } from "./sync-log-throttle";

export type SyncAuthFailure = {
  ok: false;
  status: number;
  code: string;
  message: string;
};

/** Registered nodes that wait for an administrator, per tenant (ADR-0200). */
export const MAX_WAITING_SYNC_NODES = 50;

export type SyncAuthScheme = "shared" | "node-v2" | "node-v3";

export type SyncNodeRow = {
  id: string;
  status: string;
  auth_scheme: SyncAuthScheme;
};

/**
 * Whether legacy (v1) sync signatures are accepted. Refused unless the operator
 * opts in with exactly `SYNC_HMAC_ALLOW_LEGACY=true`, for the time it takes to
 * move older nodes to v2: a v1 signature is not bound to a tenant or a node.
 */
function legacyAllowed(): boolean {
  return process.env.SYNC_HMAC_ALLOW_LEGACY === "true";
}

const LEGACY_WARNING_INTERVAL_MS = 3_600_000;
const LEGACY_WARNING_MAX_NODES = 200;
const legacyWarnedAt = new Map<string, number>();

/** Names the nodes that still have to move to v2, at most once an hour each. */
function warnLegacyAccepted(nodeCode: string): void {
  const code = nodeCode.slice(0, 128);
  const now = Date.now();
  const last = legacyWarnedAt.get(code);

  if (last !== undefined && now - last < LEGACY_WARNING_INTERVAL_MS) return;

  if (legacyWarnedAt.size >= LEGACY_WARNING_MAX_NODES) legacyWarnedAt.clear();

  legacyWarnedAt.set(code, now);
  log("warning", "sync.legacy_signature_accepted", {
    moduleKey: "sync_storage",
    nodeCode: code
  });
}

/**
 * Verify the HMAC auth headers of a node-to-node sync request.
 *
 * Prefers v2 (tenant+node bound). A request carrying
 * `X-AWCMS-Signature-Version: 2` is verified against the v2 material only —
 * there is no v1 fallback for it, so swapping `X-AWCMS-Tenant-ID` invalidates
 * the signature. A request without that header (or with version `1`) is a
 * legacy v1 request and is accepted only when `SYNC_HMAC_ALLOW_LEGACY` is
 * `true`.
 */
export function verifySyncHeaders(
  tenantId: string,
  nodeCode: string,
  timestamp: string | null,
  signature: string | null,
  signatureVersion: string | null,
  rawBody: string
): SyncAuthFailure | { ok: true } {
  if (process.env.AWCMS_SYNC_ENABLED !== "true") {
    return {
      ok: false,
      status: 403,
      code: "ACCESS_DENIED",
      message: "Sync is disabled."
    };
  }

  const secret = resolveSyncSharedSecret();

  if (!secret) {
    return {
      ok: false,
      status: 500,
      code: "INTERNAL_ERROR",
      message: "Sync HMAC secret is not configured."
    };
  }

  if (!timestamp || !signature) {
    return {
      ok: false,
      status: 401,
      code: "AUTH_REQUIRED",
      message: "Sync timestamp and signature headers are required."
    };
  }

  const maxSkewSeconds = resolveSyncMaxSkewSeconds(
    process.env.AWCMS_SYNC_MAX_SKEW_SEC
  );

  if (!isTimestampWithinSkew(timestamp, new Date(), maxSkewSeconds)) {
    return {
      ok: false,
      status: 401,
      code: "AUTH_REQUIRED",
      message: "Sync timestamp is outside the allowed skew."
    };
  }

  if (signatureVersion === SYNC_SIGNATURE_VERSION_V2) {
    if (
      !verifySyncSignatureV2(
        secret,
        tenantId,
        nodeCode,
        timestamp,
        rawBody,
        signature
      )
    ) {
      return {
        ok: false,
        status: 401,
        code: "AUTH_REQUIRED",
        message: "Invalid sync signature."
      };
    }

    return { ok: true };
  }

  // No (or another) version header: legacy signature, refused unless the
  // operator opted in.
  if (!legacyAllowed()) {
    return {
      ok: false,
      status: 401,
      code: "AUTH_REQUIRED",
      message:
        "Legacy sync signatures are not accepted; send X-AWCMS-Signature-Version: 2."
    };
  }

  if (!verifySyncSignature(secret, timestamp, rawBody, signature)) {
    return {
      ok: false,
      status: 401,
      code: "AUTH_REQUIRED",
      message: "Invalid sync signature."
    };
  }

  warnLegacyAccepted(nodeCode);

  return { ok: true };
}

/** An existing node of the tenant, by its code. */
export async function findSyncNode(
  tx: Bun.SQL,
  tenantId: string,
  nodeCode: string
): Promise<SyncNodeRow | null> {
  const rows = (await tx`
    SELECT id, status, auth_scheme FROM awcms_sync_nodes
    WHERE tenant_id = ${tenantId} AND node_code = ${nodeCode}
  `) as SyncNodeRow[];

  return rows[0] ?? null;
}

/**
 * Resolve an existing sync node, or register an unknown one as `inactive`.
 *
 * Auto-registration is intentionally `inactive` (security advisory
 * GHSA-c972-3q5p-g3h4): a first-contact node id is quarantined until an admin
 * approves it via `PATCH /api/v1/sync/nodes/{id}` (`status: "active"`). This
 * closes the "new node id" path — an attacker who forges a request for another
 * tenant lands on an inactive node and is rejected by the `status !== "active"`
 * gate in every sync route. Nodes already `active` are unaffected. The column
 * default is `active` (`sql/010`) for historical rows; the INSERT here makes
 * the status explicit so new rows land inactive without editing an applied
 * migration.
 */
export async function resolveOrRegisterSyncNode(
  tx: Bun.SQL,
  tenantId: string,
  nodeCode: string
): Promise<SyncNodeRow | null> {
  const existing = await findSyncNode(tx, tenantId, nodeCode);

  if (existing) return existing;

  // ADR-0200 section 7: a bounded number of nodes may wait. A waiting node is
  // inactive, was never served and was never touched since it registered, so
  // an administrator who saves it (PATCH) frees its place. The lock keeps
  // parallel first contacts from passing the count together.
  await tx`
    SELECT pg_advisory_xact_lock(
      hashtextextended(${`sync_node_register:${tenantId}`}, 0)
    )
  `;

  const waiting = (await tx`
    SELECT count(*)::int AS waiting FROM awcms_sync_nodes
    WHERE tenant_id = ${tenantId} AND status = 'inactive'
      AND last_pushed_at IS NULL AND last_pulled_at IS NULL
      AND last_contact_at IS NULL AND updated_at = created_at
  `) as { waiting: number }[];

  if (waiting[0]!.waiting >= MAX_WAITING_SYNC_NODES) {
    logSyncThrottled(
      "warning",
      "sync.node_registration_refused",
      tenantId,
      {
        moduleKey: "sync_storage",
        tenantId,
        limit: MAX_WAITING_SYNC_NODES
      },
      { refusal: true }
    );

    return null;
  }

  const inserted = await tx`
    INSERT INTO awcms_sync_nodes (tenant_id, node_code, node_name, status)
    VALUES (${tenantId}, ${nodeCode}, ${nodeCode}, 'inactive')
    ON CONFLICT (tenant_id, node_code) DO NOTHING
    RETURNING id, status, auth_scheme
  `;

  if (inserted[0]) {
    return inserted[0] as SyncNodeRow;
  }

  return findSyncNode(tx, tenantId, nodeCode);
}
