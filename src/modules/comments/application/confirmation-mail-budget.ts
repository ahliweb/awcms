/**
 * The limits on confirmation mails of reply subscriptions (Issue #2592).
 *
 * Anyone may type any address into the public comment form, so a mail is counted
 * per source, per tenant, per deployment and per mailbox. Every limit fails
 * closed: when the shared counter cannot be consulted, no mail goes out. Without
 * Redis the counters are per instance, like every shared limit here.
 *
 * The source is charged for every attempt. The other three are charged only
 * when a mail is about to be queued, and given back when none is, so that a
 * refused or pointless attempt cannot use up the budget of a mailbox or tenant.
 */
import {
  checkSharedRateLimit,
  rateLimitKeyForIp,
  refundSharedRateLimit,
  type RateLimitConfig
} from "../../../lib/security/rate-limit";

const HOUR_MS = 60 * 60 * 1000;

export const CONFIRMATION_MAIL_LIMITS = {
  source: { maxAttempts: 5, windowMs: HOUR_MS },
  tenant: { maxAttempts: 100, windowMs: HOUR_MS },
  deployment: { maxAttempts: 500, windowMs: HOUR_MS },
  mailbox: { maxAttempts: 3, windowMs: 24 * HOUR_MS }
} satisfies Record<string, RateLimitConfig>;

const PREFIX = "comments:confirm-mail";

export type BudgetDeps = {
  /** The Redis client; `null` counts in process. Default: the configured one. */
  client?: { send(command: string, args: string[]): Promise<unknown> } | null;
  now?: number;
};

async function charge(
  bucket: string,
  config: RateLimitConfig,
  deps: Required<Pick<BudgetDeps, "now">> & BudgetDeps
): Promise<boolean> {
  const result = await checkSharedRateLimit(bucket, config, deps.now, {
    client: deps.client,
    onBackendError: "deny"
  });

  return result.allowed;
}

/** Charges the source of a request that asks for a mail. */
export function spendConfirmationSourceBudget(
  clientIp: string,
  deps: BudgetDeps = {}
): Promise<boolean> {
  return charge(
    `${PREFIX}:source:${rateLimitKeyForIp(clientIp)}`,
    CONFIRMATION_MAIL_LIMITS.source,
    { ...deps, now: deps.now ?? Date.now() }
  );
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
): Promise<(() => Promise<void>) | null> {
  const timed = { ...deps, now: deps.now ?? Date.now() };
  // The mailbox last: it is the smallest budget and belongs to a third party.
  const charges = [
    [`${PREFIX}:tenant:${tenantId}`, CONFIRMATION_MAIL_LIMITS.tenant],
    [`${PREFIX}:deployment`, CONFIRMATION_MAIL_LIMITS.deployment],
    [`${PREFIX}:address:${mailboxKey}`, CONFIRMATION_MAIL_LIMITS.mailbox]
  ] as const;
  const spent: (readonly [string, RateLimitConfig])[] = [];
  const refund = async (): Promise<void> => {
    for (const [bucket, config] of spent.splice(0)) {
      await refundSharedRateLimit(bucket, config, timed.now, {
        client: timed.client
      });
    }
  };

  for (const [bucket, config] of charges) {
    if (!(await charge(bucket, config, timed))) {
      await refund();

      return null;
    }

    spent.push([bucket, config]);
  }

  return refund;
}
