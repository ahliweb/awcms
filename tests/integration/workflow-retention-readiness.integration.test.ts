/**
 * The `security:readiness` pins and probe of the workflow retention vocabulary
 * (Issue #1818, ADR-0185 slice S1, `scripts/lib/workflow-retention-readiness.ts`)
 * against a real PostgreSQL.
 *
 * A pin that nothing ever failed is a comment. Every control S1 added is BROKEN
 * here, inside a transaction that is rolled back, and the check must say so:
 * the body of a function, who may execute it, its security mode and search path,
 * the clock trigger (disabled, rewritten, joined by another trigger), the floor
 * rows and the privileges on the floor and tombstone tables, FORCE row level
 * security, the CHECK and the index. The probe is attacked separately: it must go
 * RED on a function whose behaviour drifted even when the body pin is not
 * consulted, which is what a pin that matched on shape alone would miss.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  getAdminSql,
  integrationEnabled,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";
import {
  pinDefinerFunction,
  pinPolicyExpression,
  pinTriggerFunction,
  pinTriggerSet
} from "../../scripts/security-readiness";
import {
  WORKFLOW_COMPLETED_CLOCK_TRIGGER,
  WORKFLOW_PURGE_EXEMPTION_TRIGGERS,
  WORKFLOW_PURGE_FLOOR_POLICIES,
  WORKFLOW_PURGE_FUNCTIONS,
  WORKFLOW_PURGE_JOB_POLICIES,
  WORKFLOW_RETENTION_FUNCTIONS,
  WORKFLOW_RETENTION_TRIGGER_SETS,
  WORKFLOW_TOMBSTONE_TRIGGERS,
  pinPlainFunction,
  pinWorkflowPurgeRoles,
  pinWorkflowRetentionExpand,
  probeWorkflowPurge,
  probeWorkflowRetentionExpand
} from "../../scripts/lib/workflow-retention-readiness";

const suite = integrationEnabled ? describe : describe.skip;

class Rollback extends Error {}

/** Every finding of the S1 pins, on the connection `db`. */
async function allFindings(db: Bun.SQL): Promise<string[]> {
  const findings: string[] = [];

  for (const pin of WORKFLOW_RETENTION_FUNCTIONS) {
    const finding = await pinPlainFunction(db, pin);

    if (finding) findings.push(finding);
  }

  for (const pin of WORKFLOW_PURGE_FUNCTIONS) {
    const finding = await pinDefinerFunction(db, pin);

    if (finding) findings.push(finding);
  }

  for (const pin of [
    ...WORKFLOW_PURGE_FLOOR_POLICIES,
    ...WORKFLOW_PURGE_JOB_POLICIES
  ]) {
    const finding = await pinPolicyExpression(db, pin);

    if (finding) findings.push(finding);
  }

  findings.push(...(await pinWorkflowPurgeRoles(db)));

  for (const pin of [
    WORKFLOW_COMPLETED_CLOCK_TRIGGER,
    ...WORKFLOW_TOMBSTONE_TRIGGERS,
    ...WORKFLOW_PURGE_EXEMPTION_TRIGGERS
  ]) {
    const finding = await pinTriggerFunction(db, pin);

    if (finding) findings.push(finding);
  }

  for (const pin of WORKFLOW_RETENTION_TRIGGER_SETS) {
    const finding = await pinTriggerSet(db, pin);

    if (finding) findings.push(finding);
  }

  findings.push(...(await pinWorkflowRetentionExpand(db)));

  return findings;
}

