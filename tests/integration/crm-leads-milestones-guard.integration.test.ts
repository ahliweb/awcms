/**
 * The database guards of the milestones (Issue #1680, `sql/800`), for EVERY role:
 * a recorded milestone is append-only, a milestone type is never deleted and
 * keeps its code, and the insert guard says "active type, evidence when the type
 * demands it" in the database itself.
 *
 * Logs in as the roles themselves (ephemeral database, world 1 of the harness):
 * the non-superuser `awcms_app` the runtime uses, and the table OWNER (a
 * trigger, unlike a REVOKE, binds the owner).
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

const TENANT = "a1680000-0000-4000-8000-0000000000a1";
const OTHER_TENANT = "a1680000-0000-4000-8000-0000000000b1";
const USER = "a1680000-0000-4000-8000-0000000000a2";
let leadId = "";
let otherLeadId = "";
let activeType = "";
let archivedType = "";
let strictType = "";
let milestone = "";
let withEvidence = "";

async function seedLead(tx: Bun.SQL, tenant: string, user: string) {
  const pipeline = (await tx`
    INSERT INTO awcms_crm_pipelines (tenant_id, code, name, current_revision_number)
    VALUES (${tenant}, 'ms-guard', 'Milestone guard', 1) RETURNING id
  `) as { id: string }[];
  const revision = (await tx`
    INSERT INTO awcms_crm_pipeline_revisions
      (tenant_id, pipeline_id, revision_number, initial_stage_key,
       definition_hash, published_by)
    VALUES (${tenant}, ${pipeline[0]!.id}, 1, 'new_lead', ${"0".repeat(64)}, ${user})
    RETURNING id
  `) as { id: string }[];

  await tx`
    INSERT INTO awcms_crm_pipeline_stages
      (tenant_id, revision_id, stage_key, name, position, category)
    VALUES (${tenant}, ${revision[0]!.id}, 'new_lead', 'New', 1, 'new')
  `;

  const lead = (await tx`
    INSERT INTO awcms_crm_leads
      (tenant_id, pipeline_id, revision_id, stage_key, stage_category, display_name)
    VALUES (${tenant}, ${pipeline[0]!.id}, ${revision[0]!.id}, 'new_lead', 'new',
            'Guarded prospect')
    RETURNING id
  `) as { id: string }[];

  return lead[0]!.id;
}

async function seed(): Promise<void> {
  const admin = getAdminSql();

  for (const [id, code] of [
    [TENANT, "crm-ms-guard"],
    [OTHER_TENANT, "crm-ms-other"]
  ] as const) {
    await admin`
      INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
      VALUES (${id}, ${code}, ${code})
    `;
  }

  const profile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${TENANT}, 'person', 'Guard person') RETURNING id
  `) as { id: string }[];
  const identity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${TENANT}, ${profile[0]!.id}, 'crm-ms-guard@example.test', 'x')
    RETURNING id
  `) as { id: string }[];

  await admin`
    INSERT INTO awcms_tenant_users (id, tenant_id, identity_id)
    VALUES (${USER}, ${TENANT}, ${identity[0]!.id})
  `;

  // See the notes guard test: the fixture is written with triggers off, every
  // assertion below runs as the role under test with them ON.
  await admin.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    leadId = await seedLead(tx, TENANT, USER);
  });

  // The other tenant's lead needs its own user for the pipeline revision stamp.
  const otherProfile = (await admin`
    INSERT INTO awcms_profiles (tenant_id, profile_type, display_name)
    VALUES (${OTHER_TENANT}, 'person', 'Other person') RETURNING id
  `) as { id: string }[];
  const otherIdentity = (await admin`
    INSERT INTO awcms_identities (tenant_id, profile_id, login_identifier, password_hash)
    VALUES (${OTHER_TENANT}, ${otherProfile[0]!.id}, 'crm-ms-other@example.test', 'x')
    RETURNING id
  `) as { id: string }[];
  const otherUser = (await admin`
    INSERT INTO awcms_tenant_users (tenant_id, identity_id)
    VALUES (${OTHER_TENANT}, ${otherIdentity[0]!.id}) RETURNING id
  `) as { id: string }[];

  await admin.begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    otherLeadId = await seedLead(tx, OTHER_TENANT, otherUser[0]!.id);
  });

  const types = (await admin`
    INSERT INTO awcms_crm_milestone_types (tenant_id, code, label, requires_evidence, status)
    VALUES (${TENANT}, 'active-type', 'Active', false, 'active'),
           (${TENANT}, 'archived-type', 'Archived', false, 'archived'),
           (${TENANT}, 'strict-type', 'Strict', true, 'active')
    RETURNING id, code
  `) as { id: string; code: string }[];
  const idOf = (code: string) => types.find((t) => t.code === code)!.id;

  activeType = idOf("active-type");
  archivedType = idOf("archived-type");
  strictType = idOf("strict-type");

  const recorded = (await admin`
    INSERT INTO awcms_crm_lead_milestones
      (tenant_id, lead_id, milestone_type_id, occurred_at, recorded_by)
    VALUES (${TENANT}, ${leadId}, ${activeType}, now(), ${USER}) RETURNING id
  `) as { id: string }[];

  milestone = recorded[0]!.id;

  const evidenced = (await admin`
    INSERT INTO awcms_crm_lead_milestones
      (tenant_id, lead_id, milestone_type_id, occurred_at, evidence_ref, recorded_by)
    VALUES (${TENANT}, ${leadId}, ${activeType}, now(), '3201234567890001', ${USER})
    RETURNING id
  `) as { id: string }[];

  withEvidence = evidenced[0]!.id;
}

/** The lead is anonymised the way `anonymizeLead` leaves it, written with the triggers off (the guard under test is the milestone's, not the lead's). */
async function anonymiseLeadRow(): Promise<void> {
  await getAdminSql().begin(async (tx) => {
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`
      UPDATE awcms_crm_leads
      SET status = 'anonymized', display_name = NULL, anonymized_at = now()
      WHERE tenant_id = ${TENANT} AND id = ${leadId}
    `;
  });
}

