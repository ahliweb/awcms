/**
 * What the registration form on `/admin/channel-accounts` may OFFER for the
 * three things a bare registration cannot name: the PARENT account a child kind
 * hangs under (a WABA phone number under its WABA, a Telegram channel under its
 * bot, a mail sender under its provider login), the BUSINESS SCOPE the account
 * is bound to, and (for the OAuth methods) the active provider CONNECTION that
 * lends it its token (Issue #1154, ADR-0148 UP-08).
 *
 * ## It offers; the endpoint decides
 *
 * Every list here is a HINT that keeps the form from offering what the endpoint
 * would refuse. `POST /accounts` re-authorises each choice at write time
 * (`authorizeRequestedScope`, `authorizeConnectionBinding`,
 * `authorizeParentBinding`) and answers one neutral refusal, so nothing here
 * is a gate and a stale or hostile list can only make a request fail.
 *
 * ## Parents are not the filtered list
 *
 * The list screen narrows its accounts by the provider and status the operator
 * filtered on. A parent picker built from those rows would lose every WABA the
 * moment someone filtered to Telegram, so parents are read here with their own
 * bounded statement: the live accounts of a PARENT kind that the caller may
 * operate (the same assignment rule the endpoint applies, in SQL), narrowed by
 * the business-scope decision per row the caller's list already uses. A Telegram
 * bot is offered only when a person authorised it to lend its token (ADR-0180),
 * the one extra condition `createAccount` puts on a parent.
 *
 * ## Scopes are the offices the endpoint would accept
 *
 * The only scope type this base resolves is `office` (ADR-0060). An office is
 * offered only when the chokepoint says the caller covers it for the route's
 * guard (the question `authorizeRequestedScope` asks), without a decision-log
 * row per candidate; "Whole tenant" is offered to a caller who is not confined,
 * which the endpoint refuses a confined one. At most one page of offices is
 * examined; a tenant with more names one through the API.
 */
import { keysetCursorCreatedAtSql } from "../../_shared/keyset-pagination";
import { listOffices } from "../../tenant-admin/application/office-directory";
import { OFFICE_SCOPE_TYPE } from "../../tenant-admin/application/office-scope-hierarchy-port-adapter";
import { CHANNEL_ACCOUNTS_GUARDS } from "../domain/channel-accounts-constants";
import { PROVIDER_MATRIX } from "../domain/provider-matrix";
import {
  listConnectionAccountBindings,
  type AccountView
} from "./account-directory";
import {
  accountScopeWithinConnection,
  authorizeConnectionBinding,
  callerIsScopeConfined,
  canSeeAllAccounts,
  coveredScopesFor,
  scopeCoveredFor
} from "./channel-accounts-route-support";
import {
  fetchConnectionsByIds,
  type ConnectionView
} from "./connection-directory";

type RouteContext = Parameters<typeof coveredScopesFor>[0];

/** Parents offered in one render; a tenant with more names one through the API. */
export const PARENT_CANDIDATE_LIMIT = 100;

export type ParentCandidate = Pick<
  AccountView,
  | "id"
  | "provider"
  | "accountKind"
  | "displayName"
  | "externalId"
  | "businessScope"
  | "status"
>;

/** `(provider, kind)` pairs that are the PARENT of some registrable kind, from the matrix, never a second list. */
export function parentKindPairs(): { provider: string; accountKind: string }[] {
  const pairs = new Map<string, { provider: string; accountKind: string }>();

  for (const [provider, row] of Object.entries(PROVIDER_MATRIX)) {
    if (!row.registrable || row.phase !== undefined) continue;

    for (const rule of Object.values(row.kinds)) {
      if (rule.parentKind === undefined) continue;

      pairs.set(`${provider}:${rule.parentKind}`, {
        provider,
        accountKind: rule.parentKind
      });
    }
  }

  return [...pairs.values()];
}

type ParentRow = {
  id: string;
  provider: string;
  account_kind: string;
  display_name: string;
  external_id: string;
  business_scope_type: string | null;
  business_scope_id: string | null;
  status: string;
  publish_authorized: boolean;
  created_at_cursor: string;
};

/** Rows read per statement while looking for parents the caller may use. */
const PARENT_SCAN_PAGE = 100;
/** The most statements one render spends on it: 1,000 candidate rows scanned at most. */
const PARENT_SCAN_PAGES = 10;

