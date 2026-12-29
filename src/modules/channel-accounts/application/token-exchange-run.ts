/**
 * One tenant's pass of the token-exchange job (`social-publishing:token-exchange`,
 * ADR-0174 slice S2, Issue #1473). Provider-neutral: the provider I/O is a
 * {@link ChannelTokenExchanger} the job composes from the connector
 * (`social_publishing/infrastructure`, owner decision Q8 (a)); the state
 * machine is `connection-directory.ts`, called with this job's own
 * transaction, so the grants of `awcms_social_token` (sql/479, sql/482)
 * decide which statements are possible. Nothing here writes a connection or
 * a secret by hand.
 *
 * A pass, in order, each step in its own short tenant transaction:
 *
 *   1. fail the hand-offs a crashed run claimed and never finished (their
 *      code is gone, so they can never be exchanged);
 *   2. up to `maxExchangesPerTenant` times: claim the oldest hand-off (code and
 *      verifier decrypted, then deleted, in the claim transaction), exchange
 *      it with NO transaction open (ADR-0148 I10), then finalise: derive one
 *      connection per Page and close the hand-off, activate a single grant,
 *      or fail it. A failed or unknown exchange is never retried: the code
 *      may be burned, so the person authorises again;
 *   3. the 24-hour unclaimed-Page sweep (S1 audit M3), bounded;
 *   4. the tokens of conversation grants that ended are erased (ADR-0205),
 *      bounded.
 *
 * One connection's error never stops the next, and the caller isolates one
 * tenant's error from the others (audit lesson 7). Every outcome is audited
 * with closed values only.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import {
  SUBJECT_DERIVATION_PROVIDERS,
  auditedExchangeFailureCode,
  type ChannelTokenExchanger,
  type TokenExchangeResult
} from "../domain/channel-token-exchange";
import { holdsUnrequestedAuthority } from "../domain/connection-purpose";
import {
  activateConnectionGrant,
  claimNextHandoff,
  deriveConnectionsFromGrant,
  eraseEndedConversationGrants,
  failConnectionGrant,
  failOrphanedClaims,
  recordExchangeOutcome,
  sweepUnclaimedConnections,
  type ClaimedHandoff
} from "./connection-directory";
import type { SecretStorePort } from "./secret-store";
import { recordTokenExchangeOutcome } from "./token-metrics";

export const DEFAULT_MAX_EXCHANGES_PER_TENANT = 10;
export const DEFAULT_UNCLAIMED_SWEEP_LIMIT = 50;
const ENDED_GRANT_ERASE_LIMIT = 50;

export type TokenExchangeRunOptions = {
  store: SecretStorePort;
  /** The connectors switched on for this run; an empty list claims nothing. */
  exchangers: readonly ChannelTokenExchanger[];
  /** This deployment's OAuth callback; `null` claims nothing (the exchange must name the same URI). */
  redirectUri: string | null;
  correlationId: string;
  maxExchangesPerTenant?: number;
  unclaimedSweepLimit?: number;
  /** Tests only: the clock of the exchange (`issued_at`). */
  now?: () => Date;
};

export type TenantExchangeResult = {
  orphansFailed: number;
  claimed: number;
  derivedConnections: number;
  activated: number;
  failed: number;
  connectionsRevoked: number;
  /** Conversation grants that ended and whose tokens were erased. */
  endedGrantsErased: number;
  /** Unexpected errors (not provider refusals): the job exits non-zero when any occurred. */
  errors: number;
};

function inTenantWork<T>(
  sql: Bun.SQL,
  tenantId: string,
  fn: (tx: Bun.TransactionSQL) => Promise<T>
): Promise<T> {
  return withTenantOrThrow(sql, tenantId, fn, {
    workClass: "background_sync"
  });
}

/**
 * The exchange, with NO transaction open. Issue #1825 (audit L-d of PR #1824):
 * a failure code the CONNECTOR returned is audited only when it declared it
 * (`failureCodes`); any other becomes `EXCHANGE_CODE_UNDECLARED`, the same rule
 * as the refresh job (issue #1778, L3). The old shape check let anything of the
 * form `[A-Z][A-Z0-9_]{1,63}` through, and a token fragment has that form. The
 * codes the JOB writes itself (below, and in `finalise`) are fixed literals the
 * connector may not declare (`RESERVED_EXCHANGE_FAILURE_CODES`).
 */
