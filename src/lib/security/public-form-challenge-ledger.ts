/**
 * The shared, database-backed single-use burn ledger of the public-form
 * challenge seam (Issue #1524, follow-up of #1353; table: `sql/470`).
 *
 * The seam burns a presented token per PROCESS before its verifier is asked; a
 * provider that declares `sharedBurnLedger: true` (one whose own `verify` does
 * NOT refuse a second use) also has the token claimed HERE, so a token burned on
 * one replica is refused on another without reaching the verifier.
 *
 * ## The claim
 *
 * One statement, `INSERT ... ON CONFLICT (burn_hash) DO NOTHING RETURNING`:
 * a returned row means this caller burned the token; none means it was already
 * burned (a replay). It is atomic across processes by the primary key, so two
 * replicas racing on one token cannot both win, and it needs `SELECT` on the
 * table as well as `INSERT` (an `ON CONFLICT` reads the conflicting row).
 * Only the SHA-256 hex the seam computed is stored: neither the token, the
 * challenge id nor the answer reaches the database.
 *
 * The result is two-valued on purpose. There is no "expired, so you may use it
 * again": an old row that has not been swept yet still refuses, which is the
 * safe direction (a token the provider would have expired anyway).
 *
 * ## Fail-closed
 *
 * A database error, or no answer within the deadline, is NOT "not burned": the
 * seam refuses the request exactly as it does for a verifier that throws. This
 * is a new availability dependency, and only for a provider that opts in.
 *
 * ## The bounded sweep
 *
 * After a successful claim, a sweep is STARTED (not awaited: the request does
 * not pay for it) that deletes rows past their expiry, oldest first, in
 * a batch larger than the single row a claim adds. (No `FOR UPDATE SKIP LOCKED`:
 * locking clauses need `UPDATE` privilege, which the writing role deliberately
 * lacks; two replicas sweeping at once at worst wait on each other's row locks,
 * and a rare deadlock is a logged, ignored sweep failure.) A claim therefore
 * leaves the table no bigger than its live window plus one batch, with no cron
 * job to schedule or forget. A sweep failure never refuses the request (the burn already
 * happened) but is logged at `warning`: a sweep that silently stopped is how
 * this table would grow, so it must not be quiet.
 *
 * The role that writes burns cannot un-burn a live one: a database trigger
 * refuses to delete a row that has not expired, and `burned_at`/`expires_at`
 * come from the database clock (`sql/470`).
 */
import { getDatabaseClient } from "../database/client";
import { log } from "../logging/logger";

/**
 * How long a burn lives, in minutes. THE SAME NUMBER as the `interval` in
 * `sql/470` (its trigger sets `expires_at`); a contract test holds the two
 * equal. A provider that opts in must refuse a token older than this (see
 * `ModulePublicFormChallengeProvider.sharedBurnLedger`), because a swept burn
 * no longer protects anything.
 */
export const PUBLIC_FORM_CHALLENGE_BURN_WINDOW_MINUTES = 15;

/** Rows removed by one sweep. More than the one row a claim inserts, so a backlog drains. */
export const PUBLIC_FORM_CHALLENGE_SWEEP_BATCH = 50;

/** The database round trip may not hold a pre-session request longer than this; past it the seam refuses. */
export const PUBLIC_FORM_CHALLENGE_LEDGER_TIMEOUT_MS = 3_000;

export type PublicFormChallengeBurnLedger = {
  /** `true` when this call burned the token, `false` when it was already burned. THROWS when the answer is unknown (the seam refuses). */
  claim(burnHash: string): Promise<boolean>;
};

const BURN_HASH_PATTERN = /^[0-9a-f]{64}$/;

