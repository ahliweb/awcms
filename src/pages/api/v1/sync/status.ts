import type { APIRoute } from "astro";
import { ok } from "../../../../modules/_shared/api-response";
import { handleSyncRequest } from "../../../../modules/sync-storage/application/sync-request";

export const GET: APIRoute = ({ request }) =>
  handleSyncRequest(request, {
    path: "/api/v1/sync/status",
    method: "GET",
    prepare: () => null,
    async work({ tx, node }) {
      const rows = await tx`
      SELECT node_code, status, last_pushed_at, last_pulled_at, last_pull_sequence
      FROM awcms_sync_nodes
      WHERE id = ${node.id}
    `;
      const row = rows[0] as {
        node_code: string;
        status: string;
        last_pushed_at: Date | null;
        last_pulled_at: Date | null;
        last_pull_sequence: string | number;
      };

      return ok({
        nodeCode: row.node_code,
        status: row.status,
        lastPushedAt: row.last_pushed_at?.toISOString(),
        lastPulledAt: row.last_pulled_at?.toISOString(),
        checkpoint: Number(row.last_pull_sequence)
      });
    }
  });
