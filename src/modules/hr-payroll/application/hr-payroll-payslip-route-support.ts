/** What the payslip routes share (Issue #961): input and the ownership grant. */
import { fail } from "../../_shared/api-response";
import {
  decodeKeysetCursor,
  type KeysetCursor
} from "../../_shared/keyset-pagination";
import { asUuid, badId } from "./hr-payroll-route-support";

/** The `?cursor=` of a list, or the 400 that names it. */
export function readPayslipCursor(
  url: URL
): { cursor: KeysetCursor | undefined } | Response {
  const text = url.searchParams.get("cursor");

  if (!text) return { cursor: undefined };

  const cursor = decodeKeysetCursor(text);

  return cursor
    ? { cursor }
    : fail(400, "VALIDATION_ERROR", "cursor is not valid.");
}

/**
 * `?mine=true` of the list: the caller's own payslips. Absent means the operator list
 * of one run; any other value, or both, is refused rather than guessed.
 */
export function readMine(url: URL): boolean | Response {
  const text = url.searchParams.get("mine");

  if (text === null) return false;

  return text === "true" && url.searchParams.get("runId") === null
    ? true
    : fail(
        400,
        "VALIDATION_ERROR",
        "mine must be true, and is not combined with runId."
      );
}

/** The required `?runId=` of the operator list and the export. */
export function readRunId(url: URL): string | Response {
  return asUuid(url.searchParams.get("runId")) ?? badId("runId");
}

export function payslipNotFound(): Response {
  return fail(404, "RESOURCE_NOT_FOUND", "Payslip not found.");
}

/**
 * The ownership basis of an employee reading their own payslips
 * (`docs/awcms/hr-payroll.md` section 12, S2): a login linked to a live employment.
 * It does not look at the payslip that was asked for, so another person's, an
 * unreleased one and one that does not exist all answer the same 404. It opens the
 * guard only: a handler that goes on to another person's payslip asks the roles
 * again. Never used on a write.
 */
export async function ownPayslipGrant(context: {
  tx: Bun.TransactionSQL;
  tenantId: string;
  tenantUserId: string;
}): Promise<{ granted: boolean; reason: string }> {
  const rows = (await context.tx`
    SELECT 1 FROM awcms_hr_employments
    WHERE tenant_id = ${context.tenantId}
      AND tenant_user_id = ${context.tenantUserId} AND deleted_at IS NULL
    LIMIT 1
  `) as unknown[];

  return {
    granted: rows.length > 0,
    reason: "employee reads their own released payslips"
  };
}
