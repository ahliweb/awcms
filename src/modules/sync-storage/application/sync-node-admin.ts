/**
 * What an administrator does to a sync node and its keys (ADR-0200 sections 1,
 * 4 and 5): create a node, issue, list and revoke keys, set a node back to the
 * shared secret, and the rules of activation and rename. Every function runs
 * inside the tenant transaction of the request, after authorization. A key text
 * leaves this file once, as the return value of the issue; it is never stored in
 * clear, audited or logged.
 */
import { randomBytes, randomUUID } from "node:crypto";

import { fail, jsonResponse } from "../../_shared/api-response";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../_shared/idempotency";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  encryptField,
  type KeyRing
} from "../../../lib/security/field-encryption";
import {
  SYNC_NODE_CODE_PATTERN,
  SYNC_NODE_KEY_SLOTS
} from "../domain/node-keys";
import { syncNodeKeyFieldContext } from "../domain/sync-node-key-ring";

export type SyncNodeAdminActor = {
  tenantId: string;
  tenantUserId: string;
  correlationId?: string;
};

export type SyncNodeKeyView = {
  keyId: string;
  overlapDays: number;
  createdAt: Date;
  createdBy: string;
  firstUsedAt: Date | null;
  lastUsedAt: Date | null;
  retireAt: Date | null;
  revokedAt: Date | null;
  revokedBy: string | null;
  revokeReason: string | null;
};

const EXPIRED_REASON = "Past its overlap; erased when a new key was issued.";

async function audit(
  tx: Bun.SQL,
  actor: SyncNodeAdminActor,
  input: {
    action: string;
    nodeId: string;
    severity: "info" | "warning";
    message: string;
    attributes: Record<string, unknown>;
  }
): Promise<void> {
  await recordAuditEvent(tx, {
    tenantId: actor.tenantId,
    actorTenantUserId: actor.tenantUserId,
    moduleKey: "sync_storage",
    action: input.action,
    resourceType: "sync_node",
    resourceId: input.nodeId,
    severity: input.severity,
    message: input.message,
    attributes: { nodeId: input.nodeId, ...input.attributes },
    ...(actor.correlationId ? { correlationId: actor.correlationId } : {})
  });
}

/**
 * Runs `produce` at most once per `(scope, Idempotency-Key, acting user)`. Only
 * a success is stored. Never used for the issue of a key: a stored answer would
 * hold the key (ADR-0200 section 1).
 */
export async function runSyncNodeIdempotent(
  tx: Bun.SQL,
  actor: SyncNodeAdminActor,
  scope: string,
  idempotencyKey: string,
  payload: unknown,
  produce: () => Promise<Response | { status: number; data: unknown }>
): Promise<Response> {
  const requestHash = computeRequestHash({
    actor: actor.tenantUserId,
    request: payload
  });
  const owner = userIdempotencyActor(actor.tenantUserId);
  const existing = await findIdempotencyRecord(
    tx,
    actor.tenantId,
    scope,
    idempotencyKey,
    owner
  );

  if (existing) {
    return existing.requestHash === requestHash
      ? jsonResponse(existing.responseBody, {
          status: existing.responseStatus
        })
      : fail(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used with a different request."
        );
  }

  const produced = await produce();

  if (produced instanceof Response) return produced;

  const body = { success: true, data: produced.data, meta: {} };

  await saveIdempotencyRecord(
    tx,
    actor.tenantId,
    scope,
    idempotencyKey,
    owner,
    requestHash,
    produced.status,
    body
  );

  return jsonResponse(body, { status: produced.status });
}

/**
 * A node an administrator creates is active, on `node-v2` and `admin`: it signs
 * only with a key that is issued for it. `null` when the code is taken.
 */
