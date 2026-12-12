/**
 * Issue #1818 / ADR-0185 section 5: the referencer catalogue of the workflow
 * purge. `awcms_workflow_instance_referenced` (`sql/759`) is the only place that
 * knows which tables point at an instance. Nothing in the schema forces a new
 * consumer to be named there, so this test reads EVERY migration and turns RED
 * when a table stores an instance id and the function neither reads it nor is
 * excused below with a reason.
 *
 * The mutation proofs are in this file: the same checker is run over synthetic
 * migrations (an unregistered column, a function that stopped reading a table, a
 * stale exemption) and must say so.
 *
 * Pure: reads `sql/` only.
 */
import { describe, expect, test } from "bun:test";

import { loadMigrations } from "../scripts/lib/migrations";
import {
  checkReferencerCatalogue,
  findInstanceReferencers,
  type SqlFile
} from "../scripts/lib/workflow-retention-catalogue";

/**
 * Tables that hold an instance id and are deliberately NOT read by the function,
 * each with the reason. Both are CHILDREN of the instance: the purge removes
 * them in the same call, ahead of the instance row, so they never hold it.
 */
const EXEMPT: Readonly<Record<string, string>> = {
  awcms_workflow_tasks:
    "A child of the instance: the purge deletes a terminal instance's tasks in the same call, before the instance row (ADR-0185 section 1).",
  awcms_workflow_join_arrivals:
    "A child of the instance: the purge deletes its join arrivals in the same call, before the instance row (ADR-0185 section 1)."
};

const REAL = loadMigrations();

/** The two migrations a synthetic scenario adds to the real ones. */
function withExtra(...extra: SqlFile[]): SqlFile[] {
  return [...REAL, ...extra];
}

describe("workflow instance referencer catalogue (sql/759)", () => {
  test("the scan sees the four referencers and the two children (it is not blind)", () => {
    const found = [...findInstanceReferencers(REAL).keys()].sort();

    expect(found).toEqual([
      "awcms_hr_attendance_corrections",
      "awcms_omes_ai_egress_approvals",
      "awcms_omes_operation_requests",
      "awcms_procurement_documents",
      "awcms_workflow_join_arrivals",
      "awcms_workflow_tasks"
    ]);
  });

  test("every table that holds an instance id is read by the function or excused with a reason", () => {
    const result = checkReferencerCatalogue(REAL, EXEMPT);

    expect(result.functionMissing).toBe(false);
    expect(result.unregistered).toEqual([]);
    expect(result.columnNotRead).toEqual([]);
    expect(result.functionReadsMissingTable).toEqual([]);
    expect(result.staleExemptions).toEqual([]);
  });

  test("a new table with an instance id column is a finding", () => {
    const result = checkReferencerCatalogue(
      withExtra({
        name: "999_awcms_synthetic_plain_column.sql",
        sql: `CREATE TABLE awcms_synthetic_approvals (
                id uuid PRIMARY KEY,
                tenant_id uuid NOT NULL,
                approval_instance_id uuid
              );`
      }),
      EXEMPT
    );

    expect(result.unregistered).toEqual(["awcms_synthetic_approvals"]);
  });

  test("a column added by ALTER TABLE, with or without a foreign key, is a finding", () => {
    const plain = checkReferencerCatalogue(
      withExtra({
        name: "999_awcms_synthetic_alter.sql",
        sql: `ALTER TABLE awcms_synthetic_docs ADD COLUMN IF NOT EXISTS workflow_instance_id uuid;`
      }),
      EXEMPT
    );
    const keyed = checkReferencerCatalogue(
      withExtra({
        name: "999_awcms_synthetic_fk.sql",
        sql: `ALTER TABLE awcms_synthetic_docs
                ADD COLUMN IF NOT EXISTS decided_by_run uuid
                  REFERENCES awcms_workflow_instances (id) ON DELETE SET NULL;`
      }),
      EXEMPT
    );

    expect(plain.unregistered).toEqual(["awcms_synthetic_docs"]);
    expect(keyed.unregistered).toEqual(["awcms_synthetic_docs"]);
  });

  test("a composite foreign key written as a table constraint is a finding", () => {
    const result = checkReferencerCatalogue(
      withExtra({
        name: "999_awcms_synthetic_composite.sql",
        sql: `ALTER TABLE awcms_synthetic_docs
                ADD CONSTRAINT awcms_synthetic_docs_instance_fkey
                FOREIGN KEY (tenant_id, run_ref)
                REFERENCES awcms_workflow_instances (tenant_id, id);`
      }),
      EXEMPT
    );

    expect(result.unregistered).toEqual(["awcms_synthetic_docs"]);
  });

  test("a comment that mentions a column is not a reference", () => {
    const result = checkReferencerCatalogue(
      withExtra({
        name: "999_awcms_synthetic_comment.sql",
        sql: `-- ALTER TABLE awcms_synthetic_docs ADD COLUMN workflow_instance_id uuid;
              /* approval_instance_id uuid REFERENCES awcms_workflow_instances */`
      }),
      EXEMPT
    );

    expect(result.unregistered).toEqual([]);
  });

  test("a function that stops reading one of its tables is a finding", () => {
    const stripped = REAL.map((file) =>
      file.name.startsWith("759_")
        ? {
            ...file,
            sql: file.sql.replace(
              /\s+OR EXISTS \(\s+SELECT 1 FROM public\.awcms_procurement_documents d[\s\S]*?\)\s+(?=OR EXISTS)/,
              "\n    "
            )
          }
        : file
    );

    expect(stripped.find((f) => f.name.startsWith("759_"))!.sql).not.toContain(
      "awcms_procurement_documents d"
    );

    const result = checkReferencerCatalogue(stripped, EXEMPT);

    expect(result.unregistered).toContain("awcms_procurement_documents");
  });

  test("a function that reads the table but compares another column is a finding", () => {
    const edited = REAL.map((file) =>
      file.name.startsWith("759_")
        ? {
            ...file,
            sql: file.sql.replace(
              "d.approval_instance_id = p_instance_id",
              "d.id = p_instance_id"
            )
          }
        : file
    );
    const result = checkReferencerCatalogue(edited, EXEMPT);

    expect(result.columnNotRead).toEqual([
      "awcms_procurement_documents.approval_instance_id"
    ]);
  });

  test("an exemption for a table that holds no instance id, one that the function reads, or one with no reason, is stale", () => {
    const result = checkReferencerCatalogue(REAL, {
      ...EXEMPT,
      awcms_blog_posts: "not a referencer at all",
      awcms_omes_operation_requests: "the function reads it",
      awcms_workflow_tasks: "   "
    });

    expect(result.staleExemptions.sort()).toEqual([
      "awcms_blog_posts (no longer holds an instance id)",
      "awcms_omes_operation_requests (the function reads it now)",
      "awcms_workflow_tasks (no reason)"
    ]);
  });

  test("a missing function is reported, not skipped", () => {
    const result = checkReferencerCatalogue(
      REAL.filter((file) => !file.name.startsWith("759_")),
      EXEMPT
    );

    expect(result.functionMissing).toBe(true);
  });

  test("a function that reads a table no migration creates is a finding", () => {
    const edited = REAL.map((file) =>
      file.name.startsWith("759_")
        ? {
            ...file,
            sql: file.sql.replace(
              "public.awcms_omes_operation_requests o",
              "public.awcms_omes_operation_requests_renamed o"
            )
          }
        : file
    );
    const result = checkReferencerCatalogue(edited, EXEMPT);

    expect(result.functionReadsMissingTable).toEqual([
      "awcms_omes_operation_requests_renamed"
    ]);
  });
});
