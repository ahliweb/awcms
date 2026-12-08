/**
 * The database guard of the lead notes (Issue #1677, `sql/790`): a note's text
 * can only go away, never change, and no row is ever removed, for EVERY role.
 *
 * `awcms_app` holds `UPDATE` on the table (erasing a note is an UPDATE), so a
 * grant cannot say "only to NULL". The trigger does: the one change a note
 * allows is live -> erased (body NULL, the erasure stamp set, nothing else
 * touched). This file logs in as the roles themselves (ephemeral database,
 * world 1 of the harness): the non-superuser `awcms_app` the runtime uses, and
 * the table OWNER (a trigger, unlike a REVOKE, binds the owner).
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

const TENANT = "a1677000-0000-4000-8000-0000000000a1";
const USER = "a1677000-0000-4000-8000-0000000000a2";
const OTHER_TENANT = "a1677000-0000-4000-8000-0000000000b1";
let leadId = "";
let liveNote = "";
let erasedNote = "";

async function seed(): Promise<void> {
  const admin = getAdminSql();

  for (const [id, code] of [
    [TENANT, "crm-notes-guard"],
    [OTHER_TENANT, "crm-notes-other"]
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
    VALUES (${TENANT}, ${profile[0]!.id}, 'crm-notes-guard@example.test', 'x')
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

    const pipeline = (await tx`
      INSERT INTO awcms_crm_pipelines (tenant_id, code, name, current_revision_number)
      VALUES (${TENANT}, 'notes-guard', 'Notes guard', 1)
      RETURNING id
    `) as { id: string }[];
    const revision = (await tx`
      INSERT INTO awcms_crm_pipeline_revisions
        (tenant_id, pipeline_id, revision_number, initial_stage_key,
         definition_hash, published_by)
      VALUES (${TENANT}, ${pipeline[0]!.id}, 1, 'new_lead', ${"0".repeat(64)}, ${USER})
      RETURNING id
    `) as { id: string }[];

    await tx`
      INSERT INTO awcms_crm_pipeline_stages
        (tenant_id, revision_id, stage_key, name, position, category)
      VALUES (${TENANT}, ${revision[0]!.id}, 'new_lead', 'New', 1, 'new')
    `;

    const lead = (await tx`
      INSERT INTO awcms_crm_leads
        (tenant_id, pipeline_id, revision_id, stage_key, stage_category, display_name)
      VALUES (${TENANT}, ${pipeline[0]!.id}, ${revision[0]!.id}, 'new_lead', 'new',
              'Guarded prospect')
      RETURNING id
    `) as { id: string }[];

    leadId = lead[0]!.id;
  });

  const live = (await admin`
    INSERT INTO awcms_crm_lead_notes (tenant_id, lead_id, body, created_by)
    VALUES (${TENANT}, ${leadId}, 'a live note', ${USER}) RETURNING id
  `) as { id: string }[];
  const erased = (await admin`
    INSERT INTO awcms_crm_lead_notes
      (tenant_id, lead_id, body, created_by, erased_at, erased_by, erase_reason)
    VALUES (${TENANT}, ${leadId}, NULL, ${USER}, now(), ${USER}, 'deleted')
    RETURNING id
  `) as { id: string }[];

  liveNote = live[0]!.id;
  erasedNote = erased[0]!.id;
}

const suite = integrationEnabled ? describe : describe.skip;

suite("crm_leads lead notes guard (Issue #1677, sql/790)", () => {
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
  const sqlFor = (role: Role) =>
    role === "app" ? getAppRoleSql() : getOwnerSql();
  const runAs = <T>(role: Role, fn: (tx: Bun.SQL) => Promise<T>) =>
    withTenantOrThrow(sqlFor(role), TENANT, fn);
  const usable = (role: Role) => {
    if (role === "app" && !appRoleActivated) {
      console.warn("SKIP awcms_app assertion: role not activated.");
      return false;
    }

    return true;
  };

  for (const role of roles) {
    describe(`as ${role === "app" ? "the runtime role awcms_app" : "the table OWNER"}`, () => {
      test("a live note can be erased (body to NULL with the stamp), and only that", async () => {
        if (!usable(role)) return;

        await runAs(role, async (tx) => {
          await tx`
            UPDATE awcms_crm_lead_notes
            SET body = NULL, erased_at = now(), erased_by = ${USER},
                erase_reason = 'lead_anonymized'
            WHERE tenant_id = ${TENANT} AND id = ${liveNote}
          `;
        });

        const rows = (await getAdminSql()`
          SELECT body, erase_reason FROM awcms_crm_lead_notes WHERE id = ${liveNote}
        `) as { body: string | null; erase_reason: string }[];

        expect(rows[0]).toEqual({
          body: null,
          erase_reason: "lead_anonymized"
        });
      });

      test("the text of a live note can never be edited", async () => {
        if (!usable(role)) return;

        const failure = await assertRejected(
          runAs(role, async (tx) => {
            await tx`
              UPDATE awcms_crm_lead_notes SET body = 'rewritten'
              WHERE tenant_id = ${TENANT} AND id = ${liveNote}
            `;
          }),
          "an edit of a note's text"
        );

        expect((failure as { errno?: string }).errno).toBe("23514");
      });

      test("an erased note stays erased: its text cannot come back, nor its stamp be cleared", async () => {
        if (!usable(role)) return;

        for (const change of [
          (tx: Bun.SQL) => tx`
            UPDATE awcms_crm_lead_notes
            SET body = 'resurrected', erased_at = NULL, erased_by = NULL, erase_reason = NULL
            WHERE tenant_id = ${TENANT} AND id = ${erasedNote}`,
          (tx: Bun.SQL) => tx`
            UPDATE awcms_crm_lead_notes SET erase_reason = 'lead_anonymized'
            WHERE tenant_id = ${TENANT} AND id = ${erasedNote}`,
          (tx: Bun.SQL) => tx`
            UPDATE awcms_crm_lead_notes SET erased_at = now()
            WHERE tenant_id = ${TENANT} AND id = ${erasedNote}`
        ]) {
          const failure = await assertRejected(
            runAs(role, async (tx) => {
              await change(tx);
            }),
            "a change to an erased note"
          );

          expect((failure as { errno?: string }).errno).toBe("23514");
        }
      });

      test("the other columns of a live note are fixed: lead, author, time, tenant", async () => {
        if (!usable(role)) return;

        for (const change of [
          (tx: Bun.SQL) => tx`
            UPDATE awcms_crm_lead_notes SET created_at = now() - interval '1 day'
            WHERE tenant_id = ${TENANT} AND id = ${liveNote}`,
          (tx: Bun.SQL) => tx`
            UPDATE awcms_crm_lead_notes SET created_by = NULL, body = NULL,
              erased_at = now(), erase_reason = 'deleted'
            WHERE tenant_id = ${TENANT} AND id = ${liveNote}`
        ]) {
          const failure = await assertRejected(
            runAs(role, async (tx) => {
              await change(tx);
            }),
            "a change to the fixed columns"
          );

          expect((failure as { errno?: string }).errno).toBe("23514");
        }
      });

      test("no row is ever removed", async () => {
        if (!usable(role)) return;

        const failure = await assertRejected(
          runAs(role, async (tx) => {
            await tx`
              DELETE FROM awcms_crm_lead_notes
              WHERE tenant_id = ${TENANT} AND id = ${erasedNote}
            `;
          }),
          "a DELETE of a note"
        );

        // `awcms_app` is stopped by the missing grant (42501), the owner by the trigger (23514).
        expect(["42501", "23514"]).toContain(
          (failure as { errno?: string }).errno ?? ""
        );
      });
    });
  }

  test("the table constraints: text and erasure stamp agree, the text is bounded, the lead is of the same tenant", async () => {
    const admin = getAdminSql();
    const insert = (body: string | null, extra = "") =>
      admin.unsafe(
        `INSERT INTO awcms_crm_lead_notes (tenant_id, lead_id, body ${extra ? ", erased_at, erase_reason" : ""})
         VALUES ('${TENANT}', '${leadId}', ${body === null ? "NULL" : `'${body}'`} ${extra})`
      );

    // A note with no text and no erasure stamp, and a stamp with text, are both refused.
    for (const attempt of [
      insert(null),
      insert("x", ", now(), 'deleted'"),
      insert(" "),
      insert("z".repeat(2001))
    ]) {
      const failure = await assertRejected(attempt, "a malformed note");

      expect((failure as { errno?: string }).errno).toBe("23514");
    }

    // A composite foreign key: a note cannot point at another tenant's lead.
    const failure = await assertRejected(
      admin`
        INSERT INTO awcms_crm_lead_notes (tenant_id, lead_id, body)
        VALUES (${OTHER_TENANT}, ${leadId}, 'cross tenant')
      `,
      "a note on another tenant's lead"
    );

    expect((failure as { errno?: string }).errno).toBe("23503");
  });

  test("row-level security: a tenant sees only its own notes", async () => {
    if (!appRoleActivated) return;

    const own = await withTenantOrThrow(
      getAppRoleSql(),
      TENANT,
      (tx) =>
        tx`SELECT count(*)::int AS n FROM awcms_crm_lead_notes` as Promise<
          { n: number }[]
        >
    );
    const other = await withTenantOrThrow(
      getAppRoleSql(),
      OTHER_TENANT,
      (tx) =>
        tx`SELECT count(*)::int AS n FROM awcms_crm_lead_notes` as Promise<
          { n: number }[]
        >
    );

    expect(own[0]!.n).toBe(2);
    expect(other[0]!.n).toBe(0);
  });
});
