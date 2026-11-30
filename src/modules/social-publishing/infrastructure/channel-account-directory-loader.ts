/**
 * The accounts a viewer may SEE, for the operator screens (Issue #1634). The
 * routes name an account only by id; a person choosing where to publish, or
 * reading which account a job belongs to, needs its name.
 *
 * The visibility rule is `channel_accounts`' own (`listAccounts` with the
 * assignment rule, the `assignments.assign` bypass and the per-row business
 * scope check), never re-implemented here, and the import is lazy for the same
 * reason `channel-account-access-loader.ts` is: a failed import is a DENIAL (an
 * empty list), never a widening. What leaves this file is the minimum a label
 * needs: id, provider, account kind, status and display name. Never a secret
 * reference, a credential flag or an external id.
 */
import type {
  AccountAccessContext,
  AccountAccessGuard
} from "./channel-account-access-loader";

/** The bound of what a screen loads: two keyset pages of the API's own query. */
const PAGE_SIZE = 100;
const PAGE_LIMIT = 2;

export type VisibleAccount = {
  id: string;
  provider: string;
  accountKind: string;
  status: string;
  displayName: string;
};

export type VisibleAccounts = { items: VisibleAccount[]; more: boolean };

const NONE: VisibleAccounts = { items: [], more: false };

export async function loadVisibleAccounts(
  context: AccountAccessContext,
  guard: AccountAccessGuard
): Promise<VisibleAccounts> {
  let support: typeof import("../../channel-accounts/application/channel-accounts-route-support");
  let directory: typeof import("../../channel-accounts/application/account-directory");

  try {
    [support, directory] = await Promise.all([
      import("../../channel-accounts/application/channel-accounts-route-support"),
      import("../../channel-accounts/application/account-directory")
    ]);
  } catch {
    // A module import, not a query: default-deny, an empty list. A query
    // failure below is NOT caught (it would leave the transaction aborted).
    return NONE;
  }

  const viewer = {
    tenantUserId: context.auth.context.tenantUserId,
    bypass: await support.canSeeAllAccounts(context),
    scopeAllowed: (scope: { type: string; id: string }) =>
      support.scopeCoveredFor(context, guard, scope)
  };
  const items: VisibleAccount[] = [];
  let cursor: string | null = null;
  let more = false;

  // One awaited query at a time: `tx` is one connection.
  for (let page = 0; page < PAGE_LIMIT; page += 1) {
    const result = await directory.listAccounts(
      context.tx,
      context.tenantId,
      viewer,
      { provider: null, status: null, limit: PAGE_SIZE, cursor }
    );

    if (!result.ok) break;

    for (const account of result.items) {
      items.push({
        id: account.id,
        provider: account.provider,
        accountKind: account.accountKind,
        status: account.status,
        displayName: account.displayName
      });
    }

    if (result.nextCursor === null) break;

    cursor = result.nextCursor;
    more = page === PAGE_LIMIT - 1;
  }

  return { items, more };
}
