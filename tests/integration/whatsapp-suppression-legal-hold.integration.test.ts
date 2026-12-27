/**
 * A legal hold keeps the entries of the WhatsApp suppression list: removing
 * one by hand is a hard delete, so it is refused while a hold applies. Through
 * the REAL route handler against a real PostgreSQL.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  ensureHandlerDatabaseReady,
  integrationEnabled,
  resetHandlerDatabase,
  teardownHandlerDatabase
} from "./harness";
import {
  createCrmFixture,
  restoreCrmEnv,
  useCrmEnv
} from "./crm-leads-fixture";
import { DELETE as removeSuppression } from "../../src/pages/api/v1/whatsapp/suppressions/[id]";

const fx = createCrmFixture("suppression-hold");
const { call, admin } = fx;

let world: Awaited<ReturnType<typeof fx.buildBase>>;

async function suppression(): Promise<string> {
  const rows = (await admin()`
    INSERT INTO awcms_whatsapp_suppressions
      (tenant_id, recipient_hash, recipient_masked, reason)
    VALUES (${world.tenantId}, ${crypto.randomUUID()}, '***0001', 'manual')
    RETURNING id
  `) as { id: string }[];

  return rows[0]!.id;
}

const remove = (id: string) =>
  call(removeSuppression, {
    method: "DELETE",
    path: `/api/v1/whatsapp/suppressions/${id}`,
    params: { id },
    token: world.owner.token
  });

const exists = async (id: string) =>
  (
    (await admin()`
    SELECT 1 FROM awcms_whatsapp_suppressions WHERE id = ${id}
  `) as unknown[]
  ).length === 1;

const suite = integrationEnabled ? describe : describe.skip;

suite("a legal hold keeps a WhatsApp suppression", () => {
  beforeAll(async () => {
    if (!(await ensureHandlerDatabaseReady())) return;

    useCrmEnv();
    await resetHandlerDatabase();
    world = await fx.buildBase("suppression-hold");
  });

  afterAll(async () => {
    restoreCrmEnv();
    await teardownHandlerDatabase();
  });

  test.each([
    ["a tenant-wide hold", null],
    ["a hold on the list", "whatsapp_delivery.whatsapp_suppressions"]
  ])("%s refuses the removal until it is released", async (_, key) => {
    if (!world) return;
    const id = await suppression();
    await admin()`
      INSERT INTO awcms_data_lifecycle_legal_holds
        (tenant_id, descriptor_key, scope_description, reason,
         authority_reference, requested_by)
      VALUES (${world.tenantId}, ${key}, 'scope', 'reason long enough',
              'ref-1', ${world.owner.tenantUserId})
    `;

    const refused = await remove(id);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error!.code).toBe("LEGAL_HOLD_ACTIVE");
    expect(await exists(id)).toBe(true);
    // An entry that does not exist is not reported as held.
    expect((await remove(crypto.randomUUID())).status).toBe(404);
    const audit = (await admin()`
      SELECT severity FROM awcms_audit_events
      WHERE tenant_id = ${world.tenantId} AND resource_id = ${id}
        AND action = 'whatsapp_suppression.delete_refused_legal_hold'
    `) as unknown[];
    expect(audit).toEqual([{ severity: "warning" }]);

    await admin()`
      UPDATE awcms_data_lifecycle_legal_holds
      SET status = 'released', released_at = now(), released_by = requested_by,
          release_reason = 'done'
      WHERE tenant_id = ${world.tenantId} AND status = 'active'
    `;
    expect((await remove(id)).status).toBe(200);
    expect(await exists(id)).toBe(false);
  });
});
