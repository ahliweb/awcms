/**
 * The ONE check of the five node routes (ADR-0200 section 3, slice 2). A request
 * is signed with the shared secret (v2, or v1 while the operator allows it) or
 * with the node's own key (v2 or v3). The order is: switch and header shape,
 * time window, limit on failing sources, then one transaction: read the keys,
 * compare, store the nonce, check the node status, do the work.
 *
 * A node that has its own key uses only its own key, and never a lower version
 * than it has already used. Neither the request nor a failure moves it down.
 */
import { fail } from "../../_shared/api-response";
import {
  acceptSignedRequest,
  presentSignedRequest
} from "../../../lib/auth/presented-credential";
import { getDatabaseClient } from "../../../lib/database/client";
import {
  normalizeTenantId,
  withTenant
} from "../../../lib/database/tenant-context";
import { log } from "../../../lib/logging/logger";
import type { KeyRing } from "../../../lib/security/field-encryption";
import { checkSharedRateLimit } from "../../../lib/security/rate-limit";
import {
  bodyTooLargeResponse,
  readByteBody,
  type BodySizeTier
} from "../../../lib/security/request-body-limit";
import {
  buildSyncSignatureMaterialV3,
  isTimestampWithinSkew,
  resolveSyncMaxSkewSeconds,
  SYNC_KEY_ID_HEADER,
  SYNC_NONCE_HEADER,
  SYNC_SIGNATURE_VERSION_HEADER,
  SYNC_SIGNATURE_VERSION_V2,
  SYNC_SIGNATURE_VERSION_V3,
  verifySyncSignatureV2,
  verifySyncSignatureV3,
  type SyncSignatureV3Input
} from "../domain/sync-hmac";
import { resolveSyncNodeKeyRing } from "../domain/sync-node-key-ring";
import {
  findSyncNode,
  resolveOrRegisterSyncNode,
  verifySyncHeaders,
  type SyncNodeRow
} from "./sync-auth";
import {
  raiseSyncAuthScheme,
  readLiveSyncNodeKeys,
  recordOldSchemeRefusal,
  recordSyncContact,
  recordSyncKeyUse,
  storeSyncNonce,
  type LiveSyncNodeKey
} from "./sync-node-auth";

export type SyncRouteContext<T> = {
  tx: Bun.TransactionSQL;
  tenantId: string;
  nodeCode: string;
  node: { id: string; status: string };
  value: T;
};

export type SyncRouteOptions<T> = {
  /** The route constant that v3 signs. A proxy passes it on unchanged. */
  path: string;
  method: "GET" | "POST";
  bodyTier?: BodySizeTier;
  /** Parses and validates the decoded body. A `Response` ends the request. */
  prepare(
    rawBody: string,
    scope: { tenantId: string; nodeCode: string }
  ): T | Response;
  work(context: SyncRouteContext<T>): Promise<Response>;
};

/**
 * Per node, after the check (section 7): report-only, so that a node catching up
 * is never refused. The starting number is the `machine_bulk` budget of
 * ADR-0193; the enforced one comes from measured traffic.
 */
export const SYNC_NODE_BUDGET = { maxAttempts: 600, windowMs: 60_000 };

const FAILURE_LOG_INTERVAL_MS = 3_600_000;
const FAILURE_LOG_MAX_ENTRIES = 1000;
const loggedAt = new Map<string, number>();

/** At most once an hour per key. The node code is the caller's own text. */
function logOnceAnHour(
  event: string,
  tenantId: string,
  nodeCode: string,
  fields: Record<string, string>
): void {
  const code = nodeCode.slice(0, 128);
  const key = `${event}:${tenantId}:${code}:${fields.reason ?? ""}`;
  const now = Date.now();
  const last = loggedAt.get(key);

  if (last !== undefined && now - last < FAILURE_LOG_INTERVAL_MS) return;
  if (loggedAt.size >= FAILURE_LOG_MAX_ENTRIES) loggedAt.clear();

  loggedAt.set(key, now);
  log("warning", event, {
    moduleKey: "sync_storage",
    tenantId,
    nodeCode: code,
    ...fields
  });
}

/** One answer for an unknown node, a missing or revoked key and a wrong signature. */
function invalidSignature(): Response {
  return fail(401, "AUTH_REQUIRED", "Invalid sync signature.");
}

function nodeKeyRequired(): Response {
  return fail(
    401,
    "SYNC_NODE_KEY_REQUIRED",
    "This sync node must sign with its own key and the signature version it already uses."
  );
}

