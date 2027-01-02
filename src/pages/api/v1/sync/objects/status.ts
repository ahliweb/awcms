import type { APIRoute } from "astro";
import { ok } from "../../../../../modules/_shared/api-response";
import { handleSyncRequest } from "../../../../../modules/sync-storage/application/sync-request";

const LIMIT = 100;

export const GET: APIRoute = ({ request }) =>
  handleSyncRequest(request, {
    path: "/api/v1/sync/objects/status",
    method: "GET",
    prepare: () => null,
    async work({ tx, tenantId, node }) {
      const rows = await tx`
      SELECT object_key, status, retry_count, next_retry_at, last_error, byte_size, requires_upload
      FROM awcms_object_sync_queue
      WHERE tenant_id = ${tenantId} AND node_id = ${node.id} AND status <> 'sent'
      ORDER BY created_at ASC
      LIMIT ${LIMIT}
    `;

      type QueueRow = {
        object_key: string;
        status: string;
        retry_count: string | number;
        next_retry_at: Date | null;
        last_error: string | null;
        byte_size: string | number;
        requires_upload: boolean;
      };

      const objects = (rows as QueueRow[]).map((row) => ({
        objectKey: row.object_key,
        status: row.status,
        retryCount: Number(row.retry_count),
        nextRetryAt: row.next_retry_at?.toISOString(),
        lastError: row.last_error ?? undefined,
        byteSize: Number(row.byte_size),
        requiresUpload: row.requires_upload
      }));

      return ok({ objects });
    }
  });
