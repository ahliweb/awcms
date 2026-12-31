/**
 * Retention of `awcms_comments_reports` (Issue #1933, owner decisions of 9
 * December 2026: anonymise the reporter hash and empty `detail` 90 days after
 * the report is resolved, delete it 395 days (13 months) after, never touch an
 * `open` report). Everything provable WITHOUT a database:
 *
 *   - the windows, the descriptor, the migration and the security-readiness pins
 *     say the SAME numbers (four copies of one fact; a copy that drifts is a
 *     retention control that no longer matches the owner's decision);
 *   - the sweep statements name the status, the clock and the sentinel the
 *     migration's guard reads, and the report rows are never rewritten before a
 *     delete;
 *   - the ledger no longer lists the table, and the descriptor is delegated to a
 *     job and a function that exist.
 *
 * What the database does with them is `tests/integration/
 * comments-report-retention.integration.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { TABLES_PREDATING_THE_RULE } from "../scripts/data-lifecycle-table-coverage-check";
import {
  COMMENTS_REPORTS_RETENTION_FLOOR_POLICIES,
  COMMENTS_REPORTS_RETENTION_TRIGGERS,
  WORKER_COLUMN_GRANTS
} from "../scripts/security-readiness";
import {
  anonymizeResolvedReports,
  purgeResolvedReports
} from "../src/modules/comments/application/comment-retention";
import {
  REPORT_ANONYMIZE_AFTER_DAYS,
  REPORT_DELETE_AFTER_DAYS
} from "../src/modules/comments/domain/report-retention-windows";
import {
  COMMENTS_REPORTS_LIFECYCLE_KEY,
  commentsModule
} from "../src/modules/comments/module";
import { validateLifecycleDescriptorShape } from "../src/modules/data-lifecycle/domain/lifecycle-registry";

function read(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

const descriptor = commentsModule.dataLifecycle!.find(
  (entry) => entry.key === COMMENTS_REPORTS_LIFECYCLE_KEY
)!;

describe("the owner's windows", () => {
  test("are 90 days and 395 days (13 months)", () => {
    expect(REPORT_ANONYMIZE_AFTER_DAYS).toBe(90);
    expect(REPORT_DELETE_AFTER_DAYS).toBe(395);
  });

  test("the descriptor, the migration and the pins carry the same numbers", () => {
    const migration = read("sql/985_awcms_comments_reports_retention.sql");

    expect(descriptor.retentionMinDays).toBe(REPORT_DELETE_AFTER_DAYS);
    expect(descriptor.defaultRetentionDays).toBe(REPORT_DELETE_AFTER_DAYS);
    expect(migration).toContain("OLD.created_at >= now() - interval '90 days'");
    expect(migration).toContain(
      "status IN ('reviewed', 'dismissed') AND resolved_at < now() - interval '395 days'"
    );
    expect(COMMENTS_REPORTS_RETENTION_FLOOR_POLICIES[0]!.expression).toContain(
      "395 days"
    );
    expect(
      COMMENTS_REPORTS_RETENTION_TRIGGERS.find((t) =>
        t.trigger.endsWith("worker_guard")
      )!.body
    ).toContain("interval '90 days'");
  });
});

describe("the descriptor", () => {
  test("is a valid delegated descriptor keyed on the resolution clock", () => {
    expect(validateLifecycleDescriptorShape("comments", descriptor)).toEqual(
      []
    );
    expect(descriptor.executionMode).toBe("delegated");
    expect(descriptor.tableName).toBe("awcms_comments_reports");
    expect(descriptor.cursorColumn).toBe("resolved_at");
    expect(descriptor.legalHold).toEqual({
      applicable: true,
      precedence: "overrides_retention"
    });
  });

  test("points at a job and a function that exist", () => {
    const adopter = descriptor.existingAdopter!;
    const [file, fn] = adopter.purgeFunctionRef.split("#");

    expect(adopter.jobCommand).toBe("bun run comments:retention");
    expect(read(file!)).toContain(`export async function ${fn}`);
    expect(
      commentsModule.jobs!.some((job) => job.command === adopter.jobCommand)
    ).toBe(true);
    expect(typeof anonymizeResolvedReports).toBe("function");
    expect(typeof purgeResolvedReports).toBe("function");
  });

  test("the table left the legacy ledger", () => {
    expect(TABLES_PREDATING_THE_RULE).not.toContain("awcms_comments_reports");
    expect(TABLES_PREDATING_THE_RULE).toContain(
      "awcms_comments_moderation_events"
    );
  });
});

describe("the sweep statements", () => {
  const source = read("src/modules/comments/application/comment-retention.ts");
  const anonymize = source.slice(
    source.indexOf("export async function anonymizeResolvedReports"),
    source.indexOf("export async function purgeResolvedReports")
  );
  const purge = source.slice(
    source.indexOf("export async function purgeResolvedReports"),
    source.indexOf("export type ReportRetentionPreview")
  );

  test("anonymising ages from creation in any status; deleting ages from the resolution of a positively named status", () => {
    // The SQL only: the docblock of the next function is inside this slice.
    const anonymizeSql = anonymize.slice(
      anonymize.indexOf("tx`"),
      anonymize.indexOf("RETURNING r.id")
    );

    expect(anonymizeSql).toContain("created_at < now()");
    expect(anonymizeSql).not.toContain("resolved_at");
    expect(anonymizeSql).not.toContain("status");
    expect(purge).toContain("status IN ('reviewed', 'dismissed')");
    expect(purge).toContain("resolved_at < now()");
    expect(purge).not.toContain("status <> 'open'");
    for (const statement of [anonymize, purge]) {
      expect(statement).toContain("isDescriptorHeld(");
      expect(statement).toContain("COMMENTS_REPORTS_LIFECYCLE_KEY");
    }
  });

  test("no resolved/not-open negation survives anywhere: the resolved set is the positive list", () => {
    for (const file of [
      "sql/985_awcms_comments_reports_retention.sql",
      "src/modules/comments/application/comment-retention.ts",
      "scripts/security-readiness.ts"
    ]) {
      const code = read(file)
        .split("\n")
        .filter((line) => !/^\s*(--|\/\/|\*|\/\*)/.test(line))
        .join("\n");
      const slice = file.endsWith("security-readiness.ts")
        ? code.slice(
            code.indexOf("COMMENTS_REPORTS_RETENTION_FLOOR_POLICIES"),
            code.indexOf(
              "export async function probeCommentsReportRetentionFloors"
            )
          )
        : code;

      expect(slice, file).not.toMatch(/status <> 'open'/);
    }
  });

  test("anonymising writes the sentinel shape the guard accepts, and empties detail", () => {
    expect(anonymize).toContain("detail = NULL");
    expect(anonymize).toContain(
      "reporter_ip_hash = 'anonymized:' || gen_random_uuid()::text"
    );
    expect(anonymize).toContain("reporter_ip_hash NOT LIKE 'anonymized:%'");
  });

  test("the script deletes before it anonymises", () => {
    const script = read("scripts/comments-retention.ts");

    expect(script.indexOf("purgeResolvedReports,")).toBeGreaterThan(-1);
    expect(
      script.indexOf("[purgeResolvedReports") <
        script.indexOf("[anonymizeResolvedReports")
    ).toBe(true);
  });
});

describe("the worker's privileges", () => {
  test("read five columns and write two, never the clock, the status or the free text it erases", () => {
    const grants = WORKER_COLUMN_GRANTS["awcms_comments_reports"]!;

    expect(grants.SELECT).toEqual([
      "id",
      "tenant_id",
      "status",
      "created_at",
      "resolved_at",
      "reporter_ip_hash"
    ]);
    expect(grants.UPDATE).toEqual(["reporter_ip_hash", "detail"]);
  });

  test("the migration states the resolved-clock invariant as a CHECK after the backfill", () => {
    const migration = read("sql/985_awcms_comments_reports_retention.sql");

    expect(migration).toContain(
      "CHECK ((status IN ('reviewed', 'dismissed')) = (resolved_at IS NOT NULL))"
    );
    expect(migration.indexOf("ADD CONSTRAINT")).toBeGreaterThan(
      migration.indexOf("SET status = status")
    );
  });

  test("the migration grants exactly that, plus DELETE behind a RESTRICTIVE floor", () => {
    const migration = read("sql/985_awcms_comments_reports_retention.sql");

    expect(migration).toContain(
      "GRANT SELECT (id, tenant_id, status, created_at, resolved_at, reporter_ip_hash)"
    );
    expect(migration).toContain("GRANT UPDATE (reporter_ip_hash, detail)");
    expect(migration).toContain("AS RESTRICTIVE");
    expect(migration).toContain("FORCE ROW LEVEL SECURITY");
    expect(migration).not.toMatch(/GRANT (ALL|INSERT)/);
    // The functions lock their search_path.
    expect(migration.match(/SET search_path = public, pg_temp/g)).toHaveLength(
      2
    );
  });
});
