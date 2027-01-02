/**
 * What adding a payslip note answers (Issue #961; the masking decision of Issue
 * #1095): ids and a time, no amount and not the text. Built from an allow-list, and
 * the same function projects a stored `Idempotency-Key` body.
 */
export const PAYSLIP_NOTE_RECEIPT_KEYS = [
  "id",
  "payslipId",
  "createdAt"
] as const;

export function toPayslipNoteReceipt(raw: unknown): Record<string, unknown> {
  const receipt: Record<string, unknown> = { masked: true };

  if (typeof raw === "object" && raw !== null) {
    for (const key of PAYSLIP_NOTE_RECEIPT_KEYS) {
      if (Object.hasOwn(raw, key)) {
        receipt[key] = (raw as Record<string, unknown>)[key];
      }
    }
  }

  return receipt;
}

export function projectStoredPayslipNoteBody(body: unknown): unknown {
  const data =
    typeof body === "object" && body !== null
      ? (body as { data?: unknown }).data
      : undefined;

  return { success: true, data: toPayslipNoteReceipt(data), meta: {} };
}
