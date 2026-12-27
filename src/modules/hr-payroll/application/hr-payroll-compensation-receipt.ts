/**
 * What a compensation mutation answers (Issue #957; the masking decision of
 * Issue #1095). The caller may only have the power to propose or decide, and a
 * mutation records no sensitive read, so the answer names no amount and no
 * employee. Built from an allow-list: a column added later does not leave by
 * default. The same function projects a stored `Idempotency-Key` body, so a
 * replay is no way around it either.
 */
export const COMPENSATION_RECEIPT_KEYS = [
  "id",
  "version",
  "status",
  "effectiveFrom",
  "payBasis",
  "currencyCode",
  "proposedAt",
  "approvedAt",
  "rejectedAt"
] as const;

export function toCompensationReceipt(raw: unknown): Record<string, unknown> {
  const receipt: Record<string, unknown> = { masked: true };

  if (typeof raw === "object" && raw !== null) {
    for (const key of COMPENSATION_RECEIPT_KEYS) {
      if (Object.hasOwn(raw, key)) {
        receipt[key] = (raw as Record<string, unknown>)[key];
      }
    }
  }

  return receipt;
}

export function projectStoredCompensationBody(body: unknown): unknown {
  const data =
    typeof body === "object" && body !== null
      ? (body as { data?: unknown }).data
      : undefined;

  return { success: true, data: toCompensationReceipt(data), meta: {} };
}
