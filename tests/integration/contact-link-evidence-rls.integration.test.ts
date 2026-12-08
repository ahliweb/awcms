/**
 * `awcms_contact_link_evidence` as the REAL runtime roles (Issue #1500).
 *
 * `contact-link-evidence.integration.test.ts` drives the handler database,
 * where the connection may be a superuser and RLS cannot be observed. This file
 * runs on world 1 as the non-superuser `awcms_app` (and `awcms_worker`) and
 * proves what only the database can: the tenant policy, the absent DELETE grant,
 * the worker's absent access, and the integrity trigger against the runtime
 * role.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test
} from "bun:test";

import {
  appRoleActivated,
  getAdminSql,
  getAppRoleSql,
  getWorkerRoleSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";

const TENANT_A = "a1500000-0000-4000-8000-0000000000a1";
const TENANT_B = "a1500000-0000-4000-8000-0000000000b1";
const USER_A = "a1500000-0000-4000-8000-0000000000a2";
const USER_B = "a1500000-0000-4000-8000-0000000000b2";
const ACCOUNT = "a1500000-0000-4000-8000-0000000000c1";
let leadId = "";
let evidenceId = "";

async function seed(): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${TENANT_A}, 'links-rls-a', 'Links RLS A'),
           (${TENANT_B}, 'links-rls-b', 'Links RLS B')
  `;

  for (const [id, tenant, label] of [
    [USER_A, TENANT_A, "a"],
    [USER_B, TENANT_B, "b"]
  ] as const) {
    const profile = (await admin`
      INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
      VALUES (${tenant}, 'person', ${`Profile ${label}`})
      RETURNING id
    `) as { id: string }[];
    const identity = (await admin`
      INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
      VALUES (${tenant}, ${profile[0]!.id}, ${`links-rls-${label}@example.test`}, 'x')
      RETURNING id
    `) as { id: string }[];
    await admin`
      INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
      VALUES (${id}, ${tenant}, ${identity[0]!.id})
    `;
  }

  // The lead's pipeline revision is immutable and cross-referenced, so the
  // fixture is one superuser transaction with triggers off; every assertion
  // below is by awcms_app or awcms_worker.
  await admin.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    const pipeline = (await tx`
      INSERT INTO awcms_crm_pipelines (tenant_id, code, name, current_revision_number)
      VALUES (${TENANT_A}, 'rls-pipe', 'RLS pipeline', 1)
      RETURNING id
    `) as { id: string }[];
    const revision = (await tx`
      INSERT INTO awcms_crm_pipeline_revisions
        (tenant_id, pipeline_id, revision_number, initial_stage_key,
         definition_hash, published_by)
      VALUES (${TENANT_A}, ${pipeline[0]!.id}, 1, 'new_lead',
              ${"0".repeat(64)}, ${USER_A})
      RETURNING id
    `) as { id: string }[];

    await tx`
      INSERT INTO awcms_crm_pipeline_stages
        (tenant_id, revision_id, stage_key, name, position, category)
      VALUES (${TENANT_A}, ${revision[0]!.id}, 'new_lead', 'New', 1, 'new')
    `;

    const lead = (await tx`
      INSERT INTO awcms_crm_leads
        (tenant_id, pipeline_id, revision_id, stage_key, stage_category)
      VALUES (${TENANT_A}, ${pipeline[0]!.id}, ${revision[0]!.id}, 'new_lead', 'new')
      RETURNING id
    `) as { id: string }[];

    leadId = lead[0]!.id;

    const evidence = (await tx`
      INSERT INTO awcms_contact_link_evidence
        (tenant_id, lead_id, channel_account_id, contact_ref, method,
         provenance_ref, occurred_at, recorded_by)
      VALUES (${TENANT_A}, ${leadId}, ${ACCOUNT}, 'contact:rls', 'first_party_form',
              'form:1', now(), ${USER_A})
      RETURNING id
    `) as { id: string }[];

    evidenceId = evidence[0]!.id;
  });
}

async function refused(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return String((error as Error).message);
  }

  throw new Error("expected the statement to be refused");
}

const suite = integrationEnabled ? describe : describe.skip;

suite(
  "contact_link_evidence: RLS and grants as the runtime roles (#1500)",
  () => {
    beforeAll(async () => {
      await setupIntegrationDatabase();
    });

    afterAll(async () => {
      await teardownIntegrationDatabase();
    });

    beforeEach(async () => {
      await resetDatabase();
      await seed();
    });

    test("tenant B sees nothing of tenant A, cannot write into it, and cannot change its rows", async () => {
      if (!appRoleActivated) {
        console.warn("SKIP awcms_app RLS assertion: role not activated.");
        return;
      }

      const app = getAppRoleSql();
      // Control: the right tenant sees its row, so the empties below are the
      // policy's doing and not a broken fixture.
      const own = await withTenantOrThrow(
        app,
        TENANT_A,
        async (tx) =>
          (await tx`SELECT count(*)::int AS n FROM awcms_contact_link_evidence`) as {
            n: number;
          }[]
      );

      expect(own[0]!.n).toBe(1);

      const foreign = await withTenantOrThrow(
        app,
        TENANT_B,
        async (tx) =>
          (await tx`SELECT count(*)::int AS n FROM awcms_contact_link_evidence`) as {
            n: number;
          }[]
      );

      expect(foreign[0]!.n).toBe(0);

      // WITH CHECK: tenant B's context cannot insert a row naming tenant A.
      const insert = await refused(() =>
        withTenantOrThrow(
          app,
          TENANT_B,
          (tx) => tx`
          INSERT INTO awcms_contact_link_evidence
            (tenant_id, lead_id, channel_account_id, contact_ref, method,
             provenance_ref, occurred_at, recorded_by)
          VALUES (${TENANT_A}, ${leadId}, ${ACCOUNT}, 'contact:planted',
                  'first_party_form', 'form:2', now(), ${USER_A})
        `
        )
      );

      expect(insert).toContain("row-level security");

      // USING: tenant B's revoke of tenant A's row touches nothing.
      const updated = await withTenantOrThrow(
        app,
        TENANT_B,
        async (tx) =>
          (await tx`
          UPDATE awcms_contact_link_evidence
          SET revoked_at = now(), revoked_by = ${USER_B}, revoke_reason = 'wrong_person'
          WHERE id = ${evidenceId}
          RETURNING id
        `) as { id: string }[]
      );

      expect(updated).toEqual([]);

      const still = (await getAdminSql()`
      SELECT revoked_at FROM awcms_contact_link_evidence WHERE id = ${evidenceId}
    `) as { revoked_at: Date | null }[];

      expect(still[0]!.revoked_at).toBeNull();
    });

    test("the runtime role cannot delete or truncate, and the trigger refuses a rewrite even in its own tenant", async () => {
      if (!appRoleActivated) {
        console.warn("SKIP awcms_app grant assertion: role not activated.");
        return;
      }

      const app = getAppRoleSql();

      expect(
        await refused(() =>
          withTenantOrThrow(
            app,
            TENANT_A,
            (tx) =>
              tx`DELETE FROM awcms_contact_link_evidence WHERE id = ${evidenceId}`
          )
        )
      ).toContain("permission denied");
      expect(
        await refused(() =>
          withTenantOrThrow(
            app,
            TENANT_A,
            (tx) => tx`TRUNCATE awcms_contact_link_evidence`
          )
        )
      ).toContain("permission denied");
      expect(
        await refused(() =>
          withTenantOrThrow(
            app,
            TENANT_A,
            (tx) => tx`
            UPDATE awcms_contact_link_evidence
            SET lead_id = lead_id, method = 'reply_to_addressed_message'
            WHERE id = ${evidenceId}
          `
          )
        )
      ).toContain("keeps what was recorded");
    });

    test("the TRUNCATE trigger refuses a role that holds the privilege (a superuser operator is exempt)", async () => {
      const probe = `awcms_trunc_probe_${Date.now()}`;
      const admin = getAdminSql();

      await admin.unsafe(`CREATE ROLE "${probe}" NOLOGIN`);

      try {
        await admin.unsafe(
          `GRANT TRUNCATE ON awcms_contact_link_evidence TO "${probe}"`
        );

        const message = await refused(() =>
          admin.begin(async (tx) => {
            await tx.unsafe(`SET LOCAL ROLE "${probe}"`);
            await tx.unsafe("TRUNCATE awcms_contact_link_evidence");
          })
        );

        expect(message).toContain("never deleted");

        const kept = (await admin`
          SELECT count(*)::int AS n FROM awcms_contact_link_evidence
        `) as { n: number }[];

        expect(kept[0]!.n).toBe(1);
      } finally {
        await admin.unsafe(
          `REVOKE ALL ON awcms_contact_link_evidence FROM "${probe}"`
        );
        await admin.unsafe(`DROP ROLE IF EXISTS "${probe}"`);
      }
    });

    test("the worker role reads seven columns (tenant, cursor, and the five of the contact-to-lead lookup, sql/970) and nothing else", async () => {
      if (!workerRoleActivated) {
        console.warn("SKIP awcms_worker grant assertion: role not activated.");
        return;
      }

      const worker = getWorkerRoleSql();
      // A plain transaction per statement: the tenant-context helper trips the
      // client's circuit breaker after a few expected `permission denied`s.
      const asWorker = (statement: string) =>
        worker.begin(async (tx) => {
          await tx`SELECT set_config('app.current_tenant_id', ${TENANT_A}, true)`;

          return tx.unsafe(statement);
        });
      const counted = (await asWorker(
        `SELECT count(*)::int AS n FROM awcms_contact_link_evidence
         WHERE tenant_id = '${TENANT_A}' AND recorded_at <= now()`
      )) as { n: number }[];

      expect(counted[0]!.n).toBe(1);

      // sql/970 (Issue #1485 O2, ADR-0187): the lookup columns, read-only.
      const lookup = (await asWorker(
        `SELECT lead_id, channel_account_id, contact_ref, revoked_at, erased_at
         FROM awcms_contact_link_evidence WHERE tenant_id = '${TENANT_A}'`
      )) as { lead_id: string }[];

      expect(lookup).toHaveLength(1);
      expect(lookup[0]!.lead_id).toBe(leadId);

      for (const statement of [
        "SELECT id FROM awcms_contact_link_evidence",
        "SELECT method FROM awcms_contact_link_evidence",
        "SELECT provenance_ref FROM awcms_contact_link_evidence",
        "SELECT occurred_at FROM awcms_contact_link_evidence",
        "SELECT recorded_by FROM awcms_contact_link_evidence",
        "SELECT revoked_by FROM awcms_contact_link_evidence",
        "SELECT revoke_reason FROM awcms_contact_link_evidence",
        "SELECT * FROM awcms_contact_link_evidence",
        `UPDATE awcms_contact_link_evidence SET revoked_at = now() WHERE id = '${evidenceId}'`
      ]) {
        expect(await refused(() => asWorker(statement))).toContain(
          "permission denied"
        );
      }
    });
  }
);
