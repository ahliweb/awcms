/**
 * What a payout account mutation answers (Issue #959, the masking decision of Issue
 * #1095). Neither answer names the account, its mask, its holder or the employee.
 * The same functions project a stored `Idempotency-Key` body.
 */

/** Adding answers this and only this, whatever happened: see `addPayoutAccount`. */
export function toPayoutAccountAcknowledgement(): Record<string, unknown> {
  return { masked: true, received: true };
}

export function projectStoredAcknowledgementBody(): unknown {
  return { success: true, data: toPayoutAccountAcknowledgement(), meta: {} };
}

/** An allow-list: a column added later does not leave by default. */
export const PAYOUT_ACCOUNT_RECEIPT_KEYS = [
  "id",
  "status",
  "proposedAt",
  "approvedAt",
  "retiredAt"
] as const;

export function toPayoutAccountReceipt(raw: unknown): Record<string, unknown> {
  const receipt: Record<string, unknown> = { masked: true };

  if (typeof raw === "object" && raw !== null) {
    for (const key of PAYOUT_ACCOUNT_RECEIPT_KEYS) {
      if (Object.hasOwn(raw, key)) {
        receipt[key] = (raw as Record<string, unknown>)[key];
      }
    }
  }

  return receipt;
}

export function projectStoredPayoutAccountBody(body: unknown): unknown {
  const data =
    typeof body === "object" && body !== null
      ? (body as { data?: unknown }).data
      : undefined;

  return { success: true, data: toPayoutAccountReceipt(data), meta: {} };
}
