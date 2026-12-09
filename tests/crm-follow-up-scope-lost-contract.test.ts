/**
 * The contract of the dispatcher's `scope_lost` re-check (Issue #1877, ADR-0183
 * section 2), pinned from source (no database). The behaviour, as the real
 * worker role, is proved in `integration/crm-follow-up-scope-lost.integration`.
 *
 * What a source test pins that a behavioural one cannot: that the switch is the
 * SAME rule as the leads' (this module may not import `crm_leads`), where the
 * check sits among the re-checks, and that `sql/768` is the narrow definer
 * function the migration header promises (owner, search path, STABLE, tenant
 * guard, EXECUTE list, column grants, no write).
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";

import { DEFINER_OWNER_ROLES } from "../scripts/security-readiness";
import { isCrmFollowUpScopeRecheckEnabled } from "../src/modules/crm-follow-up/domain/crm-follow-up-constants";
import { isCrmLeadsScopeEnforced } from "../src/modules/crm-leads/domain/crm-leads-constants";

const ROOT = path.resolve(import.meta.dir, "..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

describe("the switch is the leads' own (Owner decision 3: no second switch)", () => {
  test("it agrees with isCrmLeadsScopeEnforced for every value", () => {
    for (const value of [
      undefined,
      "false",
      "true",
      "FALSE",
      "False",
      "0",
      "no",
      "off",
      ""
    ]) {
      const env = (
        value === undefined ? {} : { CRM_LEADS_SCOPE_ENFORCED: value }
      ) as NodeJS.ProcessEnv;

      expect(isCrmFollowUpScopeRecheckEnabled(env), String(value)).toBe(
        isCrmLeadsScopeEnforced(env)
      );
    }
  });
});

describe("the re-check among the dispatcher's re-checks", () => {
  const text = read(
    "src/modules/crm-follow-up/application/follow-up-dispatch.ts"
  );
  const body = text.slice(text.indexOf("async function dispatchDueNotices"));

  test("it comes after the recipient re-checks and before working hours and the hourly cap, and settles suppressed / scope_lost", () => {
    const inactive = body.indexOf('"recipient_inactive"');
    const scope = body.indexOf('"scope_lost"');
    const definition = body.indexOf("fetchDefinition(");
    const cap = body.indexOf("recentlyEnqueuedFor(");

    expect(inactive).toBeGreaterThan(0);
    expect(scope).toBeGreaterThan(inactive);
    expect(scope).toBeLessThan(definition);
    expect(scope).toBeLessThan(cap);
    expect(body).toMatch(/"suppressed",\s*"scope_lost"/);
    expect(body).toContain("isCrmFollowUpScopeRecheckEnabled()");
  });

  test("it asks the one definer function and names no lead, pipeline or office table", () => {
    const helper = text.slice(
      text.indexOf("export async function recipientCoversTaskScope"),
      text.indexOf("async function dispatchDueNotices")
    );

    expect(helper).toContain("awcms_crm_follow_up_recipient_covers_pipeline(");
    expect(text).not.toMatch(
      /awcms_crm_(?:leads|pipelines)|awcms_offices|awcms_business_scope_assignments/
    );
  });

  test("the task is read with its stamped pipeline", () => {
    expect(body).toMatch(/rule_revision_id, pipeline_id/);
  });
});

describe("sql/768 pins", () => {
  const sql = read("sql/768_awcms_crm_follow_up_scope_reader.sql");
  const code = sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");

  test("a dedicated NOLOGIN memberless owner, registered as a definer owner", () => {
    expect(code).toMatch(
      /CREATE ROLE awcms_crm_follow_up_scope_reader\s+NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE/
    );
    expect(DEFINER_OWNER_ROLES).toContain("awcms_crm_follow_up_scope_reader");
  });

  test("column SELECTs of exactly the read columns of nine tables, nothing else", () => {
    const grants = [
      ...code.matchAll(
        /GRANT\s+([A-Z, ]+)\s*\(([^)]*)\)\s+ON\s+(\w+)\s+TO awcms_crm_follow_up_scope_reader/g
      )
    ].map((match) => ({
      privilege: match[1]!.trim(),
      columns: match[2]!.replace(/\s+/g, " ").trim(),
      table: match[3]!
    }));

    expect(grants).toEqual([
      {
        privilege: "SELECT",
        columns: "tenant_id, id, scope_type, scope_id",
        table: "awcms_crm_pipelines"
      },
      {
        privilege: "SELECT",
        columns: "tenant_id, id, parent_office_id, status, deleted_at",
        table: "awcms_offices"
      },
      {
        privilege: "SELECT",
        columns:
          "tenant_id, tenant_user_id, scope_type, scope_id, status, effective_from, effective_to",
        table: "awcms_business_scope_assignments"
      },
      {
        privilege: "SELECT",
        columns:
          "tenant_id, subject_type, tenant_user_id, role_id, scope_type, effective_from, effective_to, status, user_group_id",
        table: "awcms_access_policies"
      },
      {
        privilege: "SELECT",
        columns: "id, tenant_id, deleted_at",
        table: "awcms_user_groups"
      },
      {
        privilege: "SELECT",
        columns: "tenant_id, user_group_id, tenant_user_id",
        table: "awcms_user_group_members"
      },
      {
        privilege: "SELECT",
        columns: "id, tenant_id, deleted_at",
        table: "awcms_roles"
      },
      {
        privilege: "SELECT",
        columns: "tenant_id, role_id, permission_id",
        table: "awcms_role_permissions"
      },
      {
        privilege: "SELECT",
        columns: "id, module_key, activity_code, action",
        table: "awcms_permissions"
      }
    ]);
    expect(code).not.toMatch(
      /GRANT\s+(INSERT|UPDATE|DELETE|ALL)[^;]*TO awcms_crm_follow_up_scope_reader/i
    );
  });

  test("the key and the shape of the grants in force are the ones the leads' guard reads (activeRoleGrants + holdsTenantWidePermissionKey)", () => {
    expect(code).toContain("p.module_key = 'crm_follow_up'");
    expect(code).toContain("p.activity_code = 'tasks'");
    expect(code).toContain("p.action = 'read'");
    expect(code).toContain("bool_or(g.scope_type = 'tenant')");
    expect(code).toContain("gr.deleted_at IS NULL");
    expect(code).toContain("r.deleted_at IS NULL");
    expect(code).toMatch(/IF NOT v_confined THEN\s+RETURN v_holds_wide;/);
    expect(code).toMatch(/IF NOT v_holds_any THEN\s+RETURN false;/);
  });

  test("SECURITY DEFINER, STABLE, pinned search path, tenant-context guard, EXECUTE for the worker alone", () => {
    expect(code).toMatch(
      /RETURNS boolean\s+LANGUAGE plpgsql\s+STABLE\s+SECURITY DEFINER\s+SET search_path = public, pg_temp/
    );
    expect(code).toContain("p_tenant_id IS DISTINCT FROM v_context::uuid THEN");
    expect(code).toContain("USING ERRCODE = '42501'");
    expect(code).toMatch(/REVOKE ALL ON FUNCTION[^;]*FROM PUBLIC/);
    expect(code).toMatch(/OWNER TO awcms_crm_follow_up_scope_reader/);
    expect(code).toMatch(/GRANT EXECUTE\s+ON FUNCTION[^;]*TO awcms_worker;/);
    expect([...code.matchAll(/GRANT EXECUTE/g)]).toHaveLength(1);
  });

  test("the function body writes nothing", () => {
    const body = code.slice(code.indexOf("AS $function$"));

    expect(body).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/);
  });

  test("it widens no CHECK (sql/750 already allows scope_lost)", () => {
    expect(code).not.toMatch(/ADD CONSTRAINT|DROP CONSTRAINT/);
    expect(read("sql/750_awcms_crm_follow_up_pipeline_scope.sql")).toContain(
      "'scope_lost'"
    );
  });
});
