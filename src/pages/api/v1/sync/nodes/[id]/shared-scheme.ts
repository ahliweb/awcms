import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { getMfaStatus } from "../../../../../../modules/identity-access/application/mfa";
import { requireStepUp } from "../../../../../../modules/identity-access/application/mfa-session-assurance";
import {
  runSyncNodeIdempotent,
  setSyncNodeShared
} from "../../../../../../modules/sync-storage/application/sync-node-admin";
import {
  readSyncAdminBody,
  readSyncIdempotencyKey,
  readSyncPathId
} from "../../../../../../modules/sync-storage/application/sync-node-admin-request";
import { validateReasonInput } from "../../../../../../modules/sync-storage/domain/node-keys";

type Prepared = { nodeId: string; reason: string; idempotencyKey: string };

/**
 * `POST /api/v1/sync/nodes/{id}/shared-scheme` (ADR-0200 section 5): lets a node
 * use the shared secret again. It widens what authenticates as the node, so it
 * takes the guard of the issue of a key: `node_keys.create` and a step-up.
 */
export const POST = defineTenantRoute<Prepared>({
  rateLimit: { class: "sensitive_write" },
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request, params }) => {
    const nodeId = readSyncPathId(params.id, "id");

    if (nodeId instanceof Response) return nodeId;

    const idempotencyKey = readSyncIdempotencyKey(request);

    if (idempotencyKey instanceof Response) return idempotencyKey;

    const body = await readSyncAdminBody(request, validateReasonInput);

    return body instanceof Response
      ? body
      : { nodeId, idempotencyKey, ...body.value };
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

    const actor = {
      tenantId,
      tenantUserId: auth.context.tenantUserId,
      correlationId: locals.correlationId
    };
    const { nodeId, reason, idempotencyKey } = prepared;

    return runSyncNodeIdempotent(
      tx,
      actor,
      "sync_node_shared_scheme",
      idempotencyKey,
      { nodeId, reason },
      async () => {
        const changed = await setSyncNodeShared(tx, actor, nodeId, reason);

        return changed instanceof Response
          ? changed
          : { status: 200, data: changed };
      }
    );
  }
});