export async function createSyncNode(
  tx: Bun.SQL,
  actor: SyncNodeAdminActor,
  input: { nodeCode: string; nodeName: string }
): Promise<{ nodeId: string } | null> {
  const rows = (await tx`
    INSERT INTO awcms_sync_nodes
      (tenant_id, node_code, node_name, status, auth_scheme, registration)
    VALUES
      (${actor.tenantId}, ${input.nodeCode}, ${input.nodeName}, 'active',
       'node-v2', 'admin')
    ON CONFLICT (tenant_id, node_code) DO NOTHING
    RETURNING id
  `) as { id: string }[];

  if (!rows[0]) return null;

  await audit(tx, actor, {
    action: "node_created",
    nodeId: rows[0].id,
    severity: "warning",
    message: "A sync node was created; it signs only with its own key.",
    attributes: { nodeCode: input.nodeCode, scheme: "node-v2" }
  });

  return { nodeId: rows[0].id };
}

type AdminNodeRow = {
  id: string;
  node_code: string;
  status: string;
  auth_scheme: string;
  registration: "legacy" | "self" | "admin";
};

/**
 * The node, locked against another change of it until the transaction ends.
 * `NO KEY` so that the foreign key checks of a running sync request pass.
 */
export async function lockSyncNode(
  tx: Bun.SQL,
  tenantId: string,
  nodeId: string
): Promise<AdminNodeRow | null> {
  const rows = (await tx`
    SELECT id, node_code, status, auth_scheme, registration
    FROM awcms_sync_nodes
    WHERE tenant_id = ${tenantId} AND id = ${nodeId}
    FOR NO KEY UPDATE
  `) as AdminNodeRow[];

  return rows[0] ?? null;
}

/**
 * ADR-0200 section 1: a node registered by a request is activated only once it
 * has its own key. The refusal to send, or `null`.
 */
export async function activationRefusal(
  tx: Bun.SQL,
  tenantId: string,
  node: AdminNodeRow
): Promise<Response | null> {
  if (node.status === "active" || node.registration !== "self") return null;

  const live = await tx`
    SELECT 1 FROM awcms_sync_node_keys
    WHERE tenant_id = ${tenantId} AND node_id = ${node.id}
      AND revoked_at IS NULL AND (retire_at IS NULL OR retire_at > now())
    LIMIT 1
  `;

  return live.length > 0
    ? null
    : fail(
        409,
        "SYNC_NODE_HAS_NO_KEY",
        "Issue a key for this sync node before activating it."
      );
}

/**
 * ADR-0200, owner decision 2027-01-02: activating a node that registered itself
 * ends its use of the shared secret in the same UPDATE, so that nobody who
 * holds that secret can speak for the node before its key is first used.
 * The move is audited; activating any other node changes the status only.
 */
export async function activateSyncNode(
  tx: Bun.SQL,
  actor: SyncNodeAdminActor,
  node: AdminNodeRow
): Promise<void> {
  const move =
    node.status !== "active" &&
    node.registration === "self" &&
    node.auth_scheme === "shared";

  await tx`
    UPDATE awcms_sync_nodes
    SET status = 'active',
        auth_scheme = CASE WHEN ${move} THEN 'node-v2' ELSE auth_scheme END,
        updated_at = now()
    WHERE tenant_id = ${actor.tenantId} AND id = ${node.id}
  `;

  if (!move) return;

  await audit(tx, actor, {
    action: "node_auth_scheme_raised",
    nodeId: node.id,
    severity: "warning",
    message:
      "A sync node was activated and now signs only with its own key (node-v2).",
    attributes: { previousScheme: node.auth_scheme, scheme: "node-v2" }
  });
}

/**
 * A code may be changed only to repair one that cannot sign version 3
 * (non printable ASCII); the keys are bound to the node id and stay valid.
 */
export async function renameSyncNodeCode(
  tx: Bun.SQL,
  actor: SyncNodeAdminActor,
  node: AdminNodeRow,
  nodeCode: string
): Promise<Response | null> {
  if (SYNC_NODE_CODE_PATTERN.test(node.node_code)) {
    return fail(
      409,
      "SYNC_NODE_CODE_IMMUTABLE",
      "The code of this sync node can sign version 3 and cannot be changed."
    );
  }

  const taken = await tx`
    SELECT 1 FROM awcms_sync_nodes
    WHERE tenant_id = ${actor.tenantId} AND node_code = ${nodeCode}
  `;

  if (taken.length > 0) return syncNodeCodeTaken();

  await tx`
    UPDATE awcms_sync_nodes SET node_code = ${nodeCode}, updated_at = now()
    WHERE tenant_id = ${actor.tenantId} AND id = ${node.id}
  `;

  await audit(tx, actor, {
    action: "node_code_changed",
    nodeId: node.id,
    severity: "warning",
    message: "The code of a sync node was changed.",
    attributes: { previousNodeCode: node.node_code, nodeCode }
  });

  return null;
}

