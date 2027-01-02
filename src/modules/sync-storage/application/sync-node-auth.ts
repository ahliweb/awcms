/**
 * What a verified sync request does to a node and its keys (ADR-0200 sections 3,
 * 4, 5 and 6): find the key that signed, store the v3 nonce, record the use of
 * the key, move the node up its scheme and note the contact. Every function runs
 * inside the transaction of the request, so a rolled back request leaves none of
 * it behind.
 */
import {
  decryptFieldToString,
  type KeyRing
} from "../../../lib/security/field-encryption";
import { recordAuditEvent } from "../../logging/application/audit-log";
import { syncNodeKeyFieldContext } from "../domain/sync-node-key-ring";
import type { SyncAuthScheme } from "./sync-auth";
import { logSyncThrottled } from "./sync-log-throttle";

/** More than twice the largest time window: a timestamp may lie ahead by it. */
export const SYNC_NONCE_TTL_MINUTES = 30;

export type LiveSyncNodeKey = {
  /** The key id as the database returns it (with hyphens). */
  id: string;
  /** The 32 hex digits that the key text and the v3 header carry. */
  wireId: string;
  nodeId: string;
  /** The whole key text, `awcmsn_<key id>_<random>`. Never logged or returned. */
  text: string;
};

/**
 * The live keys (not revoked, not past their overlap) of one node of the
 * transaction tenant, decrypted. A key that does not decrypt with the ring is
 * left out and logged.
 */
export async function readLiveSyncNodeKeys(
  tx: Bun.SQL,
  tenantId: string,
  nodeCode: string,
  ring: KeyRing
): Promise<LiveSyncNodeKey[]> {
  const rows = (await tx`
    SELECT key_id::text AS key_id, node_id::text AS node_id, ciphertext
    FROM awcms_sync_node_keys_live(${tenantId}::uuid, ${nodeCode})
  `) as { key_id: string; node_id: string; ciphertext: string }[];
  const keys: LiveSyncNodeKey[] = [];

  for (const row of rows) {
    try {
      keys.push({
        id: row.key_id,
        wireId: row.key_id.replaceAll("-", ""),
        nodeId: row.node_id,
        text: decryptFieldToString(
          row.ciphertext,
          // The tenant id of the associated data is the text the database
          // returns, which is lower case; the header may not be.
          syncNodeKeyFieldContext(
            tenantId.toLowerCase(),
            row.node_id,
            row.key_id
          ),
          ring
        )
      });
    } catch {
      logSyncThrottled(
        "error",
        "sync.node_key_undecryptable",
        `${tenantId}:${row.key_id}`,
        { moduleKey: "sync_storage", tenantId, keyId: row.key_id }
      );
    }
  }

  return keys;
}

/** `false` when this node already used the nonce: the request is a replay. */
export async function storeSyncNonce(
  tx: Bun.SQL,
  tenantId: string,
  nodeId: string,
  nonce: string
): Promise<boolean> {
  const rows = await tx`
    INSERT INTO awcms_sync_node_nonces (tenant_id, node_id, nonce, expires_at)
    VALUES (
      ${tenantId}, ${nodeId}, ${nonce},
      now() + make_interval(mins => ${SYNC_NONCE_TTL_MINUTES})
    )
    ON CONFLICT (tenant_id, node_id, nonce) DO NOTHING
    RETURNING id
  `;

  return rows.length > 0;
}

/**
 * Records the use of a key. The first use starts the overlap: the keys that are
 * older than this one end `overlap_days` of THIS key from now (section 4).
 * Call it before any write of the node row, so that every request locks the key
 * rows first.
 */
export async function recordSyncKeyUse(
  tx: Bun.SQL,
  tenantId: string,
  nodeId: string,
  keyId: string
): Promise<void> {
  const first = (await tx`
    UPDATE awcms_sync_node_keys SET first_used_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${keyId}
      AND first_used_at IS NULL AND revoked_at IS NULL
    RETURNING overlap_days
  `) as { overlap_days: number }[];

  if (first[0]) {
    const days = Number(first[0].overlap_days);
    const retired = (await tx`
      UPDATE awcms_sync_node_keys
      SET retire_at = now() + make_interval(days => ${days})
      WHERE tenant_id = ${tenantId} AND node_id = ${nodeId}
        AND revoked_at IS NULL
        AND created_at < (
          SELECT created_at FROM awcms_sync_node_keys
          WHERE tenant_id = ${tenantId} AND id = ${keyId}
        )
        AND (retire_at IS NULL OR retire_at > now() + make_interval(days => ${days}))
      RETURNING id
    `) as { id: string }[];

    if (retired.length > 0) {
      await recordAuditEvent(tx, {
        tenantId,
        moduleKey: "sync_storage",
        action: "node_key_overlap_started",
        resourceType: "sync_node",
        resourceId: nodeId,
        severity: "info",
        message:
          "A sync node used its new key; the previous key now has an end date.",
        attributes: { nodeId, keyId, overlapDays: days }
      });
    }
  }

  await tx`
    UPDATE awcms_sync_node_keys SET last_used_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${keyId} AND revoked_at IS NULL
      AND (last_used_at IS NULL OR last_used_at < now() - interval '1 hour')
  `;
}

/**
 * Moves the node to the scheme its verified request used. It only goes up: the
 * condition names the schemes below the target, so a late request cannot take a
 * node back (section 5).
 */
export async function raiseSyncAuthScheme(
  tx: Bun.SQL,
  tenantId: string,
  nodeId: string,
  target: Exclude<SyncAuthScheme, "shared">,
  keyId: string
): Promise<void> {
  const lower =
    target === "node-v3" ? ["shared", "node-v2"] : (["shared"] as string[]);
  const rows = await tx`
    UPDATE awcms_sync_nodes SET auth_scheme = ${target}, updated_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${nodeId}
      AND auth_scheme = ANY(${tx.array(lower, "text")})
    RETURNING id
  `;

  if (rows.length === 0) return;

  await recordAuditEvent(tx, {
    tenantId,
    moduleKey: "sync_storage",
    action: "node_auth_scheme_raised",
    resourceType: "sync_node",
    resourceId: nodeId,
    severity: "info",
    message: `A sync node signed with its own key and now uses the scheme ${target}.`,
    attributes: { nodeId, keyId, scheme: target }
  });
}

/** `last_contact_at`, written at most once an hour. */
export async function recordSyncContact(
  tx: Bun.SQL,
  tenantId: string,
  nodeId: string
): Promise<void> {
  await tx`
    UPDATE awcms_sync_nodes SET last_contact_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${nodeId}
      AND (last_contact_at IS NULL OR last_contact_at < now() - interval '1 hour')
  `;
}

/** A right signature of a scheme the node left. Written at most once an hour. */
export async function recordOldSchemeRefusal(
  tx: Bun.SQL,
  tenantId: string,
  nodeId: string
): Promise<void> {
  await tx`
    UPDATE awcms_sync_nodes SET old_scheme_refused_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${nodeId}
      AND (old_scheme_refused_at IS NULL
           OR old_scheme_refused_at < now() - interval '1 hour')
  `;
}
