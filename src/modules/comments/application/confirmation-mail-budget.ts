/**
 * The limits on confirmation mails of reply subscriptions (Issue #2592).
 *
 * Anyone may type any address into the public comment form, so a mail is counted
 * per source, per tenant, per deployment and per mailbox. Every limit fails
 * closed: when the shared counter cannot be consulted, no mail goes out. Without
 * Redis the counters are per instance, like every shared limit here.
 *
 * The source is charged for every attempt. The other three are charged only
 * when a mail is about to be queued, and given back when none is or when the
 * transaction rolls back, so that a refused or pointless attempt cannot use up
 * the budget of a mailbox or tenant. A refusal is counted by limit, with no
 * address and no tenant.
 */
import {
  checkSharedRateLimit,
  rateLimitKeyForIp,
  refundSharedRateLimit,
  type RateLimitConfig
} from "../../../lib/security/rate-limit";
import { recordCounter } from "../../../lib/observability/metrics-port";

const HOUR_MS = 60 * 60 * 1000;

export const CONFIRMATION_MAIL_LIMITS = {
  source: { maxAttempts: 5, windowMs: HOUR_MS },
  tenant: { maxAttempts: 100, windowMs: HOUR_MS },
  deployment: { maxAttempts: 500, windowMs: HOUR_MS },
  mailbox: { maxAttempts: 3, windowMs: 24 * HOUR_MS }
} satisfies Record<string, RateLimitConfig>;

const PREFIX = "comments:confirm-mail";

type Limit = keyof typeof CONFIRMATION_MAIL_LIMITS;

/** Gives the charges of one mail back; a second call does nothing. */
export type Refund = () => Promise<void>;

export type BudgetDeps = {
  /** The Redis client; `null` counts in process. Default: the configured one. */
  client?: { send(command: string, args: string[]): Promise<unknown> } | null;
  now?: number;
};

async function charge(
  limit: Limit,
  bucket: string,
  deps: Required<Pick<BudgetDeps, "now">> & BudgetDeps
): Promise<boolean> {
  const result = await checkSharedRateLimit(
    bucket,
    CONFIRMATION_MAIL_LIMITS[limit],
    deps.now,
    { client: deps.client, onBackendError: "deny" }
  );

  if (!result.allowed) {
    recordCounter("comments_confirmation_mail_refusals_total", {
      limit,
      cause: result.unavailable ? "unavailable" : "exhausted"
    });
  }

  return result.allowed;
}

/** Charges the source of a request that asks for a mail. */
export function spendConfirmationSourceBudget(
  clientIp: string,
  deps: BudgetDeps = {}
): Promise<boolean> {
  return charge("source", `${PREFIX}:source:${rateLimitKeyForIp(clientIp)}`, {
    ...deps,
    now: deps.now ?? Date.now()
  });
}

/**
 * Charges tenant, deployment and mailbox for one mail. `null`: a limit refused,
 * nothing stays charged and no mail may go out. Otherwise the function returned
 * gives the three charges back; call it when no mail was queued after all.
 *
 * `mailboxKey` holds no address (see `confirmationRateLimitKey`).
 */
export async function spendConfirmationMailBudget(
  tenantId: string,
  mailboxKey: string,
  deps: BudgetDeps = {}
): Promise<Refund | null> {
  const timed = { ...deps, now: deps.now ?? Date.now() };
  // The mailbox last: it is the smallest budget and belongs to a third party.
  const charges = [
    ["tenant", `${PREFIX}:tenant:${tenantId}`],
    ["deployment", `${PREFIX}:deployment`],
    ["mailbox", `${PREFIX}:address:${mailboxKey}`]
  ] as const;
  const spent: (readonly [Limit, string])[] = [];
  // The window is part of the key: a refund uses the instant of the charge.
  const chargedAt = timed.now;
  const REFUND_DEPS = { client: timed.client };
  const refund = async (): Promise<void> => {
    for (const [limit, bucket] of spent.splice(0)) {
      await refundSharedRateLimit(
        bucket,
        CONFIRMATION_MAIL_LIMITS[limit],
        chargedAt,
        REFUND_DEPS
      );
    }
  };

  for (const [limit, bucket] of charges) {
    if (!(await charge(limit, bucket, timed))) {
      await refund();

      return null;
    }

    spent.push([limit, bucket]);
  }

  return refund;
}

/**
 * Runs a transaction that may keep mail charges, and gives them back when it
 * throws: it was rolled back, so no mail was queued.
 */
export async function refundOnRollback<T>(
  transaction: (keep: (refund: Refund) => void) => Promise<T>
): Promise<T> {
  const kept: Refund[] = [];

  try {
    return await transaction((refund) => kept.push(refund));
  } catch (error) {
    for (const refund of kept) await refund();

    throw error;
  }
}