/**
 * The live accounts of a parent kind the caller may OPERATE, newest first, at
 * most {@link PARENT_CANDIDATE_LIMIT} OFFERED. The assignment rule is the SQL
 * form of `isAccountVisibleTo(..., "operator")` (a database test holds the two
 * equal); a revoked or disabled account lends nothing and is not offered. The
 * scope half of the endpoint's rule is `scopeAllowed`, the caller's own
 * decision per scope: the page passes the CONNECT guard, the one
 * `authorizeParentBinding` applies, not the read guard.
 *
 * The limit applies AFTER the scope filter. A scope-confined caller whose
 * parents are older than a hundred newer ones of other scopes would otherwise be
 * offered none: the statement pages by keyset (at most
 * {@link PARENT_SCAN_PAGES} pages of {@link PARENT_SCAN_PAGE} rows) until
 * enough are offered or the rows run out. A tenant with more than that scanned
 * names a parent through the API.
 */
export async function listParentCandidates(
  tx: Bun.SQL,
  tenantId: string,
  viewer: {
    tenantUserId: string;
    bypass: boolean;
    scopeAllowed?: (scope: { type: string; id: string }) => Promise<boolean>;
  }
): Promise<ParentCandidate[]> {
  const pairs = parentKindPairs();

  if (pairs.length === 0) return [];

  const kinds = [...new Set(pairs.map((pair) => pair.accountKind))];
  const providers = [...new Set(pairs.map((pair) => pair.provider))];
  const pairKeys = new Set(
    pairs.map((pair) => `${pair.provider}:${pair.accountKind}`)
  );
  const decided = new Map<string, boolean>();
  const candidates: ParentCandidate[] = [];
  let after: { createdAt: string; id: string } | null = null;

  for (let page = 0; page < PARENT_SCAN_PAGES; page += 1) {
    const rows = (await tx`
      SELECT acc.id, acc.provider, acc.account_kind, acc.display_name,
             acc.external_id, acc.business_scope_type, acc.business_scope_id,
             acc.status, acc.publish_authorized,
             ${tx.unsafe(keysetCursorCreatedAtSql("acc"))} AS created_at_cursor
      FROM awcms_channel_accounts AS acc
      WHERE acc.tenant_id = ${tenantId}
        AND acc.deleted_at IS NULL
        AND acc.status NOT IN ('revoked', 'disabled')
        AND acc.provider = ANY(${tx.array(providers, "text")})
        AND acc.account_kind = ANY(${tx.array(kinds, "text")})
        AND (${after?.createdAt ?? null}::timestamptz IS NULL
             OR (acc.created_at, acc.id) <
                (${after?.createdAt ?? null}::timestamptz, ${after?.id ?? null}::uuid))
        AND (
          ${viewer.bypass}::boolean
          OR acc.access_mode = 'tenant_wide'
          OR EXISTS (
            SELECT 1 FROM awcms_channel_account_assignments AS a
            WHERE a.tenant_id = acc.tenant_id AND a.account_id = acc.id
              AND a.tenant_user_id = ${viewer.tenantUserId}
              AND a.kind IN ('owner', 'operator'))
        )
      ORDER BY acc.created_at DESC, acc.id DESC
      LIMIT ${PARENT_SCAN_PAGE}
    `) as ParentRow[];

    for (const row of rows) {
      // The provider and the kind were filtered independently in SQL (two
      // `ANY`s); the PAIR is what makes a parent.
      if (!pairKeys.has(`${row.provider}:${row.account_kind}`)) continue;

      // ADR-0180 option (b): a Telegram bot lends its token to a channel only
      // when a person authorised it (`createAccount` refuses otherwise).
      if (
        row.provider === "telegram" &&
        row.account_kind === "bot" &&
        !row.publish_authorized
      ) {
        continue;
      }

      const scope =
        row.business_scope_type && row.business_scope_id
          ? { type: row.business_scope_type, id: row.business_scope_id }
          : null;

      if (scope && viewer.scopeAllowed) {
        const key = `${scope.type}:${scope.id}`;
        let allowed = decided.get(key);

        if (allowed === undefined) {
          allowed = await viewer.scopeAllowed(scope);
          decided.set(key, allowed);
        }

        if (!allowed) continue;
      }

      candidates.push({
        id: row.id,
        provider: row.provider,
        accountKind: row.account_kind,
        displayName: row.display_name,
        externalId: row.external_id,
        businessScope: scope,
        status: row.status
      });

      if (candidates.length >= PARENT_CANDIDATE_LIMIT) return candidates;
    }

    const last = rows[rows.length - 1];

    if (rows.length < PARENT_SCAN_PAGE || !last) break;

    after = { createdAt: last.created_at_cursor, id: last.id };
  }

  return candidates;
}