export function syncNodeCodeTaken(): Response {
  return fail(
    409,
    "SYNC_NODE_CODE_TAKEN",
    "A sync node with this code already exists."
  );
}

/** Metadata only: `awcms_app` cannot select the ciphertext at all. */
export async function listSyncNodeKeys(
  tx: Bun.SQL,
  tenantId: string,
  nodeId: string
): Promise<{ authScheme: string; keys: SyncNodeKeyView[] } | null> {
  const node = (await tx`
    SELECT auth_scheme FROM awcms_sync_nodes
    WHERE tenant_id = ${tenantId} AND id = ${nodeId}
  `) as { auth_scheme: string }[];

  if (!node[0]) return null;

  const rows = (await tx`
    SELECT id, overlap_days, created_at, created_by, first_used_at,
           last_used_at, retire_at, revoked_at, revoked_by, revoke_reason
    FROM awcms_sync_node_keys
    WHERE tenant_id = ${tenantId} AND node_id = ${nodeId}
    ORDER BY created_at DESC, id
    LIMIT 100
  `) as Record<string, unknown>[];

  const keys = rows.map((row) => ({
    keyId: String(row.id),
    overlapDays: Number(row.overlap_days),
    createdAt: row.created_at as Date,
    createdBy: String(row.created_by),
    firstUsedAt: (row.first_used_at as Date | null) ?? null,
    lastUsedAt: (row.last_used_at as Date | null) ?? null,
    retireAt: (row.retire_at as Date | null) ?? null,
    revokedAt: (row.revoked_at as Date | null) ?? null,
    revokedBy: (row.revoked_by as string | null) ?? null,
    revokeReason: (row.revoke_reason as string | null) ?? null
  }));

  return { authScheme: node[0].auth_scheme, keys };
}

/**
 * Issues one key. A key past its overlap is revoked first, so that it gives its
 * slot back and its ciphertext is erased. The returned `key` is the only copy in
 * clear text that will ever exist.
 */
export async function issueSyncNodeKey(
  tx: Bun.SQL,
  actor: SyncNodeAdminActor,
  nodeId: string,
  overlapDays: number,
  ring: KeyRing
): Promise<Response | { keyId: string; key: string; overlapDays: number }> {
  const node = await lockSyncNode(tx, actor.tenantId, nodeId);

  if (!node) return syncNodeNotFound();

  const expired = (await tx`
    UPDATE awcms_sync_node_keys
    SET revoked_at = now(), revoked_by = ${actor.tenantUserId},
        revoke_reason = ${EXPIRED_REASON}, ciphertext = NULL,
        ring_key_id = NULL
    WHERE tenant_id = ${actor.tenantId} AND node_id = ${node.id}
      AND revoked_at IS NULL AND retire_at <= now()
    RETURNING id
  `) as { id: string }[];

  for (const row of expired) {
    await audit(tx, actor, {
      action: "node_key_revoked",
      nodeId: node.id,
      severity: "info",
      message: "An ended sync node key was erased.",
      attributes: { keyId: row.id, reason: EXPIRED_REASON }
    });
  }

  const used = (await tx`
    SELECT slot FROM awcms_sync_node_keys
    WHERE tenant_id = ${actor.tenantId} AND node_id = ${node.id}
      AND revoked_at IS NULL
  `) as { slot: number }[];
  const slot = SYNC_NODE_KEY_SLOTS.find(
    (candidate) => !used.some((row) => Number(row.slot) === candidate)
  );

  if (slot === undefined) {
    return fail(
      409,
      "SYNC_NODE_KEY_LIMIT",
      "This sync node already has two live keys. Revoke one first."
    );
  }

  const keyId = randomUUID();
  const key = `awcmsn_${keyId.replaceAll("-", "")}_${randomBytes(32).toString("base64url")}`;
  const ciphertext = encryptField(
    key,
    // Lower case, as `readLiveSyncNodeKeys` binds it; the node id is the text
    // the database returned.
    syncNodeKeyFieldContext(actor.tenantId.toLowerCase(), node.id, keyId),
    ring
  );

  await tx`
    INSERT INTO awcms_sync_node_keys
      (id, tenant_id, node_id, slot, ciphertext, ring_key_id, overlap_days,
       created_by)
    VALUES
      (${keyId}, ${actor.tenantId}, ${node.id}, ${slot}, ${ciphertext},
       ${ciphertext.split(":")[1]!}, ${overlapDays}, ${actor.tenantUserId})
  `;

  await audit(tx, actor, {
    action: "node_key_issued",
    nodeId: node.id,
    severity: "warning",
    message: "A sync node key was issued (value not recorded).",
    attributes: { keyId, overlapDays }
  });

  return { keyId, key, overlapDays };
}

