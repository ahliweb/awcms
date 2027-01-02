import type { APIRoute } from "astro";

import { fail, ok } from "../../../../../modules/_shared/api-response";
import { getDatabaseClient } from "../../../../../lib/database/client";
import { withTenant } from "../../../../../lib/database/tenant-context";
import { hashSessionToken } from "../../../../../lib/auth/session-token";
import {
  authorizeInTransaction,
  resolveAuthInputs
} from "../../../../../modules/identity-access/application/access-guard";
import { fetchSyncNodes } from "../../../../../modules/sync-storage/application/sync-directory";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import {
  createSyncNode,
  runSyncNodeIdempotent,
  syncNodeCodeTaken
} from "../../../../../modules/sync-storage/application/sync-node-admin";
import {
  readSyncAdminBody,
  readSyncIdempotencyKey
} from "../../../../../modules/sync-storage/application/sync-node-admin-request";
import { validateCreateSyncNodeInput } from "../../../../../modules/sync-storage/domain/node-keys";

const READ_GUARD = {
  moduleKey: "sync_storage",
  activityCode: "node_management",
  action: "read" as const
};

/**
 * Admin-facing (session-authenticated) list of sync nodes for the tenant —
 * distinct from the HMAC node-to-node endpoints (`/sync/push`, `/sync/pull`,
 * `/sync/status`), which are machine callers, not human admins.
 */
export const GET: APIRoute = async ({ request, cookies }) => {
  const { tenantId, token } = resolveAuthInputs(request, cookies);

  if (!tenantId) {
    return fail(400, "TENANT_REQUIRED", "Tenant header is required.");
  }

  if (!token) {
    return fail(401, "AUTH_REQUIRED", "Authentication required.");
  }

  const sql = getDatabaseClient();
  const tokenHash = hashSessionToken(token);
  const now = new Date();

  return withTenant(sql, tenantId, async (tx) => {
    const auth = await authorizeInTransaction(
      tx,
      tenantId,
      tokenHash,
      now,
      READ_GUARD
    );

    if (!auth.allowed) {
      return auth.denied;
    }

    const nodes = await fetchSyncNodes(tx, tenantId);

    return ok({ nodes });
  });
};

/**
 * `POST /api/v1/sync/nodes` (ADR-0200 section 1): a node that starts active on
 * `node-v2` and signs only with a key issued for it.
 */
export const POST = defineTenantRoute<{
  idempotencyKey: string;
  input: { nodeCode: string; nodeName: string };
}>({
  rateLimit: { class: "sensitive_write" },
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const idempotencyKey = readSyncIdempotencyKey(request);

    if (idempotencyKey instanceof Response) return idempotencyKey;

    const body = await readSyncAdminBody(request, validateCreateSyncNodeInput);

    return body instanceof Response
      ? body
      : { idempotencyKey, input: body.value };
  },
  authorize: {
    moduleKey: "sync_storage",
    activityCode: "node_management",
    action: "create"
  },
  handler: async ({ tx, tenantId, auth, locals, prepared }) => {
    const actor = {
      tenantId,
      tenantUserId: auth.context.tenantUserId,
      correlationId: locals.correlationId
    };

    return runSyncNodeIdempotent(
      tx,
      actor,
      "sync_node_create",
      prepared.idempotencyKey,
      prepared.input,
      async () => {
        const node = await createSyncNode(tx, actor, prepared.input);

        return node ? { status: 201, data: node } : syncNodeCodeTaken();
      }
    );
  }
});