async function exchangeOutsideTransaction(
  exchanger: ChannelTokenExchanger,
  tenantId: string,
  handoff: ClaimedHandoff,
  redirectUri: string
): Promise<TokenExchangeResult> {
  try {
    const answered = await exchanger.exchange({
      tenantId,
      connectionId: handoff.connectionId,
      provider: handoff.provider,
      code: handoff.code,
      codeVerifier: handoff.codeVerifier,
      redirectUri,
      requestedScopes: handoff.requestedScopes
    });

    return answered.outcome === "failed"
      ? {
          ...answered,
          code: auditedExchangeFailureCode(
            exchanger.failureCodes,
            answered.code
          )
        }
      : answered;
  } catch {
    // The error is not logged: an exchanger's error may quote what it sent.
    return { outcome: "failed", code: "EXCHANGE_ERROR", unknown: true };
  }
}

/** Finalises one exchanged hand-off in ONE short transaction. */
async function finalise(
  sql: Bun.SQL,
  tenantId: string,
  handoff: ClaimedHandoff,
  result: TokenExchangeResult,
  options: TokenExchangeRunOptions,
  now: Date
): Promise<{ derived: number; activated: boolean; failed: boolean }> {
  return inTenantWork(sql, tenantId, async (tx) => {
    const audit = {
      tenantId,
      connectionId: handoff.connectionId,
      provider: handoff.provider,
      correlationId: options.correlationId
    };
    const fail = async (code: string) => {
      if (
        await failConnectionGrant(
          tx,
          options.store,
          tenantId,
          handoff.connectionId
        )
      ) {
        await recordExchangeOutcome(tx, {
          ...audit,
          completed: false,
          code
        });
      }

      return { derived: 0, activated: false, failed: true };
    };

    if (result.outcome === "failed") return fail(result.code);

    // Security audit L1 of PR #1638: the shape of the result must match the
    // provider. A derivation provider's own grant token is the user token, so
    // a `grant` for it is refused, and so are `subjects` for any other.
    const derives = SUBJECT_DERIVATION_PROVIDERS.includes(handoff.provider);

    if ((result.outcome === "grant") === derives) {
      return fail("EXCHANGE_SHAPE_REFUSED");
    }

    // ADR-0205: the token carries every scope the provider reports, whatever is
    // recorded here. One nobody asked for that reaches people's messages or
    // comments (or any at all on a conversation grant) ends the grant.
    if (
      holdsUnrequestedAuthority(
        handoff.provider,
        handoff.purpose,
        handoff.requestedScopes,
        result.grantedScopes
      )
    ) {
      return fail("EXCHANGE_SCOPE_WIDER");
    }

    if (result.outcome === "subjects") {
      const derived = await deriveConnectionsFromGrant(
        tx,
        options.store,
        tenantId,
        handoff.connectionId,
        result.subjects,
        result.grantedScopes,
        now
      );

      if (derived.outcome === "derived") {
        await recordExchangeOutcome(tx, {
          ...audit,
          completed: true,
          derivedConnections: derived.connectionIds.length
        });

        return {
          derived: derived.connectionIds.length,
          activated: false,
          failed: false
        };
      }

      if (derived.outcome === "refused" && derived.code === "NO_SUBJECTS") {
        return fail("NO_SUBJECTS");
      }

      // Not pending any more (an operator revoked it meanwhile): nothing to do.
      return { derived: 0, activated: false, failed: false };
    }

    const requested = new Set(handoff.requestedScopes);
    const activated = await activateConnectionGrant(
      tx,
      options.store,
      tenantId,
      handoff.connectionId,
      {
        accessToken: result.accessToken,
        refreshToken: result.refreshToken,
        expiresAt: result.expiresAt,
        refreshExpiresAt: result.refreshExpiresAt,
        grantedScopes: result.grantedScopes.filter((scope) =>
          requested.has(scope)
        ),
        // Issue #2010: carried through, not dropped; `activateConnectionGrant`
        // binds the connection to it.
        externalSubjectId: result.externalSubjectId
      },
      now
    );

    if (activated.outcome !== "activated") {
      return { derived: 0, activated: false, failed: false };
    }

    await recordExchangeOutcome(tx, {
      ...audit,
      completed: true,
      derivedConnections: 1
    });

    return { derived: 0, activated: true, failed: false };
  });
}

