/**
 * What a mutation of a payroll run answers (Issue #960; the masking decision of Issue
 * #1095). Whoever takes a step may hold no permission to read a run, and a mutation
 * records no sensitive read, so the answer names no total, no count and no person: what
 * is in the run is read through `GET /runs/{id}`. Built from an allow-list, so a column
 * added later does not leave by default. The same function projects a stored
 * `Idempotency-Key` body.
 */
export const RUN_RECEIPT_KEYS = [
  "id",
  "periodId",
  "runNo",
  "kind",
  "currencyCode",
  "status",
  "sodMode",
  "calculationRevision",
  "reversesRunId",
  "createdAt",
  "approvedAt",
  "finalizedAt",
  "paidAt",
  "cancelledAt"
] as const;

/**
 * `OTHER_RUN_IN_PERIOD`: another run of the period can hold the same employees, and one of
 * the two is `off_cycle`. The database refuses to pay an employee twice between two
 * regular runs only, so a person has to compare them.
 * `CALCULATION_FINDINGS`: the calculation left findings (`GET /runs/{id}/calculation`);
 * the run cannot be approved, and without a line it kept its state.
 */
export const RUN_WARNINGS = [
  "OTHER_RUN_IN_PERIOD",
  "CALCULATION_FINDINGS"
] as const;
export type RunWarning = (typeof RUN_WARNINGS)[number];

export function toRunReceipt(
  raw: unknown,
  warnings: readonly RunWarning[] = []
): Record<string, unknown> {
  const receipt: Record<string, unknown> = { masked: true, warnings };

  if (typeof raw === "object" && raw !== null) {
    for (const key of RUN_RECEIPT_KEYS) {
      if (Object.hasOwn(raw, key)) {
        receipt[key] = (raw as Record<string, unknown>)[key];
      }
    }
  }

  return receipt;
}

export function projectStoredRunBody(body: unknown): unknown {
  const data =
    typeof body === "object" && body !== null
      ? (body as { data?: unknown }).data
      : undefined;
  const stored =
    typeof data === "object" && data !== null
      ? (data as { warnings?: unknown }).warnings
      : undefined;
  const warnings = RUN_WARNINGS.filter(
    (warning) => Array.isArray(stored) && stored.includes(warning)
  );

  return { success: true, data: toRunReceipt(data, warnings), meta: {} };
}
