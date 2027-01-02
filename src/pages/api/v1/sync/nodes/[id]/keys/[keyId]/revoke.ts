import { defineTenantRoute } from "../../../../../../../../modules/_shared/tenant-route";
import {
  revokeSyncNodeKey,
  runSyncNodeIdempotent
} from "../../../../../../../../modules/sync-storage/application/sync-node-admin";
import {
  readSyncAdminBody,
  readSyncIdempotencyKey,
  readSyncPathId
} from "../../../../../../../../modules/sync-storage/application/sync-node-admin-request";
import { validateReasonInput } from "../../../../../../../../modules/sync-storage/domain/node-keys";

type Prepared = {
  nodeId: string;
  keyId: string;
  reason: string;
  idempotencyKey: string;
};

/**
 * `POST /api/v1/sync/nodes/{id}/keys/{keyId}/revoke`. No MFA enrolment and no
 * step-up (ADR-0200 section 8): a revocation is not slowed down in an incident.
 */
export const POST = defineTenantRoute<Prepared>({
  rateLimit: { class: "sensitive_write" },
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const nodeId = readSyncPathId(params.id, "id");

    if (nodeId instanceof Response) return nodeId;

    const keyId = readSyncPathId(params.keyId, "keyId");

    if (keyId instanceof Response) return keyId;

    const idempotencyKey = readSyncIdempotencyKey(request);

    if (idempotencyKey instanceof Response) return idempotencyKey;

    const body = await readSyncAdminBody(request, validateReasonInput);

    return body instanceof Response
      ? body
      : { nodeId, keyId, idempotencyKey, ...body.value };
  },
  authorize: {
    moduleKey: "sync_storage",
    activityCode: "node_keys",
    action: "revoke"
  },
  handler: async ({ tx, tenantId, auth, locals, prepared }) => {
    const actor = {
      tenantId,
      tenantUserId: auth.context.tenantUserId,
      correlationId: locals.correlationId
    };
    const { nodeId, keyId, reason, idempotencyKey } = prepared;

    return runSyncNodeIdempotent(
      tx,
      actor,
      "sync_node_key_revoke",
      idempotencyKey,
      { nodeId, keyId, reason },
      async () => {
        const revoked = await revokeSyncNodeKey(
          tx,
          actor,
          nodeId,
          keyId,
          reason
        );

        return revoked instanceof Response
          ? revoked
          : { status: 200, data: revoked };
      }
    );
  }
});
