/**
 * The database guard of ADR-0181 section 1 (Issue #1739): a pipeline's business
 * scope is immutable once a lead references it, for EVERY role.
 *
 * A lead's scope is its pipeline's `(scope_type, scope_id)`; the lead's pipeline
 * id is already immutable (`sql/344`). This is the other half: without it the
 * lead's scope is only as stable as a column nobody guarded, and a silent move
 * would re-home every lead of the pipeline to holders who were never granted
 * them.
 *
 * Logs in as the roles themselves (ephemeral database, world 1 of the
 * harness): the non-superuser `awcms_app` the runtime uses, and the table OWNER
 * (a trigger, unlike a REVOKE, binds the owner). Both run inside the tenant's
 * context, where row-level security shows them the pipeline and its leads.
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
  assertRejected,
  getAdminSql,
  getAppRoleSql,
  getOwnerSql,
  integrationEnabled,
  resetDatabase,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import { withTenantOrThrow } from "../../src/lib/database/tenant-context";

const TENANT = "a1739000-0000-4000-8000-0000000000a1";
const USER = "a1739000-0000-4000-8000-0000000000a2";
const OFFICE_ONE = "a1739000-0000-4000-8000-0000000000e1";
const OFFICE_TWO = "a1739000-0000-4000-8000-0000000000e2";
let withLead = "";
let withoutLead = "";

async function seed(): Promise<void> {
  const admin = getAdminSql();

  await admin`
    INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
    VALUES (${TENANT}, 'crm-scope-guard', 'CRM scope guard')
  `;
  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', 'Guard person') RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile[0]!.id}, 'crm-scope-guard@example.test', 'x')
    RETURNING id
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
    VALUES (${USER}, ${TENANT}, ${identity[0]!.id})
  `;

  // The revision and its first stage reference each other and the integrity
  // triggers make a published revision immutable, so the fixture is written in
  // ONE transaction with triggers off (superuser seed only; every assertion
  // below runs as the role under test, with the triggers ON).
  await admin.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;

    for (const [code, name] of [
      ["with-lead", "Has a lead"],
      ["without-lead", "Has none"]
    ] as const) {
      const pipeline = (await tx`
        INSERT INTO awcms_crm_pipelines
          (tenant_id, code, name, scope_type, scope_id, current_revision_number)
        VALUES (${TENANT}, ${code}, ${name}, 'office', ${OFFICE_ONE}, 1)
        RETURNING id
      `) as { id: string }[];
      const id = pipeline[0]!.id;
      const revision = (await tx`
        INSERT INTO awcms_crm_pipeline_revisions
          (tenant_id, pipeline_id, revision_number, initial_stage_key,
           definition_hash, published_by)
        VALUES (${TENANT}, ${id}, 1, 'new_lead', ${"0".repeat(64)}, ${USER})
        RETURNING id
      `) as { id: string }[];

      await tx`
        INSERT INTO awcms_crm_pipeline_stages
          (tenant_id, revision_id, stage_key, name, position, category)
        VALUES (${TENANT}, ${revision[0]!.id}, 'new_lead', 'New', 1, 'new')
      `;

      if (code === "with-lead") {
        withLead = id;
        await tx`
          INSERT INTO awcms_crm_leads
            (tenant_id, pipeline_id, revision_id, stage_key, stage_category,
             display_name)
          VALUES (${TENANT}, ${id}, ${revision[0]!.id}, 'new_lead', 'new',
                  'Guarded prospect')
        `;
      } else {
        withoutLead = id;
      }
    }
  });
}

const suite = integrationEnabled ? describe : describe.skip;

suite(
  "crm_leads pipeline scope guard (Issue #1739, ADR-0181 section 1)",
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

    const moveScope = (id: string) => (tx: Bun.SQL) =>
      tx`
      UPDATE awcms_crm_pipelines
      SET scope_type = 'office', scope_id = ${OFFICE_TWO}
      WHERE tenant_id = ${TENANT} AND id = ${id}
    `;

    test("as the runtime role, the scope of a pipeline that has a lead cannot change", async () => {
      if (!appRoleActivated) {
        console.warn("SKIP awcms_app assertion: role not activated.");
        return;
      }

      const failure = await assertRejected(
        withTenantOrThrow(getAppRoleSql(), TENANT, async (tx) => {
          await moveScope(withLead)(tx);
        }),
        "a scope change of a pipeline that has a lead"
      );

      expect((failure as { errno?: string }).errno).toBe("23514");
      expect(failure.message).toContain("immutable");
    });

    test("as the table OWNER too (a trigger binds the owner, a REVOKE does not)", async () => {
      const failure = await assertRejected(
        withTenantOrThrow(getOwnerSql(), TENANT, async (tx) => {
          await moveScope(withLead)(tx);
        }),
        "a scope change of a pipeline that has a lead, by the owner"
      );

      expect((failure as { errno?: string }).errno).toBe("23514");
    });

    test("clearing the scope of a pipeline that has a lead is a change too", async () => {
      const failure = await assertRejected(
        withTenantOrThrow(getOwnerSql(), TENANT, async (tx) => {
          await tx`
          UPDATE awcms_crm_pipelines SET scope_type = NULL, scope_id = NULL
          WHERE tenant_id = ${TENANT} AND id = ${withLead}
        `;
        }),
        "clearing the scope of a pipeline that has a lead"
      );

      expect((failure as { errno?: string }).errno).toBe("23514");
    });

    test("a pipeline with no lead can still be corrected, and a pipeline with leads can still change everything else", async () => {
      await withTenantOrThrow(getOwnerSql(), TENANT, async (tx) => {
        await moveScope(withoutLead)(tx);
        await tx`
        UPDATE awcms_crm_pipelines SET name = 'Renamed', version = version + 1
        WHERE tenant_id = ${TENANT} AND id = ${withLead}
      `;
        // The same scope written again is not a change.
        await tx`
        UPDATE awcms_crm_pipelines
        SET scope_type = 'office', scope_id = ${OFFICE_ONE}
        WHERE tenant_id = ${TENANT} AND id = ${withLead}
      `;
      });

      const rows = (await getAdminSql()`
      SELECT id, scope_id::text AS scope_id, name FROM awcms_crm_pipelines
      WHERE tenant_id = ${TENANT} ORDER BY code
    `) as { id: string; scope_id: string; name: string }[];
      const byId = new Map(rows.map((row) => [row.id, row]));

      expect(byId.get(withoutLead)!.scope_id).toBe(OFFICE_TWO);
      expect(byId.get(withLead)!.scope_id).toBe(OFFICE_ONE);
      expect(byId.get(withLead)!.name).toBe("Renamed");
    });
  }
);
