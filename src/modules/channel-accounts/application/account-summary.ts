/**
 * The per-account read model behind the list screen (Issue #1154, ADR-0148
 * UP-08): the latest reported health and a count of the capabilities an account
 * may use RIGHT NOW, for a whole page of accounts in a fixed number of
 * statements.
 *
 * ## Why this exists, and what it must not become
 *
 * The detail screen reads one account's health and nine capability rows with
 * three statements. Doing the same per row of a 200-account list is an N+1 (600
 * statements on one transaction connection). This module reads the same three
 * things for ALL the listed accounts at once, so the number of statements does
 * not depend on how many accounts there are:
 *
 * 1. `awcms_channel_account_health` for the accounts (one row each at most);
 * 2. `awcms_channel_account_capabilities` for the accounts (nine at most each);
 * 3. `awcms_channel_provider_connections`, only for the distinct connections
 *    the accounts name.
 *
 * It decides nothing itself. The count is the number of capabilities whose
 * verdict is `allowed` according to `buildCapabilityViews`, the SAME function
 * `listAccountCapabilities` (the detail screen and `GET .../capabilities`) uses,
 * so the list can never say "usable" where the detail says "denied". A health
 * row absent is "not reported", never "healthy": health is reported by a
 * connector and never asserted by a person.
 *
 * ## It is a read of what the caller already sees
 *
 * The accounts passed in are the ones `listAccounts` returned to this caller
 * (assignment gate and business scope already applied). This function adds
 * columns to rows the caller may see; it never widens the set, and it returns
 * nothing about an account that was not passed in. No credential, secret
 * reference, evidence reference or provider text is selected: the evidence
 * columns are read only because the verdict needs to know whether they exist,
 * and the summary exposes counts.
 */
import {
  CHANNEL_CAPABILITIES,
  cellGrantability
} from "../domain/provider-matrix";
import type { ChannelHealthState } from "../domain/channel-accounts-constants";
import {
  buildCapabilityViews,
  type CapabilityRowRecord
} from "./capability-directory";

/** One page of the list screen is at most two keyset pages of 100; refuse more rather than build an unbounded `ANY(...)`. */
export const ACCOUNT_SUMMARY_MAX_ACCOUNTS = 500;

export type AccountHealthSummary = {
  state: ChannelHealthState;
  checkedAt: string;
  tokenExpiresAt: string | null;
};

export type AccountSummary = {
  /** `null` when no connector has reported: the screen says "not reported", never "healthy". */
  health: AccountHealthSummary | null;
  capabilities: {
    /** Capabilities whose verdict is `allowed` now. */
    usable: number;
    /** Capabilities this provider and kind can ever offer (matrix grantable); the denominator, so "3 of 9" is never shown for a provider that offers 2. */
    offered: number;
  };
};

type SummaryAccount = {
  id: string;
  provider: string;
  accountKind: string;
  status: string;
  connectionId: string | null;
};

export async function listAccountSummaries(
  tx: Bun.SQL,
  tenantId: string,
  accounts: readonly SummaryAccount[]
): Promise<Map<string, AccountSummary>> {
  const summaries = new Map<string, AccountSummary>();

  if (accounts.length === 0) return summaries;

  if (accounts.length > ACCOUNT_SUMMARY_MAX_ACCOUNTS) {
    throw new RangeError(
      `listAccountSummaries takes at most ${ACCOUNT_SUMMARY_MAX_ACCOUNTS} accounts, got ${accounts.length}.`
    );
  }

  const accountIds = accounts.map((account) => account.id);
  const connectionIds = [
    ...new Set(
      accounts
        .map((account) => account.connectionId)
        .filter((id): id is string => id !== null)
    )
  ];

  // One awaited statement at a time: `tx` is one connection.
  const healthRows = (await tx`
    SELECT account_id, state, checked_at, token_expires_at
    FROM awcms_channel_account_health
    WHERE tenant_id = ${tenantId}
      AND account_id = ANY(${tx.array(accountIds, "uuid")})
  `) as {
    account_id: string;
    state: ChannelHealthState;
    checked_at: Date;
    token_expires_at: Date | null;
  }[];

  const capabilityRows = (await tx`
    SELECT account_id, capability, state, evidence_kind, evidence_ref,
           matrix_version, verified_at, updated_at
    FROM awcms_channel_account_capabilities
    WHERE tenant_id = ${tenantId}
      AND account_id = ANY(${tx.array(accountIds, "uuid")})
  `) as (CapabilityRowRecord & { account_id: string })[];

  const grantStates = new Map<string, string>();

  if (connectionIds.length > 0) {
    const connectionRows = (await tx`
      SELECT id, grant_state
      FROM awcms_channel_provider_connections
      WHERE tenant_id = ${tenantId}
        AND id = ANY(${tx.array(connectionIds, "uuid")})
    `) as { id: string; grant_state: string }[];

    for (const row of connectionRows) grantStates.set(row.id, row.grant_state);
  }

  const healthByAccount = new Map(
    healthRows.map((row) => [row.account_id, row])
  );
  const capabilitiesByAccount = new Map<string, CapabilityRowRecord[]>();

  for (const row of capabilityRows) {
    const list = capabilitiesByAccount.get(row.account_id) ?? [];

    list.push(row);
    capabilitiesByAccount.set(row.account_id, list);
  }

  for (const account of accounts) {
    const views = buildCapabilityViews(
      {
        provider: account.provider,
        accountKind: account.accountKind,
        status: account.status,
        // A connection that cannot be read is NOT an active one (the same rule
        // as `listAccountCapabilities`).
        connectionGrantState:
          account.connectionId === null
            ? null
            : (grantStates.get(account.connectionId) ?? "missing")
      },
      capabilitiesByAccount.get(account.id) ?? []
    );
    const health = healthByAccount.get(account.id);

    summaries.set(account.id, {
      health: health
        ? {
            state: health.state,
            checkedAt: health.checked_at.toISOString(),
            tokenExpiresAt: health.token_expires_at?.toISOString() ?? null
          }
        : null,
      capabilities: {
        usable: views.filter((view) => view.effective.allowed).length,
        offered: CHANNEL_CAPABILITIES.filter(
          (capability) =>
            cellGrantability(account.provider, account.accountKind, capability)
              .grantable
        ).length
      }
    });
  }

  return summaries;
}
