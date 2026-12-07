/**
 * The database guards of the typed extensions (Issue #1679, `sql/810`), for
 * EVERY role: no PII declaration (O9, fail-closed), a declaration fixed once
 * made, no deleted row, and every value checked against its declaration in the
 * database itself.
 *
 * Logs in as the roles themselves (ephemeral database, world 1 of the harness):
 * the non-superuser `awcms_app` the runtime uses, and the table OWNER (a
 * trigger or a CHECK, unlike a REVOKE, binds the owner).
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

const TENANT = "a1679000-0000-4000-8000-0000000000a1";
const OTHER_TENANT = "a1679000-0000-4000-8000-0000000000b1";
const USER = "a1679000-0000-4000-8000-0000000000a2";
let leadId = "";
let numberField = "";
let enumField = "";
let boolField = "";
let dateField = "";
let archivedField = "";

async function seed(): Promise<void> {
  const admin = getAdminSql();

  for (const [id, code] of [
    [TENANT, "crm-ext-guard"],
    [OTHER_TENANT, "crm-ext-other"]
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
    VALUES (${TENANT}, ${profile[0]!.id}, 'crm-ext-guard@example.test', 'x')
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

    const pipeline = (await tx`
      INSERT INTO awcms_crm_pipelines (tenant_id, code, name, current_revision_number)
      VALUES (${TENANT}, 'ext-guard', 'Extension guard', 1) RETURNING id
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

  const fields = (await admin`
    INSERT INTO awcms_crm_extension_fields
      (tenant_id, key, label, field_type, max_length, enum_values, status)
    VALUES (${TENANT}, 'number_field', 'Number', 'number', NULL, NULL, 'active'),
           (${TENANT}, 'enum_field', 'Enum', 'enum', NULL, ARRAY['gold', 'silver'], 'active'),
           (${TENANT}, 'bool_field', 'Bool', 'boolean', NULL, NULL, 'active'),
           (${TENANT}, 'date_field', 'Date', 'date', NULL, NULL, 'active'),
           (${TENANT}, 'old_field', 'Old', 'number', NULL, NULL, 'archived')
    RETURNING id, key
  `) as { id: string; key: string }[];
  const idOf = (key: string) => fields.find((f) => f.key === key)!.id;

  numberField = idOf("number_field");
  enumField = idOf("enum_field");
  boolField = idOf("bool_field");
  dateField = idOf("date_field");
  archivedField = idOf("old_field");
}

const suite = integrationEnabled ? describe : describe.skip;

suite(
  "crm_leads typed extension guards (Issue #1679, sql/810, sql/822)",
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
    const errno = (failure: Error) =>
      (failure as { errno?: string }).errno ?? "";
    const setValue = (
      tx: Bun.SQL,
      field: string,
      column: "text" | "number" | "date" | "boolean",
      value: string | number | boolean
    ) =>
      tx`
      INSERT INTO awcms_crm_lead_extensions
        (tenant_id, lead_id, field_id, value_text, value_number, value_date, value_boolean)
      VALUES (${TENANT}, ${leadId}, ${field},
              ${column === "text" ? String(value) : null},
              ${column === "number" ? String(value) : null}::numeric,
              ${column === "date" ? String(value) : null}::date,
              ${column === "boolean" ? Boolean(value) : null}::boolean)
    `;

    for (const role of roles) {
      describe(`as ${role === "app" ? "the runtime role awcms_app" : "the table OWNER"}`, () => {
        test("a pii declaration is refused (O9), whatever the type", async () => {
          if (!usable(role)) return;

          const failure = await assertRejected(
            runAs(role, async (tx) => {
              await tx`
              INSERT INTO awcms_crm_extension_fields (tenant_id, key, label, field_type, pii)
              VALUES (${TENANT}, 'pii_attempt', 'x', 'boolean', true)
            `;
            }),
            "a pii declaration"
          );
          const flip = await assertRejected(
            runAs(role, async (tx) => {
              await tx`UPDATE awcms_crm_extension_fields SET pii = true WHERE id = ${numberField}`;
            }),
            "flipping a declaration to pii"
          );

          expect(errno(failure)).toBe("23514");
          expect(errno(flip)).toBe("23514");
        });

        test("the `text` type is gone (owner decision 2026-12-07, M2): no role declares a free-text field", async () => {
          if (!usable(role)) return;

          const insert = await assertRejected(
            runAs(role, async (tx) => {
              await tx`
              INSERT INTO awcms_crm_extension_fields (tenant_id, key, label, field_type, max_length)
              VALUES (${TENANT}, 'free_text', 'x', 'text', 50)
            `;
            }),
            "a text declaration"
          );
          const flip = await assertRejected(
            runAs(role, async (tx) => {
              await tx`UPDATE awcms_crm_extension_fields SET field_type = 'text', max_length = 5 WHERE id = ${enumField}`;
            }),
            "turning a declaration into text"
          );

          expect(errno(insert)).toBe("23514");
          expect(errno(flip)).toBe("23514");
        });

        test("a declaration is fixed once made: only the label and the status change", async () => {
          if (!usable(role)) return;

          for (const change of [
            (tx: Bun.SQL) =>
              tx`UPDATE awcms_crm_extension_fields SET key = 'renamed' WHERE id = ${numberField}`,
            (tx: Bun.SQL) =>
              tx`UPDATE awcms_crm_extension_fields SET field_type = 'text', max_length = 5 WHERE id = ${numberField}`,
            (tx: Bun.SQL) =>
              tx`UPDATE awcms_crm_extension_fields SET max_length = 99 WHERE id = ${numberField}`,
            (tx: Bun.SQL) =>
              tx`UPDATE awcms_crm_extension_fields SET enum_values = ARRAY['gold', 'bronze'] WHERE id = ${enumField}`
          ]) {
            const failure = await assertRejected(
              runAs(role, async (tx) => {
                await change(tx);
              }),
              "a change of a fixed column"
            );

            expect(errno(failure)).toBe("23514");
          }

          await runAs(role, async (tx) => {
            await tx`UPDATE awcms_crm_extension_fields SET label = 'Relabelled', status = 'archived' WHERE id = ${numberField}`;
          });
        });

        test("no declaration and no value is ever removed", async () => {
          if (!usable(role)) return;

          await runAs(role, async (tx) => {
            await setValue(tx, numberField, "number", 3);
          });

          for (const remove of [
            (tx: Bun.SQL) =>
              tx`DELETE FROM awcms_crm_extension_fields WHERE id = ${numberField}`,
            (tx: Bun.SQL) =>
              tx`DELETE FROM awcms_crm_lead_extensions WHERE field_id = ${numberField}`
          ]) {
            const failure = await assertRejected(
              runAs(role, async (tx) => {
                await remove(tx);
              }),
              "a DELETE"
            );

            // awcms_app has no DELETE grant (42501); the owner is stopped by the trigger (23514).
            expect(["42501", "23514"]).toContain(errno(failure));
          }
        });

        test("the database says it too: a value must match its declaration", async () => {
          if (!usable(role)) return;

          const bad: [
            string,
            "text" | "number" | "date" | "boolean",
            string | number | boolean
          ][] = [
            [enumField, "number", 5],
            [numberField, "text", "five"],
            [enumField, "text", "bronze"],
            [enumField, "text", "free text with spaces"],
            [boolField, "number", 1],
            [dateField, "text", "2026-12-01"],
            [archivedField, "number", 1]
          ];

          for (const [field, column, value] of bad) {
            const failure = await assertRejected(
              runAs(role, async (tx) => {
                await setValue(tx, field, column, value);
              }),
              `a value ${column}=${String(value)} on a field of another type, cap or status`
            );

            expect(errno(failure)).toBe("23514");
          }

          await runAs(role, async (tx) => {
            await setValue(tx, enumField, "text", "gold");
            await setValue(tx, dateField, "date", "2026-12-01");
            await setValue(tx, boolField, "boolean", false);
          });
        });

        test("clearing is always allowed, an archived field's value included; a cleared row takes a value again", async () => {
          if (!usable(role)) return;

          await runAs(role, async (tx) => {
            await setValue(tx, numberField, "number", 9);
          });
          await getAdminSql()`UPDATE awcms_crm_extension_fields SET status = 'archived' WHERE id = ${numberField}`;
          await runAs(role, async (tx) => {
            await tx`
            UPDATE awcms_crm_lead_extensions
            SET value_number = NULL, updated_at = now()
            WHERE tenant_id = ${TENANT} AND field_id = ${numberField}
          `;
          });

          // The field is archived now: a value cannot come back.
          const failure = await assertRejected(
            runAs(role, async (tx) => {
              await tx`
              UPDATE awcms_crm_lead_extensions SET value_number = 1
              WHERE tenant_id = ${TENANT} AND field_id = ${numberField}
            `;
            }),
            "a value on an archived field"
          );

          expect(errno(failure)).toBe("23514");
        });
      });
    }

    test("value_text can only hold an enum-shaped code: the TABLE refuses free text even when every trigger is off (sql/822)", async () => {
      const admin = getAdminSql();

      for (const text of [
        "Budi Santoso 0812 3456 7890",
        "free text with spaces",
        "Capital",
        "a@b.c",
        "x".repeat(41)
      ]) {
        const failure = await assertRejected(
          admin.begin(async (tx) => {
            // The guard TRIGGERS are switched off for this transaction: only the
            // CHECK constraint of the table is left to refuse it.
            await tx`SET LOCAL session_replication_role = replica`;
            await tx`
            INSERT INTO awcms_crm_lead_extensions (tenant_id, lead_id, field_id, value_text)
            VALUES (${TENANT}, ${leadId}, ${enumField}, ${text})
          `;
          }),
          `free text ${text.slice(0, 12)}`
        );

        expect(errno(failure)).toBe("23514");
      }
    });

    test("the table constraints: one typed column at most, bounded text and numbers, enum shape, tenant-composite keys", async () => {
      const admin = getAdminSql();
      const attempts = [
        // Two typed columns at once.
        admin`INSERT INTO awcms_crm_lead_extensions (tenant_id, lead_id, field_id, value_text, value_number)
            VALUES (${TENANT}, ${leadId}, ${enumField}, 'a', 1)`,
        // A number beyond 10^12.
        admin`INSERT INTO awcms_crm_lead_extensions (tenant_id, lead_id, field_id, value_number)
            VALUES (${TENANT}, ${leadId}, ${numberField}, 2000000000000)`,
        // A value_text that is not an enum code: beyond 40 characters, with a space, a capital.
        admin`INSERT INTO awcms_crm_lead_extensions (tenant_id, lead_id, field_id, value_text)
            VALUES (${TENANT}, ${leadId}, ${enumField}, ${"x".repeat(41)})`,
        // A date no business fact has (and PostgreSQL may not even hold): before 1900.
        admin`INSERT INTO awcms_crm_lead_extensions (tenant_id, lead_id, field_id, value_date)
            VALUES (${TENANT}, ${leadId}, ${dateField}, DATE '0001-01-01')`,
        // The removed type, an enum with a duplicate, an enum value with a space, a cap on a number.
        admin`INSERT INTO awcms_crm_extension_fields (tenant_id, key, label, field_type, max_length)
            VALUES (${TENANT}, 'too_long', 'x', 'text', 5)`,
        admin`INSERT INTO awcms_crm_extension_fields (tenant_id, key, label, field_type, enum_values)
            VALUES (${TENANT}, 'dup_enum', 'x', 'enum', ARRAY['a', 'a'])`,
        admin`INSERT INTO awcms_crm_extension_fields (tenant_id, key, label, field_type, enum_values)
            VALUES (${TENANT}, 'bad_enum', 'x', 'enum', ARRAY['a b'])`,
        admin`INSERT INTO awcms_crm_extension_fields (tenant_id, key, label, field_type, max_length)
            VALUES (${TENANT}, 'num_cap', 'x', 'number', 5)`
      ];

      for (const [index, attempt] of attempts.entries()) {
        expect(
          errno(await assertRejected(attempt, `attempt ${index}`)),
          `attempt ${index}`
        ).toBe("23514");
      }

      // A value cannot name another tenant's lead or field.
      const otherField = (await admin`
      INSERT INTO awcms_crm_extension_fields (tenant_id, key, label, field_type)
      VALUES (${OTHER_TENANT}, 'other_field', 'x', 'boolean') RETURNING id
    `) as { id: string }[];

      expect(
        errno(
          await assertRejected(
            admin`INSERT INTO awcms_crm_lead_extensions (tenant_id, lead_id, field_id, value_boolean)
                VALUES (${OTHER_TENANT}, ${leadId}, ${otherField[0]!.id}, true)`,
            "a value on another tenant's lead"
          )
        )
      ).toBe("23503");
    });

    test("row-level security: a tenant sees only its own declarations and values", async () => {
      if (!appRoleActivated) return;

      await getAdminSql()`
      INSERT INTO awcms_crm_lead_extensions (tenant_id, lead_id, field_id, value_number)
      VALUES (${TENANT}, ${leadId}, ${numberField}, 1)
    `;

      const count = (tenant: string, table: string) =>
        withTenantOrThrow(
          getAppRoleSql(),
          tenant,
          (tx) =>
            tx.unsafe(`SELECT count(*)::int AS n FROM ${table}`) as Promise<
              { n: number }[]
            >
        );

      expect((await count(TENANT, "awcms_crm_extension_fields"))[0]!.n).toBe(5);
      expect(
        (await count(OTHER_TENANT, "awcms_crm_extension_fields"))[0]!.n
      ).toBe(0);
      expect((await count(TENANT, "awcms_crm_lead_extensions"))[0]!.n).toBe(1);
      expect(
        (await count(OTHER_TENANT, "awcms_crm_lead_extensions"))[0]!.n
      ).toBe(0);
    });
  }
);