/** Run `mutation` in a transaction, collect the findings, roll everything back. */
async function findingsAfter(
  mutation: (tx: Bun.TransactionSQL) => Promise<void>
): Promise<string[]> {
  let found: string[] = [];

  try {
    await getAdminSql().begin(async (tx) => {
      await mutation(tx);
      found = await allFindings(tx as unknown as Bun.SQL);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }

  return found;
}

/** The body of the eligibility function with one edit, as a `CREATE OR REPLACE`. */
async function redefineEligible(
  tx: Bun.TransactionSQL,
  edit: (body: string) => string
): Promise<void> {
  const rows = (await tx`
    SELECT prosrc FROM pg_proc
    WHERE oid = to_regprocedure('awcms_workflow_instance_purge_eligible(uuid,uuid)')
  `) as { prosrc: string }[];
  const body = edit(rows[0]!.prosrc);

  expect(body).not.toBe(rows[0]!.prosrc);

  await tx.unsafe(`
    CREATE OR REPLACE FUNCTION awcms_workflow_instance_purge_eligible(p_tenant_id uuid, p_instance_id uuid)
    RETURNS boolean LANGUAGE sql STABLE
    SET search_path = pg_catalog, public, pg_temp
    AS $function$${body}$function$
  `);
}

suite("workflow retention readiness pins (Issue #1818, S1 and S2)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  test("the migrated schema satisfies every pin, and the probe passes with its positive control", async () => {
    expect(await allFindings(getAdminSql())).toEqual([]);

    const probe = await probeWorkflowRetentionExpand(getAdminSql());

    expect(probe.ran).toBe(true);
    expect(probe.findings).toEqual([]);

    const purgeProbe = await probeWorkflowPurge(getAdminSql());

    expect(purgeProbe.ran).toBe(true);
    expect(purgeProbe.findings).toEqual([]);
  });

  describe("the functions", () => {
    test("a changed body is a finding (the hold clause narrowed to one key)", async () => {
      const findings = await findingsAfter((tx) =>
        redefineEligible(tx, (body) =>
          body.replace("LIKE 'workflow.%'", "= 'workflow.workflow_instances'")
        )
      );

      expect(findings.join(" ")).toContain(
        "its body is no longer the reviewed one"
      );
    });

    test("the hold clock put back to the transaction start (Issue #2107) is a finding", async () => {
      const findings = await findingsAfter((tx) =>
        redefineEligible(tx, (body) =>
          body.replace(
            "h.starts_at <= clock_timestamp()",
            "h.starts_at <= now()"
          )
        )
      );

      expect(findings.join(" ")).toContain(
        "its body is no longer the reviewed one"
      );
    });

    test("EXECUTE granted to the runtime role, the worker or PUBLIC is a finding", async () => {
      for (const grantee of ["awcms_app", "awcms_worker", "PUBLIC"]) {
        const findings = await findingsAfter(async (tx) => {
          await tx.unsafe(
            `GRANT EXECUTE ON FUNCTION awcms_workflow_instance_referenced(uuid, uuid) TO ${grantee}`
          );
        });

        expect(findings.join(" ")).toContain("EXECUTE is held by");
      }
    });

    test("SECURITY DEFINER, a lost search path and a changed volatility are findings", async () => {
      for (const alter of [
        "SECURITY DEFINER",
        "SET search_path = public",
        "RESET search_path",
        "VOLATILE"
      ]) {
        const findings = await findingsAfter(async (tx) => {
          await tx.unsafe(
            `ALTER FUNCTION awcms_workflow_instance_purge_eligible(uuid, uuid) ${alter}`
          );
        });

        expect(findings.join(" ")).toContain(
          "awcms_workflow_instance_purge_eligible"
        );
      }
    });

    test("a function that is missing is a finding", async () => {
      const findings = await findingsAfter(async (tx) => {
        await tx`DROP FUNCTION awcms_workflow_instance_purge_eligible(uuid, uuid) CASCADE`;
      });

      expect(findings.join(" ")).toContain("is missing");
    });
  });

  describe("the triggers", () => {
    test("a disabled clock trigger, and one that only fires on replica, are findings", async () => {
      for (const alter of ["DISABLE", "ENABLE REPLICA", "ENABLE ALWAYS"]) {
        const findings = await findingsAfter(async (tx) => {
          await tx.unsafe(
            `ALTER TABLE awcms_workflow_instances ${alter} TRIGGER awcms_workflow_instances_completed_clock`
          );
        });

        expect(findings.join(" ")).toContain(
          "awcms_workflow_instances_completed_clock"
        );
      }
    });

    test("a clock trigger that honours a supplied completed_at is a finding", async () => {
      const findings = await findingsAfter(async (tx) => {
        await tx.unsafe(`
          CREATE OR REPLACE FUNCTION awcms_workflow_instances_completed_clock()
          RETURNS trigger LANGUAGE plpgsql
          SET search_path = pg_catalog, public, pg_temp
          AS $$
          BEGIN
            IF TG_OP = 'UPDATE' AND OLD.status = 'pending'
               AND NEW.status IN ('approved', 'rejected', 'cancelled') THEN
              NEW.completed_at := COALESCE(NEW.completed_at, clock_timestamp());
            END IF;
            RETURN NEW;
          END;
          $$
        `);
      });

      expect(findings.join(" ")).toContain("no longer runs its reviewed body");
    });

    test("another trigger on the instances, or on the tombstones, is a finding (it could rewrite what the clock stamped)", async () => {
      const onInstances = await findingsAfter(async (tx) => {
        await tx.unsafe(`
          CREATE OR REPLACE FUNCTION awcms_probe_zz() RETURNS trigger LANGUAGE plpgsql
          SET search_path = pg_catalog, public, pg_temp
          AS $$ BEGIN NEW.completed_at := now() - interval '99 months'; RETURN NEW; END; $$
        `);
        await tx.unsafe(`
          CREATE TRIGGER zz_rewrite BEFORE UPDATE ON awcms_workflow_instances
          FOR EACH ROW EXECUTE FUNCTION awcms_probe_zz()
        `);
      });

      expect(onInstances.join(" ")).toContain(
        "unreviewed trigger(s) zz_rewrite"
      );

      const onTombstones = await findingsAfter(async (tx) => {
        await tx.unsafe(
          `DROP TRIGGER awcms_workflow_purge_tombstones_no_delete ON awcms_workflow_purge_tombstones`
        );
      });

      expect(onTombstones.join(" ")).toContain(
        "awcms_workflow_purge_tombstones_no_delete"
      );
    });
  });

  describe("the tables", () => {
    test("a changed floor row is a finding, however it is changed", async () => {
      for (const statement of [
        "UPDATE awcms_workflow_resource_retention SET min_retention_months = 24 WHERE resource_type = 'procurement_document'",
        "DELETE FROM awcms_workflow_resource_retention WHERE resource_type = 'hr_attendance_correction'",
        "INSERT INTO awcms_workflow_resource_retention (resource_type, min_retention_months, basis) VALUES ('extra_type', 24, 'x')"
      ]) {
        const findings = await findingsAfter(async (tx) => {
          await tx.unsafe(statement);
        });

        expect(findings.join(" ")).toContain("not the reviewed floors");
      }
    });

    test("a privilege on the floor table for any application role or PUBLIC is a finding", async () => {
      for (const [role, privilege] of [
        ["awcms_app", "SELECT"],
        ["awcms_app", "UPDATE"],
        ["awcms_worker", "SELECT"],
        ["PUBLIC", "SELECT"]
      ]) {
        const findings = await findingsAfter(async (tx) => {
          await tx.unsafe(
            `GRANT ${privilege} ON awcms_workflow_resource_retention TO ${role}`
          );
        });

        expect(findings.join(" ")).toContain(
          "no application role may touch the floors"
        );
      }
    });

    test("a write privilege on the tombstones for the runtime role (table or column), any for the worker, or NO FORCE, is a finding", async () => {
      for (const statement of [
        "GRANT INSERT ON awcms_workflow_purge_tombstones TO awcms_app",
        "GRANT UPDATE (resource_id) ON awcms_workflow_purge_tombstones TO awcms_app",
        "GRANT DELETE ON awcms_workflow_purge_tombstones TO awcms_app",
        "GRANT SELECT ON awcms_workflow_purge_tombstones TO awcms_worker",
        "ALTER TABLE awcms_workflow_purge_tombstones NO FORCE ROW LEVEL SECURITY"
      ]) {
        const findings = await findingsAfter(async (tx) => {
          await tx.unsafe(statement);
        });

        expect(findings.join(" ")).toContain("awcms_workflow_purge_tombstones");
      }
    });

    test("a dropped or weakened clock CHECK, and a dropped scan index, are findings", async () => {
      const dropped = await findingsAfter(async (tx) => {
        await tx`ALTER TABLE awcms_workflow_instances DROP CONSTRAINT awcms_workflow_instances_completed_at_status_check`;
      });

      expect(dropped.join(" ")).toContain("is missing");

      const weakened = await findingsAfter(async (tx) => {
        await tx`ALTER TABLE awcms_workflow_instances DROP CONSTRAINT awcms_workflow_instances_completed_at_status_check`;
        await tx`ALTER TABLE awcms_workflow_instances ADD CONSTRAINT awcms_workflow_instances_completed_at_status_check CHECK (true)`;
      });

      expect(weakened.join(" ")).toContain(
        "no longer equals its reviewed expression"
      );

      const noIndex = await findingsAfter(async (tx) => {
        await tx`DROP INDEX awcms_workflow_instances_purge_scan_idx`;
      });

      expect(noIndex.join(" ")).toContain(
        "awcms_workflow_instances_purge_scan_idx is missing"
      );
    });
  });

  describe("the purge roles, functions, floors and exemptions (S2)", () => {
    const FINDING = (findings: string[]) => findings.join(" || ");

    test("membership: the owner joining any role, or any role joining the owner, is a finding", async () => {
      for (const statement of [
        "GRANT awcms_app TO awcms_workflow_purge_owner",
        "GRANT awcms_workflow_purge_owner TO awcms_app",
        "GRANT awcms_workflow_purge TO awcms_app"
      ]) {
        const findings = await findingsAfter(async (tx) => {
          await tx.unsafe(statement);
        });

        expect(FINDING(findings)).toContain("role memberships");
      }
    });

    test("the owner able to log in, or a job role that is a superuser or bypasses RLS, is a finding", async () => {
      for (const [statement, text] of [
        ["ALTER ROLE awcms_workflow_purge_owner LOGIN", "can log in"],
        ["ALTER ROLE awcms_workflow_purge_owner BYPASSRLS", "rolbypassrls"],
        ["ALTER ROLE awcms_workflow_purge BYPASSRLS", "rolbypassrls"],
        ["ALTER ROLE awcms_workflow_purge CREATEROLE", "rolcreaterole"]
      ]) {
        const findings = await findingsAfter(async (tx) => {
          await tx.unsafe(statement!);
        });

        expect(FINDING(findings)).toContain(text!);
      }
    });

    test("any privilege beyond the reviewed ones on the owner is a finding: UPDATE, INSERT, a table-level SELECT, DELETE elsewhere, one more column", async () => {
      for (const statement of [
        "GRANT UPDATE (updated_at) ON awcms_workflow_instances TO awcms_workflow_purge_owner",
        "GRANT INSERT ON awcms_workflow_decisions TO awcms_workflow_purge_owner",
        "GRANT SELECT ON awcms_workflow_decisions TO awcms_workflow_purge_owner",
        "GRANT DELETE ON awcms_workflow_definitions TO awcms_workflow_purge_owner",
        "GRANT DELETE ON awcms_workflow_purge_tombstones TO awcms_workflow_purge_owner",
        "GRANT SELECT (facts) ON awcms_workflow_instances TO awcms_workflow_purge_owner",
        "GRANT INSERT (purged_at) ON awcms_workflow_purge_tombstones TO awcms_workflow_purge_owner"
      ]) {
        const findings = await findingsAfter(async (tx) => {
          await tx.unsafe(statement);
        });

        expect(FINDING(findings)).toContain("awcms_workflow_purge_owner");
      }
    });

    test("a lost reviewed privilege on the owner, and any privilege on the job role, are findings", async () => {
      const lost = await findingsAfter(async (tx) => {
        await tx`REVOKE DELETE ON awcms_workflow_tasks FROM awcms_workflow_purge_owner`;
      });

      expect(FINDING(lost)).toContain("lost DELETE on awcms_workflow_tasks");

      const job = await findingsAfter(async (tx) => {
        await tx`GRANT SELECT (id) ON awcms_workflow_instances TO awcms_workflow_purge`;
      });

      expect(FINDING(job)).toContain(
        "awcms_workflow_purge holds SELECT awcms_workflow_instances.id"
      );

      const audit = await findingsAfter(async (tx) => {
        await tx`GRANT UPDATE (message) ON awcms_audit_events TO awcms_workflow_purge`;
      });

      expect(FINDING(audit)).toContain(
        "awcms_workflow_purge holds UPDATE awcms_audit_events.message"
      );

      const table = await findingsAfter(async (tx) => {
        await tx`GRANT SELECT ON awcms_tenants TO awcms_workflow_purge`;
      });

      expect(FINDING(table)).toContain(
        "awcms_workflow_purge holds SELECT on awcms_tenants at table level"
      );

      const widened = await findingsAfter(async (tx) => {
        await tx`DROP POLICY awcms_audit_events_workflow_purge_insert ON awcms_audit_events`;
      });

      expect(FINDING(widened)).toContain(
        "awcms_audit_events_workflow_purge_insert is missing"
      );
    });

    test("the definer functions: a changed owner, search path, EXECUTE list or body is a finding", async () => {
      for (const statement of [
        "ALTER FUNCTION awcms_workflow_purge_instance(uuid, uuid) OWNER TO awcms_app",
        "ALTER FUNCTION awcms_workflow_purge_instance(uuid, uuid) SET search_path = public",
        "GRANT EXECUTE ON FUNCTION awcms_workflow_purge_instance(uuid, uuid) TO awcms_app",
        "GRANT EXECUTE ON FUNCTION awcms_workflow_purge_candidates(uuid, integer, timestamptz, uuid) TO PUBLIC",
        "REVOKE EXECUTE ON FUNCTION awcms_workflow_purge_candidates(uuid, integer, timestamptz, uuid) FROM awcms_workflow_purge"
      ]) {
        const findings = await findingsAfter(async (tx) => {
          await tx.unsafe(statement);
        });

        expect(FINDING(findings)).toContain("awcms_workflow_purge_");
      }

      const body = await findingsAfter(async (tx) => {
        const rows = (await tx`
          SELECT prosrc FROM pg_proc
          WHERE oid = to_regprocedure('awcms_workflow_purge_instance(uuid,uuid)')
        `) as { prosrc: string }[];

        await tx.unsafe(`
          CREATE OR REPLACE FUNCTION awcms_workflow_purge_instance(p_tenant_id uuid, p_instance_id uuid)
          RETURNS TABLE (purged boolean, decisions_deleted integer, assignments_deleted integer,
                         join_arrivals_deleted integer, tasks_deleted integer)
          LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
          AS $function$${rows[0]!.prosrc.replace(
            "OR NOT awcms_workflow_instance_purge_eligible(p_tenant_id, p_instance_id)",
            ""
          )}$function$
        `);
        await tx.unsafe(
          `ALTER FUNCTION awcms_workflow_purge_instance(uuid, uuid) OWNER TO awcms_workflow_purge_owner`
        );
      });

      expect(FINDING(body)).toContain("its body is no longer the reviewed one");
    });

    test("an OMES (or any) key to an instance that is SET NULL or not validated is a finding", async () => {
      const setNull = await findingsAfter(async (tx) => {
        await tx.unsafe(`
          ALTER TABLE awcms_omes_ai_egress_approvals DROP CONSTRAINT awcms_omes_egress_approvals_instance_tenant_fk;
          ALTER TABLE awcms_omes_ai_egress_approvals ADD CONSTRAINT awcms_omes_egress_approvals_instance_tenant_fk
            FOREIGN KEY (tenant_id, workflow_instance_id) REFERENCES awcms_workflow_instances (tenant_id, id)
            ON DELETE SET NULL (workflow_instance_id)`);
      });

      expect(FINDING(setNull)).toContain("must be a validated NO ACTION key");

      const notValid = await findingsAfter(async (tx) => {
        await tx.unsafe(`
          ALTER TABLE awcms_omes_operation_requests DROP CONSTRAINT awcms_omes_operation_requests_workflow_instance_id_fkey;
          ALTER TABLE awcms_omes_operation_requests ADD CONSTRAINT awcms_omes_operation_requests_workflow_instance_id_fkey
            FOREIGN KEY (workflow_instance_id) REFERENCES awcms_workflow_instances (id) NOT VALID`);
      });

      expect(FINDING(notValid)).toContain("NOT VALIDATED");

      const newKey = await findingsAfter(async (tx) => {
        await tx.unsafe(`
          CREATE TABLE awcms_probe_ref (id uuid PRIMARY KEY, i uuid REFERENCES awcms_workflow_instances (id) ON DELETE CASCADE)`);
      });

      expect(FINDING(newKey)).toContain("awcms_probe_ref");
    });

    test("a function added to the owner, or a relation it owns, is a finding", async () => {
      const findings = await findingsAfter(async (tx) => {
        await tx.unsafe(`
          CREATE FUNCTION awcms_probe_extra() RETURNS integer LANGUAGE sql AS 'SELECT 1';
          ALTER FUNCTION awcms_probe_extra() OWNER TO awcms_workflow_purge_owner;
        `);
      });

      expect(FINDING(findings)).toContain("is not a reviewed pin");
    });

    test("the floors: a dropped, widened or re-targeted floor is a finding", async () => {
      for (const statement of [
        "DROP POLICY awcms_workflow_decisions_purge_floor ON awcms_workflow_decisions",
        `DROP POLICY awcms_workflow_instances_purge_floor ON awcms_workflow_instances;
         CREATE POLICY awcms_workflow_instances_purge_floor ON awcms_workflow_instances
           AS RESTRICTIVE FOR DELETE TO awcms_workflow_purge_owner USING (true)`,
        `DROP POLICY awcms_workflow_tasks_purge_floor ON awcms_workflow_tasks;
         CREATE POLICY awcms_workflow_tasks_purge_floor ON awcms_workflow_tasks
           AS RESTRICTIVE FOR DELETE TO awcms_workflow_purge_owner, awcms_app
           USING (awcms_workflow_instance_purge_eligible(tenant_id, workflow_instance_id))`,
        "DROP POLICY awcms_workflow_purge_tombstones_owner_floor ON awcms_workflow_purge_tombstones"
      ]) {
        const findings = await findingsAfter(async (tx) => {
          await tx.unsafe(statement);
        });

        expect(FINDING(findings)).toMatch(
          /restrictive policy .*_purge_floor|restrictive policy .*owner_floor|is missing/
        );
      }
    });

    test("a PERMISSIVE policy that widens the owner, a RESTRICTIVE one that hides a referencer, and a changed tenant isolation are findings", async () => {
      const permissive = await findingsAfter(async (tx) => {
        await tx.unsafe(`
          CREATE POLICY zz_widen ON awcms_workflow_decisions AS PERMISSIVE FOR DELETE
            TO awcms_workflow_purge_owner USING (true)`);
      });

      expect(FINDING(permissive)).toContain("PERMISSIVE policy zz_widen");

      const hiding = await findingsAfter(async (tx) => {
        await tx.unsafe(`
          CREATE POLICY zz_hide ON awcms_hr_attendance_corrections AS RESTRICTIVE FOR SELECT
            TO awcms_workflow_purge_owner USING (false)`);
      });

      expect(FINDING(hiding)).toContain("could hide a referencing row");

      const changed = await findingsAfter(async (tx) => {
        await tx.unsafe(`
          DROP POLICY awcms_procurement_documents_tenant_isolation ON awcms_procurement_documents;
          CREATE POLICY awcms_procurement_documents_tenant_isolation ON awcms_procurement_documents
            USING (tenant_id = current_setting('app.current_tenant_id')::uuid AND status <> 'draft')`);
      });

      expect(FINDING(changed)).toContain(
        "not the table's tenant isolation exactly"
      );
    });

    test("the exemption triggers: a dropped role test, a dropped eligibility call or a widened role name is a finding", async () => {
      const decisions = await findingsAfter(async (tx) => {
        const rows = (await tx`
          SELECT prosrc FROM pg_proc
          WHERE oid = to_regprocedure('awcms_workflow_decisions_reject_mutation()')
        `) as { prosrc: string }[];
        const edited = rows[0]!.prosrc.replace(
          "IF current_user = 'awcms_workflow_purge_owner' THEN",
          "IF true THEN"
        );

        expect(edited).not.toBe(rows[0]!.prosrc);

        await tx.unsafe(`
          CREATE OR REPLACE FUNCTION awcms_workflow_decisions_reject_mutation()
          RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
          AS $f$${edited}$f$`);
      });

      expect(FINDING(decisions)).toContain(
        "awcms_workflow_decisions_append_only"
      );

      const instances = await findingsAfter(async (tx) => {
        const rows = (await tx`
          SELECT prosrc FROM pg_proc
          WHERE oid = to_regprocedure('awcms_workflow_instances_guard()')
        `) as { prosrc: string }[];
        const edited = rows[0]!.prosrc.replace(
          "IF public.awcms_workflow_instance_purge_eligible(OLD.tenant_id, OLD.id) THEN",
          "IF true THEN"
        );

        expect(edited).not.toBe(rows[0]!.prosrc);

        await tx.unsafe(`
          CREATE OR REPLACE FUNCTION awcms_workflow_instances_guard()
          RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
          AS $f$${edited}$f$`);
      });

      expect(FINDING(instances)).toContain("awcms_workflow_instances_guard");

      const shared = await findingsAfter(async (tx) => {
        await tx.unsafe(
          `ALTER TABLE awcms_workflow_tasks DISABLE TRIGGER awcms_workflow_tasks_no_delete`
        );
      });

      expect(FINDING(shared)).toContain("awcms_workflow_tasks_no_delete");
    });
  });

  describe("the purge probe catches a behaviour that drifted (without the pins)", () => {
    async function purgeProbeAfter(
      mutation: (tx: Bun.TransactionSQL) => Promise<void>
    ): Promise<string[]> {
      let found: string[] = [];

      try {
        await getAdminSql().begin(async (tx) => {
          await mutation(tx);
          found = (await probeWorkflowPurge(tx as unknown as Bun.SQL)).findings;
          throw new Rollback();
        });
      } catch (error) {
        if (!(error instanceof Rollback)) throw error;
      }

      return found;
    }

    test("a purge function that skips the eligibility test is a probe finding", async () => {
      const findings = await purgeProbeAfter(async (tx) => {
        // The two defences behind the function are removed too, so the test
        // isolates the probe: the body alone is what is wrong.
        await tx.unsafe(`
          DROP POLICY awcms_workflow_instances_purge_floor ON awcms_workflow_instances;
          DROP POLICY awcms_workflow_tasks_purge_floor ON awcms_workflow_tasks;
          DROP POLICY awcms_workflow_decisions_purge_floor ON awcms_workflow_decisions;
          DROP POLICY awcms_workflow_task_assignments_purge_floor ON awcms_workflow_task_assignments;
          DROP POLICY awcms_workflow_join_arrivals_purge_floor ON awcms_workflow_join_arrivals;
          ALTER FUNCTION awcms_workflow_instance_purge_eligible(uuid, uuid) RENAME TO awcms_probe_real_eligible;
          CREATE FUNCTION awcms_workflow_instance_purge_eligible(p_tenant_id uuid, p_instance_id uuid)
            RETURNS boolean LANGUAGE sql STABLE AS 'SELECT true';
          GRANT EXECUTE ON FUNCTION awcms_workflow_instance_purge_eligible(uuid, uuid) TO awcms_workflow_purge_owner;
        `);
      });

      expect(findings.join(" || ")).toMatch(
        /purged or answered differently|lost rows/
      );
    });

    test("a floor that lets the owner delete a young tree directly is a probe finding", async () => {
      const findings = await purgeProbeAfter(async (tx) => {
        await tx.unsafe(`
          DROP POLICY awcms_workflow_decisions_purge_floor ON awcms_workflow_decisions;
          ALTER TABLE awcms_workflow_decisions DISABLE TRIGGER awcms_workflow_decisions_append_only;
        `);
      });

      expect(findings.join(" || ")).toMatch(
        /deleted \d+ decision\(s\) of a young instance directly|lost rows/
      );
    });

    test("an owner role that gained UPDATE is a probe finding", async () => {
      const findings = await purgeProbeAfter(async (tx) => {
        await tx.unsafe(`
          GRANT UPDATE (decision) ON awcms_workflow_decisions TO awcms_workflow_purge_owner;
          ALTER TABLE awcms_workflow_decisions DISABLE TRIGGER awcms_workflow_decisions_append_only;
          CREATE POLICY zz_upd ON awcms_workflow_decisions AS PERMISSIVE FOR UPDATE TO awcms_workflow_purge_owner USING (true) WITH CHECK (true);
        `);
      });

      expect(findings.join(" || ")).toContain("could UPDATE or lock");
    });
  });

  describe("the probe catches a behaviour that drifted (without the body pin)", () => {
    async function probeAfter(
      mutation: (tx: Bun.TransactionSQL) => Promise<void>
    ): Promise<string[]> {
      let found: string[] = [];

      try {
        await getAdminSql().begin(async (tx) => {
          await mutation(tx);

          // A savepoint-aware probe on the same transaction: the probe rolls its own work back.
          found = (await probeWorkflowRetentionExpand(tx as unknown as Bun.SQL))
            .findings;
          throw new Rollback();
        });
      } catch (error) {
        if (!(error instanceof Rollback)) throw error;
      }

      return found;
    }

    for (const [label, edit, expected] of [
      [
        "no floor",
        (body: string) =>
          body.replace(
            /make_interval\(\s*months => COALESCE\(\s*\(SELECT r\.min_retention_months[\s\S]*?\),\s*24\s*\)\s*\)/,
            "interval '1825 days'"
          ),
        "120-month resource type"
      ],
      [
        "no status test",
        (body: string) =>
          body.replace(
            "i.status IN ('approved', 'rejected', 'cancelled')",
            "true"
          ),
        "pending instance is eligible"
      ],
      [
        "no hold clause",
        (body: string) =>
          body.replace(
            /AND NOT EXISTS \(\s*SELECT 1 FROM public\.awcms_data_lifecycle_legal_holds[\s\S]*?\)\s*FROM public\.awcms_workflow_instances i/,
            "FROM public.awcms_workflow_instances i"
          ),
        "hold"
      ],
      [
        "updated_at as the clock",
        (body: string) =>
          body.replace(
            "COALESCE(i.completed_at, i.updated_at)",
            "i.updated_at"
          ),
        "back-dated updated_at"
      ]
    ] as const) {
      test(`eligibility with ${label} is a probe finding`, async () => {
        const findings = await probeAfter((tx) => redefineEligible(tx, edit));

        expect(findings.join(" ")).toContain(expected);
      });
    }
  });
});
