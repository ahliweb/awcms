/**
 * The CSV of the lead export (Issue #1675, ADR-0153 section 4 and L9).
 *
 * Pure text: no database, no clock. The rows come from `listLeadsForExport`
 * (`lead-directory.ts`), already confined to the caller's business scope.
 *
 * ## What leaves the system
 *
 * One row per live lead with a FIXED column set (owner decision of 16 December
 * 2026): the lead id, pipeline (id and name), stage key and category, status,
 * owner id, first source kind, created and updated time, and the lead's live
 * contact points in their stored MASKED form (`kind:mask`, `;`-separated).
 * Never the display name, a staff note, a typed extension value, a reason, an
 * external customer reference or a decrypted contact value: the set is closed
 * here, in {@link LEAD_EXPORT_COLUMNS}, and a column can only be added by
 * changing this file and the contract that names it.
 *
 * ## Formula neutralisation
 *
 * EVERY cell, the header included, goes through `csvCellForWrite`
 * (`src/lib/security/csv-formula.ts`, the repository's one CSV writer; the
 * structural scan in `scripts/lib/csv-writer-scan.ts` fails the build if this
 * file stops using it). A pipeline name is tenant-chosen text and a mask can
 * start with `+`, so the rule is applied to the cell and not trusted to the
 * column.
 */
import { csvCellForWrite } from "../../../lib/security/csv-formula";
import type { LeadExportRow } from "./lead-directory";

/** The most rows one export carries; one more is refused, never cut (Issue #1675). */
export const LEAD_EXPORT_MAX_ROWS = 5000;

/** What the route serves the file as (kept here, with the writer that makes it). */
export const LEAD_EXPORT_CONTENT_TYPE = "text/csv; charset=utf-8";

/** The closed column set, in file order. */
export const LEAD_EXPORT_COLUMNS = [
  "id",
  "pipeline_id",
  "pipeline_name",
  "stage_key",
  "stage_category",
  "status",
  "owner_tenant_user_id",
  "first_source_kind",
  "created_at",
  "updated_at",
  "contact_points"
] as const;

/** Writes the cells of one row, in the order of {@link LEAD_EXPORT_COLUMNS}. */
function cellsOf(row: LeadExportRow): unknown[] {
  return [
    row.id,
    row.pipelineId,
    row.pipelineName,
    row.stageKey,
    row.stageCategory,
    row.status,
    row.ownerTenantUserId,
    row.firstSourceKind,
    row.createdAt,
    row.updatedAt,
    row.contactPoints.map((point) => `${point.kind}:${point.masked}`).join(";")
  ];
}

/** RFC 4180 CSV with CRLF line ends and a header row; empty when no lead matched (header only). */
export function leadExportCsv(rows: readonly LeadExportRow[]): string {
  const lines = [
    LEAD_EXPORT_COLUMNS.map((name) => csvCellForWrite(name)).join(","),
    ...rows.map((row) =>
      cellsOf(row)
        .map((cell) => csvCellForWrite(cell))
        .join(",")
    )
  ];

  return `${lines.join("\r\n")}\r\n`;
}