/** Deletes up to `limit` burns past their expiry; returns how many. Exported so a test (and the lifecycle descriptor) names the one sweep. */
export async function sweepExpiredPublicFormChallengeBurns(
  sql: Bun.SQL,
  limit: number = PUBLIC_FORM_CHALLENGE_SWEEP_BATCH
): Promise<number> {
  const rows = (await sql`
    DELETE FROM awcms_public_form_challenge_burns
    WHERE burn_hash IN (
      SELECT burn_hash FROM awcms_public_form_challenge_burns
      WHERE expires_at <= now()
      ORDER BY expires_at
      LIMIT ${limit}
    )
    RETURNING burn_hash
  `) as unknown[];

  return rows.length;
}

async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("deadline")), ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs `work` in a short transaction whose `statement_timeout` is the ledger
 * deadline (`SET LOCAL` semantics via `set_config(..., true)`), so a statement
 * that outlives the JS deadline is cancelled by the database instead of holding
 * its pooled connection after the request has already been refused.
 */
function runBounded<T>(
  sql: Bun.SQL,
  work: (tx: Bun.TransactionSQL) => Promise<T>
): Promise<T> {
  return sql.begin(async (tx) => {
    await tx`SELECT set_config('statement_timeout', ${String(PUBLIC_FORM_CHALLENGE_LEDGER_TIMEOUT_MS)}, true)`;

    return work(tx);
  }) as Promise<T>;
}

const pendingSweeps = new Set<Promise<void>>();

/** Test seam only: resolves when every fire-and-forget sweep has settled. */
export async function awaitPublicFormChallengeSweepsForTests(): Promise<void> {
  await Promise.all([...pendingSweeps]);
}

/**
 * Starts the sweep and does NOT wait for it: the request path is a pre-session
 * form, and the burn is already recorded, so it must not pay for housekeeping.
 * The returned promise never rejects (the failure is logged at `warning`, its
 * text never), so there is no unhandled rejection. Autocommit/short
 * transactions on the pool, NOT an open transaction of the caller, so there is
 * no aborted transaction to swallow (`db:transaction-swallow:check`).
 */
function startSweep(sweep: () => Promise<number>): void {
  const task = (async () => {
    try {
      await withDeadline(sweep(), PUBLIC_FORM_CHALLENGE_LEDGER_TIMEOUT_MS);
    } catch {
      log("warning", "public_form_challenge.ledger_sweep_failed", {});
    }
  })().finally(() => {
    pendingSweeps.delete(task);
  });

  pendingSweeps.add(task);
}

/** The production ledger: the app database client, short bounded statements. */
export function createDatabasePublicFormChallengeBurnLedger(
  getSql: () => Bun.SQL = getDatabaseClient
): PublicFormChallengeBurnLedger {
  return {
    async claim(burnHash) {
      if (!BURN_HASH_PATTERN.test(burnHash)) {
        // The seam computes this; anything else is a programming error, and
        // "claimed" would be fail-open, so it throws and the seam refuses.
        throw new Error("A burn hash must be a SHA-256 hex digest.");
      }

      const sql = getSql();
      const inserted = (await withDeadline(
        runBounded(
          sql,
          (tx) => tx`
            INSERT INTO awcms_public_form_challenge_burns (burn_hash)
            VALUES (${burnHash})
            ON CONFLICT (burn_hash) DO NOTHING
            RETURNING burn_hash
          `
        ),
        PUBLIC_FORM_CHALLENGE_LEDGER_TIMEOUT_MS
      )) as unknown[];

      if (inserted.length === 0) {
        return false;
      }

      startSweep(() =>
        runBounded(sql, (tx) => sweepExpiredPublicFormChallengeBurns(tx))
      );

      return true;
    }
  };
}

let defaultLedger: PublicFormChallengeBurnLedger | undefined;

/** The ledger a provider's `sharedBurnLedger` uses unless a test injects one. */
export function resolveDefaultPublicFormChallengeBurnLedger(): PublicFormChallengeBurnLedger {
  defaultLedger ??= createDatabasePublicFormChallengeBurnLedger();

  return defaultLedger;
}
