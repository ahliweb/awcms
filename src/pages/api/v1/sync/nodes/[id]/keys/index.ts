import { fail, ok } from "../../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../../modules/_shared/tenant-route";
import { getMfaStatus } from "../../../../../../../modules/identity-access/application/mfa";
import { requireStepUp } from "../../../../../../../modules/identity-access/application/mfa-session-assurance";
import {
  issueSyncNodeKey,
  listSyncNodeKeys,
  syncNodeNotFound
} from "../../../../../../../modules/sync-storage/application/sync-node-admin";
import {
  readSyncAdminBody,
  readSyncPathId
} from "../../../../../../../modules/sync-storage/application/sync-node-admin-request";
import { validateIssueSyncNodeKeyInput } from "../../../../../../../modules/sync-storage/domain/node-keys";
import { resolveSyncNodeKeyRing } from "../../../../../../../modules/sync-storage/domain/sync-node-key-ring";

/** `GET /api/v1/sync/nodes/{id}/keys`: metadata of the keys, never a key. */
export const GET = defineTenantRoute<{ nodeId: string }>({
  workClass: "interactive",
  prepare: ({ params }) => {
    const nodeId = readSyncPathId(params.id, "id");

    return nodeId instanceof Response ? nodeId : { nodeId };
  },
  authorize: {
    moduleKey: "sync_storage",
    activityCode: "node_management",
    action: "read"
  },
  handler: async ({ tx, tenantId, prepared }) => {
    const listed = await listSyncNodeKeys(tx, tenantId, prepared.nodeId);

    return listed === null ? syncNodeNotFound() : ok(listed);
  }
});

/**
 * `POST /api/v1/sync/nodes/{id}/keys` (ADR-0200 sections 1 and 8). HIGH-RISK:
 * `node_keys.create` (MFA enrolment required), a step-up, audited. The key is in
 * this response and nowhere else. It takes no `Idempotency-Key`: a stored
 * replay would have to store the key. A repeated request makes another key, up
 * to the limit of two.
 */
export const POST = defineTenantRoute<{
  nodeId: string;
  overlapDays: number;
}>({
  rateLimit: { class: "sensitive_write" },
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const nodeId = readSyncPathId(params.id, "id");

    if (nodeId instanceof Response) return nodeId;

    const body = await readSyncAdminBody(
      request,
      validateIssueSyncNodeKeyInput
    );

    return body instanceof Response ? body : { nodeId, ...body.value };
  },
  authorize: {
    moduleKey: "sync_storage",
    activityCode: "node_keys",
    action: "create"
  },
  handler: async ({ tx, tenantId, tokenHash, auth, now, locals, prepared }) => {
    const mfa = await getMfaStatus(tx, tenantId, auth.context.identityId);

    if (mfa.enabled) {
      const stepUp = await requireStepUp(tx, tenantId, tokenHash, now);

      if (!stepUp.ok) return stepUp.denied;
    }

    const ring = resolveSyncNodeKeyRing();

    if (!ring.ok) {
      return fail(
        503,
        "SYNC_NODE_KEYS_UNAVAILABLE",
        "This deployment has no key ring for sync node keys."
      );
    }

    const issued = await issueSyncNodeKey(
      tx,
      {
        tenantId,
        tenantUserId: auth.context.tenantUserId,
        correlationId: locals.correlationId
      },
      prepared.nodeId,
      prepared.overlapDays,
      ring
    );

    return issued instanceof Response
      ? issued
      : ok(issued, {}, { "cache-control": "private, no-store" });
  }
});
