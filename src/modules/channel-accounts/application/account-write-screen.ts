/**
 * What the channel-account DETAIL screen may offer for the two non-OAuth
 * WRITE forms, and the data behind them (Issue #1154, ADR-0148 UP-08):
 * who may operate the account (`assignments.assign`) and the capability
 * evidence form (`capabilities.configure`).
 *
 * Sibling of `account-screen-access.ts`, for the same reason: the decisions are
 * the endpoints' own functions (`loadAuthorizedAccount`, the same guards), so
 * the screen is never more generous than the button's endpoint, and a real
 * database can answer them. The endpoints stay the authority.
 *
 * ## People are shown only to who may assign
 *
 * The assignment list carries display names, so it is loaded ONLY for a caller
 * who holds `assignments.assign` (the permission `PUT access-mode` and
 * `POST assignments` themselves need). A plain reader sees neither the list nor
 * the picker; the API gives them user ids only.
 *
 * ## The picker is the eligibility rule, not a directory
 *
 * The people offered are the SET form of "may be handed work on this account":
 * active persons holding `accounts.read` tenant-wide and, when the account is
 * business-scope confined, covering that scope (the shared
 * `listEligibleStaff` of #1486). It is narrower than the assignment endpoint
 * (which accepts any person of the tenant): an assignee still needs the
 * permission for each action, so offering someone who can read nothing would
 * only invite a useless row. The endpoint re-validates at write time.
 */
import { officeScopeHierarchyPortAdapter } from "../../tenant-admin/application/office-scope-hierarchy-port-adapter";
import { listEligibleStaff } from "../../identity-access/application/eligible-staff-directory";
import {
  fetchAccessMode,
  listAssignments,
  type AccountView,
  type AssignmentView
} from "./account-directory";
import { loadAuthorizedAccount } from "./channel-accounts-route-support";
import type { AccountScreenContext, ScreenCan } from "./account-screen-access";
import {
  CHANNEL_ACCOUNTS_GUARDS,
  type ChannelAccessMode
} from "../domain/channel-accounts-constants";

/** How many assignees and candidates one render loads; the API pages further. */
export const ASSIGNMENT_SCREEN_LIMIT = 100;
export const ELIGIBLE_SCREEN_LIMIT = 50;

/** The permission a person must hold, tenant-wide, to be offered as an assignee. */
export const ASSIGNEE_PICKER_PERMISSION_KEY = "channel_accounts.accounts.read";

export type AssigneeRow = AssignmentView & {
  /** `null` when the person's profile is gone: the row still shows, so it can be removed. */
  displayName: string | null;
};

export type AssignmentPanel = {
  accessMode: ChannelAccessMode;
  assignees: AssigneeRow[];
  moreAssignees: boolean;
  /** People who could be added, excluding those already assigned. */
  candidates: { tenantUserId: string; displayName: string }[];
  moreCandidates: boolean;
};

export type AccountWriteAccess = {
  /** `assignments.assign` and the account is visible to this caller (the route's rule). */
  assignment: AssignmentPanel | null;
  /** `capabilities.configure` and `owner` of THIS account (the route's rule). */
  canConfigureCapabilities: boolean;
};

type WriteGuards = Pick<
  typeof CHANNEL_ACCOUNTS_GUARDS,
  "manageAssignments" | "grantCapability"
>;

async function personNames(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserIds: string[]
): Promise<Map<string, string>> {
  const names = new Map<string, string>();

  if (tenantUserIds.length === 0) return names;

  const rows = (await tx`
    SELECT u.id, p.display_name
    FROM awcms_tenant_users u
    JOIN awcms_identities i ON i.id = u.identity_id AND i.tenant_id = u.tenant_id
    JOIN awcms_profiles p ON p.id = i.profile_id AND p.tenant_id = u.tenant_id
    WHERE u.tenant_id = ${tenantId}
      AND u.id = ANY(${tx.array(tenantUserIds, "uuid")})
      AND p.deleted_at IS NULL
  `) as { id: string; display_name: string }[];

  for (const row of rows) names.set(row.id, row.display_name);

  return names;
}

export async function resolveAccountWriteAccess(
  context: AccountScreenContext,
  account: AccountView,
  can: ScreenCan,
  options: {
    /** The guards the screen asserts (spelled out in the page); a test holds them equal to `CHANNEL_ACCOUNTS_GUARDS`. */
    guards?: WriteGuards;
  } = {}
): Promise<AccountWriteAccess> {
  const G = options.guards ?? CHANNEL_ACCOUNTS_GUARDS;
  const asRequest = (guard: WriteGuards[keyof WriteGuards]) =>
    guard as Parameters<ScreenCan>[0];
  // A revoked account takes no new people and no new evidence.
  const live = account.status !== "revoked";
  let assignment: AssignmentPanel | null = null;
  let canConfigureCapabilities = false;

  // Sequential: `tx` is one connection.
  if (live && (await can(asRequest(G.manageAssignments)))) {
    const loaded = await loadAuthorizedAccount(
      context,
      account.id,
      G.manageAssignments
    );

    if (!("denied" in loaded)) {
      const accessMode = await fetchAccessMode(
        context.tx,
        context.tenantId,
        account.id
      );
      const listed = await listAssignments(
        context.tx,
        context.tenantId,
        account.id,
        { limit: ASSIGNMENT_SCREEN_LIMIT, cursor: null }
      );

      if (accessMode !== null && listed.ok) {
        const eligible = await listEligibleStaff(
          context.tx,
          context.tenantId,
          {
            permissionKey: ASSIGNEE_PICKER_PERMISSION_KEY,
            scope: account.businessScope
          },
          { limit: ELIGIBLE_SCREEN_LIMIT, cursor: null },
          context.now,
          officeScopeHierarchyPortAdapter
        );
        const names = await personNames(
          context.tx,
          context.tenantId,
          listed.items.map((item) => item.tenantUserId)
        );
        const assigned = new Set(listed.items.map((item) => item.tenantUserId));

        assignment = {
          accessMode,
          assignees: listed.items.map((item) => ({
            ...item,
            displayName: names.get(item.tenantUserId) ?? null
          })),
          moreAssignees: listed.nextCursor !== null,
          candidates: eligible.items.filter(
            (person) => !assigned.has(person.tenantUserId)
          ),
          moreCandidates: eligible.nextCursor !== null
        };
      }
    }
  }

  if (live && (await can(asRequest(G.grantCapability)))) {
    canConfigureCapabilities = !(
      "denied" in
      (await loadAuthorizedAccount(
        context,
        account.id,
        G.grantCapability,
        "owner"
      ))
    );
  }

  return { assignment, canConfigureCapabilities };
}
