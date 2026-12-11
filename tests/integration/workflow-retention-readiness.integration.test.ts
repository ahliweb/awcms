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
  pinTriggerFunction,
  pinTriggerSet
} from "../../scripts/security-readiness";
import {
  WORKFLOW_COMPLETED_CLOCK_TRIGGER,
  WORKFLOW_RETENTION_FUNCTIONS,
  WORKFLOW_RETENTION_TRIGGER_SETS,
  WORKFLOW_TOMBSTONE_TRIGGERS,
  pinPlainFunction,
  pinWorkflowRetentionExpand,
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

  for (const pin of [
    WORKFLOW_COMPLETED_CLOCK_TRIGGER,
    ...WORKFLOW_TOMBSTONE_TRIGGERS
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

suite("workflow retention readiness pins (Issue #1818, S1)", () => {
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
        await tx`DROP FUNCTION awcms_workflow_instance_purge_eligible(uuid, uuid)`;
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
            /GREATEST\(\s*24,\s*COALESCE\(\s*\(SELECT r\.min_retention_months[\s\S]*?\),\s*24\s*\)\s*\)/,
            "24"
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