export type ScopeOption = { type: string; id: string; label: string };

export type RegistrationScopeOptions = {
  /** A confined caller may not register a tenant-wide account: the form hides "Whole tenant". */
  confined: boolean;
  options: ScopeOption[];
};

/**
 * The business scopes the form offers: a live, active office of the tenant is
 * offered ONLY when the endpoint would accept it, decided per office through
 * the same chokepoint question `authorizeRequestedScope` asks
 * (`scopeCoveredFor` with the route's own guard, without a decision-log row per
 * candidate). A caller who holds no business-scope facts, or who merely holds
 * `accounts.create` without covering the office, is therefore offered none: the
 * names and ids of offices they could not use are not shown to them. Fail-closed:
 * a decision that cannot be made offers nothing. At most one page of offices is
 * examined (100 decisions, memoised per request).
 */
export async function loadRegistrationScopeOptions(
  context: RouteContext,
  guard: Parameters<typeof coveredScopesFor>[1]
): Promise<RegistrationScopeOptions> {
  const confined = await callerIsScopeConfined(context);
  const page = await listOffices(context.tx, context.tenantId);
  const options: ScopeOption[] = [];

  // Active only: the scope resolver treats an inactive office as no scope.
  for (const office of page.items) {
    if (office.status !== "active") continue;

    const covered = await scopeCoveredFor(
      context,
      guard,
      { type: OFFICE_SCOPE_TYPE, id: office.id },
      { type: "channel_account" },
      { recordDecision: false }
    );

    if (covered) {
      options.push({
        type: OFFICE_SCOPE_TYPE,
        id: office.id,
        label: office.officeName
      });
    }
  }

  return { confined, options };
}

/** What the caller may be told about the account that already holds a connection's subject. */
export type SubjectAccount =
  /** The caller may point it at this connection (`PUT accounts/{id}/connection`). */
  | {
      access: "eligible";
      id: string;
      name: string;
      status: string;
      current: boolean;
    }
  /**
   * The caller sees it but may not move it (`visible`), or nobody can: the
   * connection is for a business scope that does not cover the account's.
   */
  | {
      access: "visible" | "wrong_scope";
      name: string;
      status: string;
      current: boolean;
    }
  /** Already on this connection with nothing left to do. */
  | { access: "settled" }
  /** Nothing is said or offered: invisible to the caller, or refused for everybody. */
  | { access: "hidden" };

export type ConnectionSubject = {
  /** Whether the grant names a subject. The subject itself never leaves the database. */
  hasSubject: boolean;
  /** The live account of this tenant with that identity, or `null`. */
  account: SubjectAccount | null;
};

type HolderRow = {
  connection_id: string;
  has_subject: boolean;
  account_id: string | null;
  display_name: string;
  status: string;
  auth_mode: string;
  account_connection_id: string | null;
  business_scope_type: string | null;
  business_scope_id: string | null;
};

/**
 * For each listed connection: whether it names a subject, and what may be done
 * with the account that already has that identity. Offer only; the connection
 * route decides again when called. The rules are its own: the assignment
 * bindings behind `loadAuthorizedAccount`, `scopeCoveredFor`,
 * `authorizeConnectionBinding`, and `accounts.revoke` to end another
 * authorization. ALLOW rows are not logged, and the statements do not grow with
 * the connections except for the rows that can get the button.
 *
 * Only accounts on a connection are seen, which every `oauth2` account is.
 */