type Credential =
  | { kind: "shared" }
  | { kind: "node-v2"; ring: KeyRing; timestamp: string; signature: string }
  | {
      kind: "node-v3";
      ring: KeyRing;
      input: SyncSignatureV3Input;
      signature: string;
    };

type RequestFacts = {
  tenantId: string;
  nodeCode: string;
  bytes: Uint8Array;
  rawBody: string;
};

/** Everything that can be decided without the database. */
function classifyRequest<T>(
  request: Request,
  options: SyncRouteOptions<T>,
  facts: RequestFacts
): Response | Credential {
  const { tenantId, nodeCode, bytes, rawBody } = facts;

  if (process.env.AWCMS_SYNC_ENABLED !== "true") {
    return fail(403, "ACCESS_DENIED", "Sync is disabled.");
  }

  const secret = process.env.AWCMS_SYNC_HMAC_SECRET;
  const ring = resolveSyncNodeKeyRing();

  if (!secret && !ring.ok) {
    return fail(500, "INTERNAL_ERROR", "Sync HMAC secret is not configured.");
  }

  const timestamp = request.headers.get("x-awcms-timestamp");
  const signature = request.headers.get("x-awcms-signature");
  const version = request.headers.get(SYNC_SIGNATURE_VERSION_HEADER);

  if (!timestamp || !signature) {
    return fail(
      401,
      "AUTH_REQUIRED",
      "Sync timestamp and signature headers are required."
    );
  }

  // From here on the request counts for its source when it fails.
  presentSignedRequest(signature);

  const maxSkewSeconds = resolveSyncMaxSkewSeconds(
    process.env.AWCMS_SYNC_MAX_SKEW_SEC
  );

  if (!isTimestampWithinSkew(timestamp, new Date(), maxSkewSeconds)) {
    return fail(
      401,
      "AUTH_REQUIRED",
      "Sync timestamp is outside the allowed skew."
    );
  }

  const shared = () =>
    verifySyncHeaders(
      tenantId,
      nodeCode,
      timestamp,
      signature,
      version,
      rawBody
    );
  const refuse = (reason: string): Response => {
    logOnceAnHour("sync.signature_refused", tenantId, nodeCode, { reason });

    return invalidSignature();
  };

  if (version === SYNC_SIGNATURE_VERSION_V3) {
    if (!ring.ok) return refuse("no_node_key_ring");

    const input: SyncSignatureV3Input = {
      method: options.method,
      path: options.path,
      tenantId,
      nodeCode,
      keyId: request.headers.get(SYNC_KEY_ID_HEADER) ?? "",
      timestamp,
      nonce: request.headers.get(SYNC_NONCE_HEADER) ?? "",
      body: bytes
    };

    // No sync route reads a query string, and v3 does not sign one.
    if (
      new URL(request.url).search !== "" ||
      buildSyncSignatureMaterialV3(input) === null
    ) {
      return refuse("malformed_request");
    }

    return { kind: "node-v3", ring, input, signature };
  }

  if (version === SYNC_SIGNATURE_VERSION_V2) {
    if (secret && shared().ok) return { kind: "shared" };
    if (ring.ok) return { kind: "node-v2", ring, timestamp, signature };

    return refuse("wrong_signature");
  }

  // v1, or an unknown version: the shared secret only, and only when allowed.
  if (!secret) return refuse("no_shared_secret");

  const result = shared();

  if (!result.ok) return fail(result.status, result.code, result.message);

  return { kind: "shared" };
}

function signingKey(
  credential: Exclude<Credential, { kind: "shared" }>,
  facts: RequestFacts,
  keys: LiveSyncNodeKey[]
): LiveSyncNodeKey | undefined {
  if (credential.kind === "node-v3") {
    // The server uses the named key and tries no other.
    return keys.find(
      (key) =>
        key.wireId === credential.input.keyId &&
        verifySyncSignatureV3(key.text, credential.input, credential.signature)
    );
  }

  return keys.find((key) =>
    verifySyncSignatureV2(
      key.text,
      facts.tenantId,
      facts.nodeCode,
      credential.timestamp,
      facts.rawBody,
      credential.signature
    )
  );
}