/** Takes effect at the next request of the node; the ciphertext is erased. */
export async function revokeSyncNodeKey(
  tx: Bun.SQL,
  actor: SyncNodeAdminActor,
  nodeId: string,
  keyId: string,
  reason: string
): Promise<
  | Response
  | { nodeId: string; keyId: string; revoked: true; authScheme: string }
> {
  const rows = await tx`
    UPDATE awcms_sync_node_keys
    SET revoked_at = now(), revoked_by = ${actor.tenantUserId},
        revoke_reason = ${reason}, ciphertext = NULL, ring_key_id = NULL
    WHERE tenant_id = ${actor.tenantId} AND node_id = ${nodeId}
      AND id = ${keyId} AND revoked_at IS NULL
    RETURNING id
  `;

  if (rows.length === 0) {
    const existing = await tx`
      SELECT 1 FROM awcms_sync_node_keys
      WHERE tenant_id = ${actor.tenantId} AND node_id = ${nodeId}
        AND id = ${keyId}
    `;

    return existing.length > 0
      ? fail(
          409,
          "SYNC_NODE_KEY_ALREADY_REVOKED",
          "This sync node key is already revoked."
        )
      : fail(404, "RESOURCE_NOT_FOUND", "Sync node key not found.");
  }

  await audit(tx, actor, {
    action: "node_key_revoked",
    nodeId,
    severity: "warning",
    message: "A sync node key was revoked.",
    attributes: { keyId, reason }
  });

  const node = (await tx`
    SELECT auth_scheme FROM awcms_sync_nodes
    WHERE tenant_id = ${actor.tenantId} AND id = ${nodeId}
  `) as { auth_scheme: string }[];

  return { nodeId, keyId, revoked: true, authScheme: node[0]!.auth_scheme };
}

/**
 * Section 5: an administrator lets a node use the shared secret again. A node
 * that was created by an administrator never used it and cannot.
 */
export async function setSyncNodeShared(
  tx: Bun.SQL,
  actor: SyncNodeAdminActor,
  nodeId: string,
  reason: string
): Promise<Response | { nodeId: string; authScheme: "shared" }> {
  const node = await lockSyncNode(tx, actor.tenantId, nodeId);

  if (!node) return syncNodeNotFound();

  if (node.registration === "admin") {
    return fail(
      409,
      "SYNC_NODE_NEVER_SHARED",
      "This sync node was created with its own key and never uses the shared secret."
    );
  }

  if (node.auth_scheme === "shared") {
    return fail(
      409,
      "SYNC_NODE_ALREADY_SHARED",
      "This sync node already accepts the shared secret."
    );
  }

  await tx`
    UPDATE awcms_sync_nodes SET auth_scheme = 'shared', updated_at = now()
    WHERE tenant_id = ${actor.tenantId} AND id = ${node.id}
  `;

  await audit(tx, actor, {
    action: "node_auth_scheme_reset",
    nodeId: node.id,
    severity: "warning",
    message: "An administrator set a sync node back to the shared secret.",
    attributes: { previousScheme: node.auth_scheme, reason }
  });

  return { nodeId: node.id, authScheme: "shared" };
}

export function syncNodeNotFound(): Response {
  return fail(404, "RESOURCE_NOT_FOUND", "Sync node not found.");
}