export async function loadConnectionSubjects(
  context: RouteContext,
  connections: readonly ConnectionView[],
  offer: {
    /** The caller holds `accounts.create`. */
    mayConnect: boolean;
    /** Whether to offer what needs `accounts.revoke`; asked at most once. */
    mayDisconnect: () => Promise<boolean>;
  }
): Promise<Record<string, ConnectionSubject>> {
  const result: Record<string, ConnectionSubject> = {};

  if (connections.length === 0) return result;

  const G = CHANNEL_ACCOUNTS_GUARDS;
  const rows = (await context.tx`
    SELECT c.id AS connection_id,
           c.external_subject_id IS NOT NULL AS has_subject,
           acc.id AS account_id, acc.display_name, acc.status, acc.auth_mode,
           acc.connection_id AS account_connection_id,
           acc.business_scope_type, acc.business_scope_id
    FROM awcms_channel_provider_connections AS c
    LEFT JOIN awcms_channel_accounts AS acc
      ON acc.tenant_id = c.tenant_id AND acc.provider = c.provider
     AND acc.external_id = c.external_subject_id AND acc.deleted_at IS NULL
    WHERE c.tenant_id = ${context.tenantId}
      AND c.id = ANY(${context.tx.array(
        connections.map((connection) => connection.id),
        "uuid"
      )})
    ORDER BY c.id, acc.created_at
  `) as HolderRow[];

  const listed = new Map(connections.map((item) => [item.id, item]));
  const open: HolderRow[] = [];

  for (const row of rows) {
    if (result[row.connection_id]) continue;

    const entry: ConnectionSubject = {
      hasSubject: row.has_subject,
      account: null
    };

    result[row.connection_id] = entry;

    if (row.account_id === null) continue;

    if (
      row.account_connection_id === row.connection_id &&
      row.status !== "pending" &&
      row.status !== "revoked"
    ) {
      entry.account = { access: "settled" };
      continue;
    }

    entry.account = { access: "hidden" };

    if (listed.get(row.connection_id)!.grantState === "active") open.push(row);
  }

  const accountConnectionIds = [
    ...new Set(
      open.flatMap((row) =>
        row.account_connection_id ? [row.account_connection_id] : []
      )
    )
  ];

  if (accountConnectionIds.length === 0) return result;

  const viewer = {
    tenantUserId: context.auth.context.tenantUserId,
    bypass: await canSeeAllAccounts(context)
  };
  const assignable = async (minimumKind: "viewer" | "owner") =>
    new Set(
      (
        await listConnectionAccountBindings(
          context.tx,
          context.tenantId,
          viewer,
          minimumKind,
          { connectionId: null, connectionIds: accountConnectionIds }
        )
      )
        .filter((binding) => binding.assignable)
        .map((binding) => binding.accountId)
    );
  const seen = await assignable("viewer");
  const owned = offer.mayConnect ? await assignable("owner") : new Set();
  const previous = new Map(listed);

  for (const connection of await fetchConnectionsByIds(
    context.tx,
    context.tenantId,
    accountConnectionIds.filter((id) => !previous.has(id))
  )) {
    previous.set(connection.id, connection);
  }

  const quiet = { recordDecision: false };
  const covers = (
    guard: typeof G.read | typeof G.connect,
    scope: { type: string; id: string }
  ) =>
    scopeCoveredFor(context, guard, scope, { type: "channel_account" }, quiet);
  let disconnect: Promise<boolean> | null = null;

  for (const row of open) {
    const connection = listed.get(row.connection_id)!;
    const accountId = row.account_id!;
    const scope =
      row.business_scope_type && row.business_scope_id
        ? { type: row.business_scope_type, id: row.business_scope_id }
        : null;
    const before = row.account_connection_id
      ? previous.get(row.account_connection_id)
      : undefined;

    if (
      !seen.has(accountId) ||
      (scope && !(await covers(G.read, scope))) ||
      // Refused for everybody: not an authorization account, or one
      // registered for another purpose.
      row.auth_mode !== "oauth2" ||
      (before && before.purpose !== connection.purpose)
    ) {
      continue;
    }

    const facts = {
      name: row.display_name,
      status: row.status,
      current: row.account_connection_id === connection.id
    };
    const entry = result[row.connection_id]!;

    if (!accountScopeWithinConnection(scope, connection.businessScope)) {
      entry.account = { access: "wrong_scope", ...facts };
      continue;
    }

    let eligible =
      connection.purpose === "publishing" &&
      row.status !== "disabled" &&
      owned.has(accountId) &&
      (!scope || (await covers(G.connect, scope))) &&
      (await authorizeConnectionBinding(
        context,
        G.connect,
        connection,
        scope,
        quiet
      )) === null;

    if (
      eligible &&
      before &&
      before.id !== connection.id &&
      before.grantState !== "revoked"
    ) {
      disconnect ??= offer.mayDisconnect();
      eligible = await disconnect;
    }

    entry.account = eligible
      ? { access: "eligible", id: accountId, ...facts }
      : { access: "visible", ...facts };
  }

  return result;
}