/** Counts the request of an accepted node; never refuses (report-only). */
async function reportNodeBudget(
  tenantId: string,
  nodeId: string
): Promise<void> {
  const result = await checkSharedRateLimit(
    `sync-node:${tenantId}:${nodeId}`,
    SYNC_NODE_BUDGET,
    Date.now(),
    { onBackendError: "local" }
  );

  if (!result.allowed) {
    logOnceAnHour("sync.node_budget_would_refuse", tenantId, nodeId, {
      reason: "over_budget"
    });
  }
}

export async function handleSyncRequest<T>(
  request: Request,
  options: SyncRouteOptions<T>
): Promise<Response> {
  const tenantId = normalizeTenantId(request.headers.get("x-awcms-tenant-id"));
  const nodeCode = request.headers.get("x-awcms-node-id");

  if (!tenantId) {
    return fail(400, "TENANT_REQUIRED", "Tenant header is required.");
  }

  if (!nodeCode) {
    return fail(400, "VALIDATION_ERROR", "X-AWCMS-Node-ID header is required.");
  }

  const bodyRead = await readByteBody(request, options.bodyTier);

  if (bodyRead.tooLarge) {
    return bodyTooLargeResponse(bodyRead.limitBytes);
  }

  const bytes = bodyRead.value;
  const rawBody = new TextDecoder().decode(bytes);
  const facts: RequestFacts = { tenantId, nodeCode, bytes, rawBody };
  const credential = classifyRequest(request, options, facts);

  if (credential instanceof Response) return credential;

  // A shared signature is already verified, so its body is judged before any
  // connection is taken. A node key is verified in the transaction first.
  const early =
    credential.kind === "shared"
      ? options.prepare(rawBody, { tenantId, nodeCode })
      : undefined;

  if (early instanceof Response) return early;

  let acceptedNodeId: string | null = null;

  const response = await withTenant(
    getDatabaseClient(),
    tenantId,
    async (tx) => {
      let node: SyncNodeRow | null;
      let key: LiveSyncNodeKey | undefined;

      if (credential.kind === "shared") {
        node = await findSyncNode(tx, tenantId, nodeCode);

        if (node && node.auth_scheme !== "shared") {
          await recordOldSchemeRefusal(tx, tenantId, node.id);
          logOnceAnHour("sync.signature_refused", tenantId, nodeCode, {
            reason: "shared_secret_after_move"
          });

          return nodeKeyRequired();
        }

        node ??= await resolveOrRegisterSyncNode(tx, tenantId, nodeCode);
      } else {
        const keys = await readLiveSyncNodeKeys(
          tx,
          tenantId,
          nodeCode,
          credential.ring
        );

        key = signingKey(credential, facts, keys);

        if (!key) {
          logOnceAnHour("sync.signature_refused", tenantId, nodeCode, {
            reason: "no_live_key_matches"
          });

          return invalidSignature();
        }

        if (
          credential.kind === "node-v3" &&
          !(await storeSyncNonce(
            tx,
            tenantId,
            key.nodeId,
            credential.input.nonce
          ))
        ) {
          logOnceAnHour("sync.signature_refused", tenantId, nodeCode, {
            reason: "nonce_replayed"
          });

          return invalidSignature();
        }

        node = await findSyncNode(tx, tenantId, nodeCode);

        if (
          node &&
          credential.kind === "node-v2" &&
          node.auth_scheme === "node-v3"
        ) {
          await recordOldSchemeRefusal(tx, tenantId, node.id);
          logOnceAnHour("sync.signature_refused", tenantId, nodeCode, {
            reason: "version_2_after_version_3"
          });

          return nodeKeyRequired();
        }
      }

      acceptSignedRequest();

      if (!node || node.status !== "active") {
        return fail(403, "ACCESS_DENIED", "Sync node is not active.");
      }

      // Key rows before the node row, in every request.
      if (key) await recordSyncKeyUse(tx, tenantId, node.id, key.id);

      const value =
        credential.kind === "shared"
          ? (early as T)
          : options.prepare(rawBody, { tenantId, nodeCode });
      const result =
        value instanceof Response
          ? value
          : await options.work({ tx, tenantId, nodeCode, node, value });

      if (key && credential.kind !== "shared") {
        await raiseSyncAuthScheme(
          tx,
          tenantId,
          node.id,
          credential.kind,
          key.id
        );
      }

      await recordSyncContact(tx, tenantId, node.id);
      acceptedNodeId = node.id;

      return result;
    },
    { workClass: "background_sync" }
  );

  if (acceptedNodeId !== null) {
    await reportNodeBudget(tenantId, acceptedNodeId);
  }

  return response;
}