export async function runTokenExchangeForTenant(
  sql: Bun.SQL,
  tenantId: string,
  options: TokenExchangeRunOptions
): Promise<TenantExchangeResult> {
  const result: TenantExchangeResult = {
    orphansFailed: 0,
    claimed: 0,
    derivedConnections: 0,
    activated: 0,
    failed: 0,
    connectionsRevoked: 0,
    endedGrantsErased: 0,
    errors: 0
  };
  const clock = options.now ?? (() => new Date());
  const targets =
    options.redirectUri === null
      ? []
      : options.exchangers.map((exchanger) => ({
          provider: exchanger.provider,
          purpose: exchanger.purpose ?? "publishing"
        }));
  const exchangerOf = (handoff: ClaimedHandoff) =>
    options.exchangers.find(
      (exchanger) =>
        exchanger.provider === handoff.provider &&
        (exchanger.purpose ?? "publishing") === handoff.purpose
    )!;

  // 1. Orphans of a crashed run.
  const orphaned = await inTenantWork(sql, tenantId, async (tx) => {
    const orphans = await failOrphanedClaims(tx, options.store, tenantId);

    for (const orphan of orphans) {
      await recordExchangeOutcome(tx, {
        tenantId,
        connectionId: orphan.connectionId,
        provider: orphan.provider,
        correlationId: options.correlationId,
        completed: false,
        code: "CLAIM_ABANDONED"
      });
    }

    return orphans.map((orphan) => orphan.provider);
  });

  result.orphansFailed = orphaned.length;

  // Metrics are recorded AFTER the transaction committed: a rolled-back pass
  // must not leave a count behind.
  for (const provider of orphaned) {
    recordTokenExchangeOutcome(provider, "orphan_failed");
  }

  // 2. Claim, exchange outside any transaction, finalise.
  const max = options.maxExchangesPerTenant ?? DEFAULT_MAX_EXCHANGES_PER_TENANT;

  for (let i = 0; i < max && targets.length > 0; i += 1) {
    const claim = await inTenantWork(sql, tenantId, async (tx) => {
      const outcome = await claimNextHandoff(
        tx,
        options.store,
        tenantId,
        targets
      );

      if (outcome.outcome === "unreadable") {
        await recordExchangeOutcome(tx, {
          tenantId,
          connectionId: outcome.connectionId,
          provider: outcome.provider,
          correlationId: options.correlationId,
          completed: false,
          code: "HANDOFF_UNREADABLE"
        });
      }

      return outcome;
    });

    if (claim.outcome === "none") break;
    if (claim.outcome === "unreadable") {
      result.failed += 1;
      recordTokenExchangeOutcome(claim.provider, "failed");
      continue;
    }

    result.claimed += 1;

    const handoff = claim.handoff;

    try {
      const exchanger = exchangerOf(handoff);
      const exchanged = await exchangeOutsideTransaction(
        exchanger,
        tenantId,
        handoff,
        options.redirectUri!
      );
      const done = await finalise(
        sql,
        tenantId,
        handoff,
        exchanged,
        options,
        clock()
      );

      result.derivedConnections += done.derived;
      result.activated += done.activated ? 1 : 0;
      result.failed += done.failed ? 1 : 0;

      if (done.activated)
        recordTokenExchangeOutcome(handoff.provider, "activated");
      if (done.derived > 0) {
        recordTokenExchangeOutcome(handoff.provider, "derived", done.derived);
      }
      if (done.failed) recordTokenExchangeOutcome(handoff.provider, "failed");
    } catch {
      // tx-swallow-ok: no transaction is open here (pooled `sql`); the
      // finalising transaction already rolled back as a whole.
      // The finalising transaction failed (the database refused a write):
      // the tokens are discarded with this frame, and the hand-off is failed
      // in a fresh transaction so the person is told to authorise again.
      result.errors += 1;
      recordTokenExchangeOutcome(handoff.provider, "error");

      try {
        await finalise(
          sql,
          tenantId,
          handoff,
          { outcome: "failed", code: "FINALISE_REFUSED", unknown: false },
          options,
          clock()
        );
        result.failed += 1;
        recordTokenExchangeOutcome(handoff.provider, "failed");
      } catch {
        // tx-swallow-ok: no transaction is open here (pooled `sql`); that
        // transaction rolled back as a whole.
        // Left pending without a code: the next run fails it as an orphan.
      }
    }
  }

  // 3. The scheduled unclaimed-Page sweep, against the database clock (the
  // transition guard of sql/482 measures the 24 hours with it).
  const swept = await inTenantWork(sql, tenantId, async (tx) => {
    const clockRows = (await tx`SELECT now() AS now`) as { now: Date }[];
    return sweepUnclaimedConnections(
      tx,
      options.store,
      tenantId,
      clockRows[0]!.now,
      options.unclaimedSweepLimit ?? DEFAULT_UNCLAIMED_SWEEP_LIMIT,
      { includeFailed: false, correlationId: options.correlationId }
    );
  });

  result.connectionsRevoked = swept.connectionsRevoked;
  result.errors += swept.errors;
  result.endedGrantsErased = await inTenantWork(sql, tenantId, (tx) =>
    eraseEndedConversationGrants(tx, tenantId, ENDED_GRANT_ERASE_LIMIT)
  );

  return result;
}