const suite = integrationEnabled ? describe : describe.skip;

suite("crm_leads milestone guards (Issue #1680, sql/800)", () => {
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

  type Role = "app" | "owner";
  const roles: Role[] = ["app", "owner"];
  const runAs = <T>(role: Role, fn: (tx: Bun.SQL) => Promise<T>) =>
    withTenantOrThrow(
      role === "app" ? getAppRoleSql() : getOwnerSql(),
      TENANT,
      fn
    );
  const usable = (role: Role) => {
    if (role === "app" && !appRoleActivated) {
      console.warn("SKIP awcms_app assertion: role not activated.");
      return false;
    }

    return true;
  };
  const errno = (failure: Error) => (failure as { errno?: string }).errno ?? "";

  for (const role of roles) {
    describe(`as ${role === "app" ? "the runtime role awcms_app" : "the table OWNER"}`, () => {
      test("a recorded milestone is never changed and never removed", async () => {
        if (!usable(role)) return;

        const update = await assertRejected(
          runAs(role, async (tx) => {
            await tx`UPDATE awcms_crm_lead_milestones SET evidence_ref = 'x' WHERE id = ${milestone}`;
          }),
          "an UPDATE of a recorded milestone"
        );
        const remove = await assertRejected(
          runAs(role, async (tx) => {
            await tx`DELETE FROM awcms_crm_lead_milestones WHERE id = ${milestone}`;
          }),
          "a DELETE of a recorded milestone"
        );

        // awcms_app has neither grant (42501); the owner is stopped by the trigger (23514).
        expect(["42501", "23514"]).toContain(errno(update));
        expect(["42501", "23514"]).toContain(errno(remove));
      });

      test("the ONE change a milestone allows is its evidence reference going to NULL, and only once its lead is anonymised (audit M1)", async () => {
        if (!usable(role)) return;

        const erase = (tx: Bun.SQL, id = withEvidence) =>
          tx`UPDATE awcms_crm_lead_milestones SET evidence_ref = NULL WHERE id = ${id}`;

        // A live lead: not even the erasure is allowed, so the transition cannot be used to rewrite history.
        const live = await assertRejected(
          runAs(role, async (tx) => {
            await erase(tx);
          }),
          "erasing the evidence of a milestone of a live lead"
        );

        expect(errno(live)).toBe("23514");

        await anonymiseLeadRow();

        // Everything else stays refused, even in the same statement as the erasure.
        for (const change of [
          (tx: Bun.SQL) =>
            tx`UPDATE awcms_crm_lead_milestones SET evidence_ref = 'ref-2' WHERE id = ${withEvidence}`,
          (tx: Bun.SQL) =>
            tx`UPDATE awcms_crm_lead_milestones SET evidence_ref = NULL, occurred_at = now() - interval '1 day' WHERE id = ${withEvidence}`,
          (tx: Bun.SQL) =>
            tx`UPDATE awcms_crm_lead_milestones SET evidence_ref = NULL, milestone_type_id = ${strictType} WHERE id = ${withEvidence}`,
          (tx: Bun.SQL) =>
            tx`UPDATE awcms_crm_lead_milestones SET evidence_ref = NULL, recorded_by = NULL WHERE id = ${withEvidence}`,
          (tx: Bun.SQL) =>
            tx`UPDATE awcms_crm_lead_milestones SET occurred_at = now() WHERE id = ${withEvidence}`,
          // Nothing to erase: not a transition.
          (tx: Bun.SQL) => erase(tx, milestone)
        ]) {
          const failure = await assertRejected(
            runAs(role, async (tx) => {
              await change(tx);
            }),
            "a change other than the erasure of the evidence"
          );

          // awcms_app: the grant now exists, so the trigger answers.
          expect(errno(failure)).toBe("23514");
        }

        // The erasure itself, for a lead that is anonymised; the row stays.
        await runAs(role, async (tx) => {
          await erase(tx);
        });

        const kept = (await getAdminSql()`
          SELECT evidence_ref, occurred_at IS NOT NULL AS has_time
          FROM awcms_crm_lead_milestones WHERE id = ${withEvidence}
        `) as { evidence_ref: string | null; has_time: boolean }[];

        expect(kept).toEqual([{ evidence_ref: null, has_time: true }]);

        // And it stays erased: a reference never comes back.
        const back = await assertRejected(
          runAs(role, async (tx) => {
            await tx`UPDATE awcms_crm_lead_milestones SET evidence_ref = 'again' WHERE id = ${withEvidence}`;
          }),
          "writing the evidence back"
        );

        expect(errno(back)).toBe("23514");
      });

      test("a milestone type is never deleted, and keeps its code", async () => {
        if (!usable(role)) return;

        const remove = await assertRejected(
          runAs(role, async (tx) => {
            await tx`DELETE FROM awcms_crm_milestone_types WHERE id = ${activeType}`;
          }),
          "a DELETE of a milestone type"
        );
        const rename = await assertRejected(
          runAs(role, async (tx) => {
            await tx`UPDATE awcms_crm_milestone_types SET code = 'renamed' WHERE id = ${activeType}`;
          }),
          "a change of a milestone type's code"
        );

        expect(["42501", "23514"]).toContain(errno(remove));
        expect(errno(rename)).toBe("23514");

        // The label, the evidence flag and the status are what may change.
        await runAs(role, async (tx) => {
          await tx`
            UPDATE awcms_crm_milestone_types
            SET label = 'Relabelled', requires_evidence = true, status = 'archived'
            WHERE id = ${activeType}
          `;
        });
      });

      test("the database says it too: an archived type takes no record, a strict type needs its reference", async () => {
        if (!usable(role)) return;

        const archived = await assertRejected(
          runAs(role, async (tx) => {
            await tx`
              INSERT INTO awcms_crm_lead_milestones
                (tenant_id, lead_id, milestone_type_id, occurred_at)
              VALUES (${TENANT}, ${leadId}, ${archivedType}, now())
            `;
          }),
          "a record against an archived type"
        );
        const strict = await assertRejected(
          runAs(role, async (tx) => {
            await tx`
              INSERT INTO awcms_crm_lead_milestones
                (tenant_id, lead_id, milestone_type_id, occurred_at)
              VALUES (${TENANT}, ${leadId}, ${strictType}, now())
            `;
          }),
          "a record without the required reference"
        );

        expect(errno(archived)).toBe("23514");
        expect(errno(strict)).toBe("23514");

        await runAs(role, async (tx) => {
          await tx`
            INSERT INTO awcms_crm_lead_milestones
              (tenant_id, lead_id, milestone_type_id, occurred_at, evidence_ref)
            VALUES (${TENANT}, ${leadId}, ${strictType}, now(), 'ref-1')
          `;
        });
      });
    });
  }

  test("the table constraints: an evidence reference is opaque, and a milestone cannot point at another tenant's lead or type", async () => {
    const admin = getAdminSql();
    const bad = [
      admin`INSERT INTO awcms_crm_lead_milestones (tenant_id, lead_id, milestone_type_id, occurred_at, evidence_ref)
            VALUES (${TENANT}, ${leadId}, ${activeType}, now(), 'someone@example.test')`,
      admin`INSERT INTO awcms_crm_milestone_types (tenant_id, code, label) VALUES (${TENANT}, 'Bad Code', 'x')`,
      admin`INSERT INTO awcms_crm_milestone_types (tenant_id, code, label) VALUES (${TENANT}, 'ok-code', ' ')`
    ];

    for (const attempt of bad) {
      expect(errno(await assertRejected(attempt, "a malformed row"))).toBe(
        "23514"
      );
    }

    // Foreign keys are composite with the tenant: another tenant's lead or type is
    // refused. (The insert guard runs first and also refuses a type the tenant
    // does not have, so the lead case uses a type of the OTHER tenant.)
    const otherType = (await admin`
      INSERT INTO awcms_crm_milestone_types (tenant_id, code, label)
      VALUES (${OTHER_TENANT}, 'other-type', 'Other') RETURNING id
    `) as { id: string }[];

    expect(
      errno(
        await assertRejected(
          admin`INSERT INTO awcms_crm_lead_milestones (tenant_id, lead_id, milestone_type_id, occurred_at)
                VALUES (${OTHER_TENANT}, ${leadId}, ${otherType[0]!.id}, now())`,
          "a milestone on another tenant's lead"
        )
      )
    ).toBe("23503");
    expect(
      errno(
        await assertRejected(
          admin`INSERT INTO awcms_crm_lead_milestones (tenant_id, lead_id, milestone_type_id, occurred_at)
                VALUES (${OTHER_TENANT}, ${otherLeadId}, ${activeType}, now())`,
          "a milestone of a type of another tenant"
        )
      )
    ).toBe("23514");
    expect(otherLeadId).not.toBe("");
  });

  test("row-level security: a tenant sees only its own types and milestones", async () => {
    if (!appRoleActivated) return;

    const count = (tenant: string, table: string) =>
      withTenantOrThrow(
        getAppRoleSql(),
        tenant,
        (tx) =>
          tx.unsafe(`SELECT count(*)::int AS n FROM ${table}`) as Promise<
            { n: number }[]
          >
      );

    expect((await count(TENANT, "awcms_crm_milestone_types"))[0]!.n).toBe(3);
    expect((await count(OTHER_TENANT, "awcms_crm_milestone_types"))[0]!.n).toBe(
      0
    );
    expect((await count(TENANT, "awcms_crm_lead_milestones"))[0]!.n).toBe(2);
    expect((await count(OTHER_TENANT, "awcms_crm_lead_milestones"))[0]!.n).toBe(
      0
    );
  });
});
