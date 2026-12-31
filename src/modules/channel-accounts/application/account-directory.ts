/**
 * Account registry, health, credentials and assignments for `channel_accounts`
 * (Issue #1140, ADR-0148). Every function takes the caller's TENANT TRANSACTION
 * (`tx`, RLS bound) plus the tenant id, and filters by that tenant id again:
 * RLS is the wall, the explicit filter is the second wall.
 *
 * Nothing here calls a provider, and nothing returns a credential. A credential
 * enters through {@link writeAccountCredential} (write-only) and leaves only
 * through `SecretStorePort.resolve`, which no API route imports.
 */
import {
  decodeKeysetCursor,
  encodeKeysetCursor,
  keysetCursorCreatedAtSql
} from "../../_shared/keyset-pagination";
import type {
  ChannelAccessMode,
  ChannelAssignmentKind,
  ChannelAuthMode,
  ChannelHealthState,
  ChannelSecretPurpose
} from "../domain/channel-accounts-constants";
import {
  checkAccountShape,
  claimBasisFor,
  externalIdShapeOk,
  normalizeExternalId
} from "../domain/provider-matrix";
import {
  isSocialTokenProvider,
  purposeAdmitsAccountKind,
  type ConnectionPurpose
} from "../domain/connection-purpose";
import { isRiskAcknowledgementProvider } from "../domain/risk-acknowledgements";
import type {
  AccessModeInput,
  AssignmentInput,
  CreateAccountInput,
  ListAccountsQuery,
  UpdateAccountInput
} from "../domain/channel-accounts-validation";
import { revokeConnection } from "./connection-directory";
import {
  clearBotPublishAuthorization,
  isBotPublishAuthorized
} from "./publish-authorization-directory";
import type { SecretStorePort } from "./secret-store";
import { revokeAccountWebhookSubscriptions } from "./webhook-subscription-end";

export type AccountView = {
  id: string;
  businessScope: { type: string; id: string } | null;
  provider: string;
  accountKind: string;
  externalId: string;
  displayName: string;
  authMode: ChannelAuthMode;
  connectionId: string | null;
  parentAccountId: string | null;
  status: string;
  statusReason: string | null;
  /** Whether a credential is stored. The reference itself and the value never leave the module. */
  hasCredential: boolean;
  connectedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
};

/**
 * The view the registry's own routes return, with the access mode (#1215 M-c).
 * It is NOT part of {@link AccountView}/{@link AccountRecord} on purpose:
 * `fetchAccountRecord` is also run by dedicated database roles whose column
 * grants (sql/322, sql/353, sql/373) are pinned exactly, and a column they are
 * not granted would make every one of their reads fail. Only the paths that run
 * as the application role select it.
 */
export type AccountWithMode = AccountView & {
  /** Who may see and operate it: `assigned` (default, fail-closed) or `tenant_wide`. */
  accessMode: ChannelAccessMode;
  /**
   * Issue #1712: whether a person authorised this Telegram bot to lend its token
   * to publishing channels. Always `false` for any other account.
   */
  publishAuthorized: boolean;
  publishAuthorizedAt: string | null;
};

type AccountRow = {
  id: string;
  business_scope_type: string | null;
  business_scope_id: string | null;
  provider: string;
  account_kind: string;
  external_id: string;
  display_name: string;
  auth_mode: ChannelAuthMode;
  connection_id: string | null;
  parent_account_id: string | null;
  secret_id: string | null;
  status: string;
  status_reason: string | null;
  connected_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
  updated_at: Date;
  version: number;
  /** Selected only by the application-role paths (see {@link AccountWithMode}). */
  access_mode?: ChannelAccessMode;
  publish_authorized?: boolean;
  publish_authorized_at?: Date | null;
  created_at_cursor?: string;
};

function toView(row: AccountRow): AccountView {
  return {
    id: row.id,
    businessScope:
      row.business_scope_type && row.business_scope_id
        ? { type: row.business_scope_type, id: row.business_scope_id }
        : null,
    provider: row.provider,
    accountKind: row.account_kind,
    externalId: row.external_id,
    displayName: row.display_name,
    authMode: row.auth_mode,
    connectionId: row.connection_id,
    parentAccountId: row.parent_account_id,
    status: row.status,
    statusReason: row.status_reason,
    hasCredential: row.secret_id !== null,
    connectedAt: row.connected_at?.toISOString() ?? null,
    revokedAt: row.revoked_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    version: row.version
  };
}

function toViewWithMode(row: AccountRow): AccountWithMode {
  return {
    ...toView(row),
    accessMode: row.access_mode ?? "assigned",
    publishAuthorized: row.publish_authorized ?? false,
    publishAuthorizedAt: row.publish_authorized_at?.toISOString() ?? null
  };
}

/** What the capability and credential paths need from an account, including the secret reference (internal use only). */
export type AccountRecord = AccountView & { secretId: string | null };

function toRecord(row: AccountRow): AccountRecord {
  return { ...toView(row), secretId: row.secret_id };
}

/** Drops the internal secret reference: the only shape that may leave the module. */
export function toPublicAccount(record: AccountRecord): AccountView {
  const { secretId: _secretId, ...view } = record;

  return view;
}

/**
 * Loads one live account. `lock: true` takes the row lock (`FOR UPDATE`): every
 * path that READS an account and then WRITES based on what it read (credential
 * write, disconnect, delete, update) must lock, or a concurrent disconnect lets
 * a credential land on an account that has just been revoked, or leaves an
 * orphaned ciphertext (ADR-0148 review M5). Read-only callers do not lock.
 */
export async function fetchAccountRecord(
  tx: Bun.SQL,
  tenantId: string,
  accountId: string,
  options: { lock?: boolean } = {}
): Promise<AccountRecord | null> {
  const rows = (
    options.lock
      ? await tx`
    SELECT id, business_scope_type, business_scope_id, provider, account_kind,
           external_id, display_name, auth_mode, connection_id, parent_account_id,
           secret_id, status, status_reason, connected_at, revoked_at,
           created_at, updated_at, version
    FROM awcms_channel_accounts
    WHERE tenant_id = ${tenantId} AND id = ${accountId}
      AND deleted_at IS NULL
    FOR UPDATE
  `
      : await tx`
    SELECT id, business_scope_type, business_scope_id, provider, account_kind,
           external_id, display_name, auth_mode, connection_id, parent_account_id,
           secret_id, status, status_reason, connected_at, revoked_at,
           created_at, updated_at, version
    FROM awcms_channel_accounts
    WHERE tenant_id = ${tenantId} AND id = ${accountId}
      AND deleted_at IS NULL
  `
  ) as AccountRow[];

  return rows.length === 0 ? null : toRecord(rows[0]!);
}

/** The account's access mode, for the application-role paths that show it (`null`: not a live account of this tenant). */
export async function fetchAccessMode(
  tx: Bun.SQL,
  tenantId: string,
  accountId: string
): Promise<ChannelAccessMode | null> {
  const rows = (await tx`
    SELECT access_mode FROM awcms_channel_accounts
    WHERE tenant_id = ${tenantId} AND id = ${accountId} AND deleted_at IS NULL
  `) as { access_mode: ChannelAccessMode }[];

  return rows.length === 0 ? null : rows[0]!.access_mode;
}

/** The account's publish authorisation, for the application-role paths that show it (Issue #1712). */
export async function fetchPublishAuthorization(
  tx: Bun.SQL,
  tenantId: string,
  accountId: string
): Promise<{ publishAuthorized: boolean; publishAuthorizedAt: string | null }> {
  const rows = (await tx`
    SELECT publish_authorized, publish_authorized_at
    FROM awcms_channel_accounts
    WHERE tenant_id = ${tenantId} AND id = ${accountId} AND deleted_at IS NULL
  `) as { publish_authorized: boolean; publish_authorized_at: Date | null }[];

  return {
    publishAuthorized: rows[0]?.publish_authorized ?? false,
    publishAuthorizedAt: rows[0]?.publish_authorized_at?.toISOString() ?? null
  };
}

// ---------------------------------------------------------------------------
// Visibility: assignments are ADDITIVE to the permission checks
// ---------------------------------------------------------------------------

/**
 * The account's `access_mode` decides (#1215 M-c), never the absence of rows:
 *
 *  - `tenant_wide`: the permission alone decides, every caller passes;
 *  - `assigned` (the default): only an assignee of at least `minimumKind`, plus
 *    anyone who holds `assignments.assign` (`bypass`, resolved by the route from
 *    the chokepoint, never from a client flag). An assigned account with no
 *    assignee is therefore administrators-only: it never falls open.
 *
 * An account that does not exist (or is deleted) is not visible.
 */
export async function isAccountVisibleTo(
  tx: Bun.SQL,
  tenantId: string,
  accountId: string,
  tenantUserId: string,
  bypass: boolean,
  minimumKind: ChannelAssignmentKind = "viewer"
): Promise<boolean> {
  const rows = (await tx`
    SELECT acc.access_mode,
           EXISTS (
             SELECT 1 FROM awcms_channel_account_assignments AS a
             WHERE a.tenant_id = acc.tenant_id AND a.account_id = acc.id
               AND a.tenant_user_id = ${tenantUserId}
               AND (${minimumKind}::text = 'viewer'
                    OR (a.kind IN ('owner', 'operator')
                        AND ${minimumKind}::text = 'operator')
                    OR (a.kind = 'owner' AND ${minimumKind}::text = 'owner'))
           ) AS mine
    FROM awcms_channel_accounts AS acc
    WHERE acc.tenant_id = ${tenantId} AND acc.id = ${accountId}
      AND acc.deleted_at IS NULL
  `) as { access_mode: ChannelAccessMode; mine: boolean }[];

  if (rows.length === 0) return false;
  if (bypass) return true;

  return rows[0]!.access_mode === "tenant_wide" || rows[0]!.mine;
}

// ---------------------------------------------------------------------------
// Create / list / update
// ---------------------------------------------------------------------------

export type CreateAccountOutcome =
  | { outcome: "created"; account: AccountWithMode }
  | {
      outcome: "refused";
      code:
        | "PROVIDER_UNKNOWN"
        | "PROVIDER_NOT_REGISTRABLE"
        | "ACCOUNT_KIND_INVALID"
        | "AUTH_MODE_INVALID"
        | "CONNECTION_NOT_FOUND"
        | "CONNECTION_MISMATCH"
        | "CONNECTION_NOT_ACTIVE"
        | "CONNECTION_REQUIRED"
        | "PARENT_REQUIRED"
        | "PARENT_INVALID"
        | "PARENT_NOT_PUBLISH_AUTHORIZED"
        | "EXTERNAL_ID_INVALID"
        | "EXTERNAL_ID_REQUIRED"
        | "ACCOUNT_ALREADY_REGISTERED";
    };

/**
 * Everything about a registration that can be refused WITHOUT looking at the
 * connection row: the `(provider, kind, authMode)` shape and whether a
 * connection id is the right thing to send for the auth mode. A route runs it
 * BEFORE it fetches the connection, so the answer for a malformed request never
 * depends on whether the id names a real connection (#1215 L2): a
 * `CONNECTION_MISMATCH` for a real id and a `CONNECTION_NOT_FOUND` for an
 * invented one would tell a caller which ids exist.
 */
export function checkRegistrationShape(
  input: Pick<
    CreateAccountInput,
    "provider" | "accountKind" | "authMode" | "connectionId" | "externalId"
  >
):
  | { ok: true; parentKind: string | null }
  | { ok: false; code: CreateRefusalCode } {
  const shape = checkAccountShape(
    input.provider,
    input.accountKind,
    input.authMode
  );

  if (!shape.ok) return { ok: false, code: shape.code };

  // ADR-0170 (audit H1): the id must have the shape of its kind, so the id
  // namespaces of two kinds cannot be made to overlap. Input-only, so the same
  // answer for every caller and no oracle on other tenants' data.
  // An id left out is checked once the connection named it (`createAccount`).
  if (
    input.externalId !== null &&
    !externalIdShapeOk(input.provider, input.accountKind, input.externalId)
  ) {
    return { ok: false, code: "EXTERNAL_ID_INVALID" };
  }

  // OAuth accounts hang off a connection (the token holder); the other modes
  // carry their own credential and may not claim one.
  if (input.authMode === "oauth2") {
    if (!input.connectionId) return { ok: false, code: "CONNECTION_REQUIRED" };
  } else if (input.connectionId) {
    return { ok: false, code: "CONNECTION_MISMATCH" };
  }

  return { ok: true, parentKind: shape.parentKind };
}

type CreateRefusalCode = Extract<
  CreateAccountOutcome,
  { outcome: "refused" }
>["code"];

export async function createAccount(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  input: CreateAccountInput
): Promise<CreateAccountOutcome> {
  const shape = checkRegistrationShape(input);

  if (!shape.ok) return { outcome: "refused", code: shape.code };

  // One spelling before the claim index sees the id (audit L-d). Left out, it
  // is the subject of the connection, read below under its lock.
  let externalId =
    input.externalId === null
      ? null
      : normalizeExternalId(
          input.provider,
          input.accountKind,
          input.externalId
        );

  let subjectVerified = false;

  if (input.authMode === "oauth2") {
    // `FOR SHARE`: a revocation (which locks the row `FOR UPDATE`) cannot
    // commit between this check and the insert below.
    const connection = (await tx`
      SELECT provider, purpose, auth_mode, grant_state, external_subject_id
      FROM awcms_channel_provider_connections
      WHERE tenant_id = ${tenantId} AND id = ${input.connectionId}
      FOR SHARE
    `) as {
      provider: string;
      purpose: ConnectionPurpose;
      auth_mode: string;
      grant_state: string;
      external_subject_id: string | null;
    }[];

    if (connection.length === 0) {
      return { outcome: "refused", code: "CONNECTION_NOT_FOUND" };
    }

    if (
      connection[0]!.provider !== input.provider ||
      connection[0]!.auth_mode !== "oauth2"
    ) {
      return { outcome: "refused", code: "CONNECTION_MISMATCH" };
    }

    // A revoked, failed or still-pending grant holds no usable token: binding a
    // new account to it would either squat an external id under a dead grant or
    // resurrect a connection somebody revoked (ADR-0148 review M4).
    if (connection[0]!.grant_state !== "active") {
      return { outcome: "refused", code: "CONNECTION_NOT_ACTIVE" };
    }

    // No id was sent: the provider's own answer is the id. A connection that
    // names no subject cannot supply one.
    if (externalId === null) {
      const subject = connection[0]!.external_subject_id;

      if (subject === null) {
        return { outcome: "refused", code: "EXTERNAL_ID_REQUIRED" };
      }

      if (!externalIdShapeOk(input.provider, input.accountKind, subject)) {
        return { outcome: "refused", code: "EXTERNAL_ID_INVALID" };
      }

      externalId = normalizeExternalId(
        input.provider,
        input.accountKind,
        subject
      );
    }

    // Issue #2010 (audit M1 of PR #1952): an account is registered ONLY
    // against the connection whose token actually belongs to it. Instagram
    // claims by registration (`claimBasisFor: "registration"`, unverified and
    // global across tenants), so without this an operator holding one active
    // connection of their own could register another business's external id;
    // that business would then meet ACCOUNT_ALREADY_REGISTERED for its own
    // account, a squat that is not easily undone once used.
    //
    // The refusal reuses the generic CONNECTION_MISMATCH: it says the pair does
    // not belong together and never whose the connection really is.
    //
    // A connection naming NO subject is not a gate. The column is NULL for a
    // provider whose grant names no separate subject and for every row written
    // before sql/999, and those paths keep their behaviour. The comparison is
    // exact because `normalizeExternalId` is the identity for all six
    // providers sql/999 admits (it lowercases Telegram handles only); admitting
    // a normalising provider there means revisiting this line.
    if (
      connection[0]!.external_subject_id !== null &&
      connection[0]!.external_subject_id !== externalId
    ) {
      return { outcome: "refused", code: "CONNECTION_MISMATCH" };
    }

    // ADR-0205. A conversation connection always names its subject: without one
    // nobody can say whose messages the token reads. And the kind must be one
    // the provider authorizes for that purpose.
    if (
      isSocialTokenProvider(input.provider) &&
      ((connection[0]!.purpose === "conversation" &&
        connection[0]!.external_subject_id === null) ||
        !purposeAdmitsAccountKind(
          input.provider,
          connection[0]!.purpose,
          input.accountKind
        ))
    ) {
      return { outcome: "refused", code: "CONNECTION_MISMATCH" };
    }

    // The provider named this very account when the code was exchanged.
    subjectVerified =
      isSocialTokenProvider(input.provider) &&
      connection[0]!.external_subject_id === externalId;
  }

  if (shape.parentKind) {
    if (!input.parentAccountId) {
      return { outcome: "refused", code: "PARENT_REQUIRED" };
    }

    const parent = (await tx`
      SELECT provider, account_kind, business_scope_type, business_scope_id,
             publish_authorized
      FROM awcms_channel_accounts
      WHERE tenant_id = ${tenantId} AND id = ${input.parentAccountId}
        AND deleted_at IS NULL
    `) as {
      provider: string;
      account_kind: string;
      business_scope_type: string | null;
      business_scope_id: string | null;
      publish_authorized: boolean;
    }[];

    if (
      parent.length === 0 ||
      parent[0]!.provider !== input.provider ||
      parent[0]!.account_kind !== shape.parentKind
    ) {
      return { outcome: "refused", code: "PARENT_INVALID" };
    }

    // Issue #1160 audit M2: a child borrows its parent's token and credit, so
    // its scope must be CONTAINED in the parent's (a tenant-wide parent lends
    // to any scope; a scoped parent only to its own). Same rule as binding to
    // a connection (#1215), and the same refusal as an unknown parent.
    const parentScopeType = parent[0]!.business_scope_type;

    if (
      parentScopeType !== null &&
      (input.businessScope?.type !== parentScopeType ||
        input.businessScope.id.toLowerCase() !==
          String(parent[0]!.business_scope_id).toLowerCase())
    ) {
      return { outcome: "refused", code: "PARENT_INVALID" };
    }

    // Issue #1712 (ADR-0180 option b): a Telegram channel borrows its bot's
    // token to publish, so the bot must carry the "may publish" marker a person
    // set. A distinct code is no oracle: the route has already established that
    // the caller may operate this parent (`authorizeParentBinding`).
    if (
      input.provider === "telegram" &&
      shape.parentKind === "bot" &&
      !parent[0]!.publish_authorized
    ) {
      return { outcome: "refused", code: "PARENT_NOT_PUBLISH_AUTHORIZED" };
    }
  } else if (input.parentAccountId) {
    return { outcome: "refused", code: "PARENT_INVALID" };
  }

  // ADR-0170: how this row holds the global claim. A `verification` row is
  // `pending` and holds nothing against other tenants until a connector proves
  // control of the id; a `registration` row holds the claim from here on. No
  // target on the conflict clause: the arbiter is whichever unique index the row
  // collides with (the per-tenant one for a verification row, that one or the
  // global one for a registration row), and every collision answers the same.
  const rows = (await tx`
    INSERT INTO awcms_channel_accounts
      (tenant_id, business_scope_type, business_scope_id, provider,
       account_kind, external_id, display_name, auth_mode, connection_id,
       parent_account_id, claim_basis, created_by, updated_by)
    VALUES (${tenantId}, ${input.businessScope?.type ?? null},
            ${input.businessScope?.id ?? null}, ${input.provider},
            ${input.accountKind}, ${externalId}, ${input.displayName},
            ${input.authMode}, ${input.connectionId}, ${input.parentAccountId},
            ${claimBasisFor(input.provider, input.accountKind)},
            ${actorTenantUserId}, ${actorTenantUserId})
    ON CONFLICT DO NOTHING
    RETURNING id, business_scope_type, business_scope_id, provider,
              account_kind, external_id, display_name, auth_mode,
              connection_id, parent_account_id, secret_id, status,
              status_reason, connected_at, revoked_at, created_at,
              updated_at, version, access_mode, publish_authorized,
              publish_authorized_at
  `) as AccountRow[];

  // One generic answer for "already yours" and "another tenant holds it": the
  // conflict must not reveal which (ADR-0148 I1, T6).
  if (rows.length === 0) {
    return { outcome: "refused", code: "ACCOUNT_ALREADY_REGISTERED" };
  }

  // M-c: a new account starts `assigned` (the column default), so it has to
  // start with somebody who answers for it: its creator is its first owner.
  // Without this the creator would register an account only an administrator
  // could then see.
  await tx`
    INSERT INTO awcms_channel_account_assignments
      (tenant_id, account_id, tenant_user_id, kind, created_by)
    VALUES (${tenantId}, ${rows[0]!.id}, ${actorTenantUserId}, 'owner',
            ${actorTenantUserId})
  `;

  if (!subjectVerified) {
    return { outcome: "created", account: toViewWithMode(rows[0]!) };
  }

  // ADR-0205: proven by the provider, asked for by this person. An account
  // without that proof stays `pending`.
  await recordAccountHealth(tx, tenantId, rows[0]!.id, {
    state: "ok",
    reasonCode: SUBJECT_VERIFIED_REASON_CODE
  });

  const verified = await fetchAccountRecord(tx, tenantId, rows[0]!.id);

  return {
    outcome: "created",
    account: {
      ...toViewWithMode(rows[0]!),
      ...toPublicAccount(verified!)
    }
  };
}

export type ListAccountsResult =
  | { ok: true; items: AccountWithMode[]; nextCursor: string | null }
  | { ok: false; code: "INVALID_CURSOR" };

export async function listAccounts(
  tx: Bun.SQL,
  tenantId: string,
  viewer: {
    tenantUserId: string;
    bypass: boolean;
    /**
     * Per-row business-scope decision, taken by the route through the access
     * chokepoint (ADR-0148 review M2). Absent = scope is not applied (service
     * callers that are not a person). An unscoped account is never asked about.
     */
    scopeAllowed?: (scope: { type: string; id: string }) => Promise<boolean>;
  },
  query: ListAccountsQuery
): Promise<ListAccountsResult> {
  const cursor = query.cursor ? decodeKeysetCursor(query.cursor) : null;

  if (query.cursor && !cursor) return { ok: false, code: "INVALID_CURSOR" };

  const rows = (await tx`
    SELECT acc.id, acc.business_scope_type, acc.business_scope_id,
           acc.provider, acc.account_kind, acc.external_id, acc.display_name,
           acc.auth_mode, acc.connection_id, acc.parent_account_id,
           acc.secret_id, acc.status, acc.status_reason, acc.connected_at,
           acc.revoked_at, acc.created_at, acc.updated_at, acc.version,
           acc.access_mode, acc.publish_authorized, acc.publish_authorized_at,
           ${tx.unsafe(keysetCursorCreatedAtSql("acc"))} AS created_at_cursor
    FROM awcms_channel_accounts AS acc
    WHERE acc.tenant_id = ${tenantId}
      AND acc.deleted_at IS NULL
      AND (${query.provider}::text IS NULL OR acc.provider = ${query.provider})
      AND (${query.status}::text IS NULL OR acc.status = ${query.status})
      AND (${cursor?.createdAt ?? null}::timestamptz IS NULL
           OR (acc.created_at, acc.id) <
              (${cursor?.createdAt ?? null}::timestamptz, ${cursor?.id ?? null}::uuid))
      AND (
        ${viewer.bypass}::boolean
        OR acc.access_mode = 'tenant_wide'
        OR EXISTS (
          SELECT 1 FROM awcms_channel_account_assignments AS a
          WHERE a.tenant_id = acc.tenant_id AND a.account_id = acc.id
            AND a.tenant_user_id = ${viewer.tenantUserId})
      )
    ORDER BY acc.created_at DESC, acc.id DESC
    LIMIT ${query.limit + 1}
  `) as AccountRow[];

  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  const items: AccountWithMode[] = [];
  const decided = new Map<string, boolean>();

  for (const row of page) {
    if (
      row.business_scope_type &&
      row.business_scope_id &&
      viewer.scopeAllowed
    ) {
      const key = `${row.business_scope_type}:${row.business_scope_id}`;
      let allowed = decided.get(key);

      if (allowed === undefined) {
        allowed = await viewer.scopeAllowed({
          type: row.business_scope_type,
          id: row.business_scope_id
        });
        decided.set(key, allowed);
      }

      if (!allowed) continue;
    }

    items.push(toViewWithMode(row));
  }

  // The cursor follows the RAW page, so a page that lost rows to the scope
  // filter is short but never skips or repeats one (keyset, not offset).
  return {
    ok: true,
    items,
    nextCursor:
      rows.length > query.limit && last
        ? encodeKeysetCursor(last.created_at_cursor!, last.id)
        : null
  };
}

export type UpdateAccountOutcome =
  | { outcome: "updated"; account: AccountWithMode }
  | { outcome: "not_found" }
  | { outcome: "refused"; code: "ACCOUNT_STATE_INVALID" };

export async function updateAccount(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  accountId: string,
  input: UpdateAccountInput
): Promise<UpdateAccountOutcome> {
  const current = await fetchAccountRecord(tx, tenantId, accountId, {
    lock: true
  });

  if (!current) return { outcome: "not_found" };

  // `disabled` is reachable from any live state; `pending` (re-enable) only from
  // `disabled`, and it STAYS pending until a verification marks it connected:
  // re-enabling never skips the check that an account still works.
  if (
    input.status !== null &&
    ((input.status === "disabled" &&
      (current.status === "revoked" || current.status === "disabled")) ||
      (input.status === "pending" && current.status !== "disabled"))
  ) {
    return { outcome: "refused", code: "ACCOUNT_STATE_INVALID" };
  }

  const rows = (await tx`
    UPDATE awcms_channel_accounts
    SET display_name = COALESCE(${input.displayName}, display_name),
        status = COALESCE(${input.status}, status),
        status_reason = CASE WHEN ${input.status}::text IS NULL
                             THEN status_reason ELSE NULL END,
        connected_at = CASE WHEN ${input.status}::text IS NULL
                            THEN connected_at ELSE NULL END,
        updated_by = ${actorTenantUserId}, updated_at = now(),
        version = version + 1
    WHERE tenant_id = ${tenantId} AND id = ${accountId} AND deleted_at IS NULL
    RETURNING id, business_scope_type, business_scope_id, provider,
              account_kind, external_id, display_name, auth_mode,
              connection_id, parent_account_id, secret_id, status,
              status_reason, connected_at, revoked_at, created_at,
              updated_at, version, access_mode, publish_authorized,
              publish_authorized_at
  `) as AccountRow[];

  return rows.length === 0
    ? { outcome: "not_found" }
    : { outcome: "updated", account: toViewWithMode(rows[0]!) };
}

// ---------------------------------------------------------------------------
// Credentials (write-only)
// ---------------------------------------------------------------------------

const CREDENTIAL_PURPOSE: Partial<
  Record<ChannelAuthMode, ChannelSecretPurpose>
> = {
  api_token: "api_token",
  bot_token: "bot_token",
  device_key: "device_key"
};

export type WriteCredentialOutcome =
  | {
      outcome: "written";
      replaced: boolean;
      version: number;
      /** The account was moved back to `pending` (`CREDENTIAL_REPLACED`) and must be attested again (audit M2, Issue #1142). */
      demoted: boolean;
      /**
       * Issue #1712: the bot's "may publish" marker was withdrawn, because the
       * person authorised the OLD token and a new one could belong to another
       * bot. A person must authorise the bot again.
       */
      publishAuthorizationCleared: boolean;
    }
  | { outcome: "not_found" }
  | {
      outcome: "refused";
      code: "CREDENTIAL_NOT_APPLICABLE" | "ACCOUNT_STATE_INVALID";
    };

/**
 * Stores or replaces an account's own credential. The plaintext exists only in
 * this call's arguments and the store's encrypt step. An OAuth account has no
 * credential of its own (its tokens belong to the connection), and a revoked or
 * disabled account cannot be re-armed by writing one: re-enabling is a separate,
 * audited step.
 */
export const CREDENTIAL_REPLACED_STATUS_REASON = "CREDENTIAL_REPLACED";

/**
 * For an UNOFFICIAL provider a device's `connected` state is an operator's
 * attestation about THAT key's pairing (Issue #1142). A new key is a different
 * claim: it could belong to another device or another number, and the attested
 * state must not carry over to it. The account goes back to `pending` in the
 * caller's transaction and needs a fresh attestation, which needs the attester's
 * own acknowledgement and step-up. Official providers keep their status (their
 * health is verified by a connector, not asserted).
 */
async function demoteAfterCredentialChange(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  account: AccountRecord
): Promise<boolean> {
  if (
    !isRiskAcknowledgementProvider(account.provider) ||
    (account.status !== "connected" && account.status !== "degraded")
  ) {
    return false;
  }

  await tx`
    UPDATE awcms_channel_accounts
    SET status = 'pending', status_reason = ${CREDENTIAL_REPLACED_STATUS_REASON},
        connected_at = NULL, attested_acknowledgement_id = NULL,
        updated_by = ${actorTenantUserId}, updated_at = now(),
        version = version + 1
    WHERE tenant_id = ${tenantId} AND id = ${account.id}
  `;

  return true;
}

/**
 * Issue #1712: a Telegram bot's "may publish" marker attests THE TOKEN a person
 * authorised. Replacing it withdraws the marker, so a swapped-in token of
 * another bot never inherits the authorisation. Replacing in place keeps the
 * secret reference, which the guard of sql/660 cannot see, so this clears it
 * here; a write that changes the reference (the first token) is cleared by the
 * guard before this runs, and `wasMarked` (read under the row lock before the
 * write) keeps the answer, and so the audit row, truthful.
 */
async function withdrawAfterCredentialChange(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  account: AccountRecord,
  wasMarked: boolean
): Promise<boolean> {
  if (account.provider !== "telegram" || account.accountKind !== "bot") {
    return false;
  }

  const cleared = await clearBotPublishAuthorization(
    tx,
    tenantId,
    actorTenantUserId,
    account.id
  );

  return cleared || wasMarked;
}

export async function writeAccountCredential(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  actorTenantUserId: string,
  accountId: string,
  plaintext: string
): Promise<WriteCredentialOutcome> {
  const account = await fetchAccountRecord(tx, tenantId, accountId, {
    lock: true
  });

  if (!account) return { outcome: "not_found" };

  const purpose = CREDENTIAL_PURPOSE[account.authMode];

  // Issue #1160: a Mailketing sender identity holds NO credential of its own;
  // it borrows its account's token. A token stored on it would be one the
  // worker's row policy hides (sql/348) and the dispatcher never reads, i.e. a
  // dead copy of a live secret.
  // Issue #1157: nor does a Telegram CHANNEL; it borrows its authorising bot's
  // token, and a token stored on it would never be read.
  if (
    !purpose ||
    (account.provider === "mailketing" &&
      account.accountKind === "sender_identity") ||
    (account.provider === "telegram" && account.accountKind === "channel")
  ) {
    return { outcome: "refused", code: "CREDENTIAL_NOT_APPLICABLE" };
  }

  if (account.status === "revoked" || account.status === "disabled") {
    return { outcome: "refused", code: "ACCOUNT_STATE_INVALID" };
  }

  // Before any write: the guard of sql/660 clears the marker itself when the
  // secret reference changes, and the audit row must still say it was cleared.
  const wasMarked =
    account.provider === "telegram" && account.accountKind === "bot"
      ? await isBotPublishAuthorized(tx, tenantId, account.id)
      : false;

  if (account.secretId) {
    const replaced = await store.replace(tx, {
      tenantId,
      secretId: account.secretId,
      purpose,
      plaintext
    });

    if (replaced) {
      await tx`
        UPDATE awcms_channel_accounts
        SET updated_by = ${actorTenantUserId}, updated_at = now(),
            version = version + 1
        WHERE tenant_id = ${tenantId} AND id = ${accountId}
      `;

      return {
        outcome: "written",
        replaced: true,
        version: replaced.version,
        demoted: await demoteAfterCredentialChange(
          tx,
          tenantId,
          actorTenantUserId,
          account
        ),
        publishAuthorizationCleared: await withdrawAfterCredentialChange(
          tx,
          tenantId,
          actorTenantUserId,
          account,
          wasMarked
        )
      };
    }
  }

  const ref = await store.put(tx, {
    tenantId,
    purpose,
    plaintext,
    createdBy: actorTenantUserId
  });

  await tx`
    UPDATE awcms_channel_accounts
    SET secret_id = ${ref.secretId}, updated_by = ${actorTenantUserId},
        updated_at = now(), version = version + 1
    WHERE tenant_id = ${tenantId} AND id = ${accountId}
  `;

  return {
    outcome: "written",
    replaced: false,
    version: ref.version,
    demoted: await demoteAfterCredentialChange(
      tx,
      tenantId,
      actorTenantUserId,
      account
    ),
    publishAuthorizationCleared: await withdrawAfterCredentialChange(
      tx,
      tenantId,
      actorTenantUserId,
      account,
      wasMarked
    )
  };
}

// ---------------------------------------------------------------------------
// Accounts behind a connection (a connection is only as visible as its accounts)
// ---------------------------------------------------------------------------

export type ConnectionAccountBinding = {
  connectionId: string;
  accountId: string;
  businessScope: { type: string; id: string } | null;
  /** Whether the ASSIGNMENT rule lets this caller at least `minimumKind` on the account. */
  assignable: boolean;
};

/**
 * The live accounts bound to ONE connection (`connectionId`) or to the tenant's
 * connections of one listed page (`connectionIds`, `connectionId` null), with the assignment decision made in SQL, exactly
 * the rule of {@link isAccountVisibleTo}. The business-scope half is the
 * caller's (it needs the chokepoint). Revoked accounts are included on purpose:
 * revoking a connection must still be authorised against every account it holds.
 */
export async function listConnectionAccountBindings(
  tx: Bun.SQL,
  tenantId: string,
  viewer: { tenantUserId: string; bypass: boolean },
  minimumKind: ChannelAssignmentKind,
  filter: {
    connectionId: string | null;
    /**
     * The connections of ONE listed page (#1215 N3). Replaces the old "200
     * newest connections" window, which would have dropped every connection
     * past it from a paged list.
     */
    connectionIds?: readonly string[];
  }
): Promise<ConnectionAccountBinding[]> {
  const rows = (await tx`
    SELECT acc.id, acc.connection_id, acc.business_scope_type,
           acc.business_scope_id,
           (
             ${viewer.bypass}::boolean
             OR acc.access_mode = 'tenant_wide'
             OR EXISTS (
               SELECT 1 FROM awcms_channel_account_assignments AS a
               WHERE a.tenant_id = acc.tenant_id AND a.account_id = acc.id
                 AND a.tenant_user_id = ${viewer.tenantUserId}
                 AND (${minimumKind}::text = 'viewer'
                      OR (a.kind IN ('owner', 'operator')
                          AND ${minimumKind}::text = 'operator')
                      OR (a.kind = 'owner' AND ${minimumKind}::text = 'owner')))
           ) AS assignable
    FROM awcms_channel_accounts AS acc
    WHERE acc.tenant_id = ${tenantId}
      AND acc.deleted_at IS NULL
      AND acc.connection_id IS NOT NULL
      AND (${filter.connectionId}::uuid IS NULL
           OR acc.connection_id = ${filter.connectionId})
      AND (${filter.connectionId}::uuid IS NOT NULL
           OR acc.connection_id = ANY(${tx.array([...(filter.connectionIds ?? [])], "uuid")}))
  `) as {
    id: string;
    connection_id: string;
    business_scope_type: string | null;
    business_scope_id: string | null;
    assignable: boolean;
  }[];

  return rows.map((row) => ({
    connectionId: row.connection_id,
    accountId: row.id,
    businessScope:
      row.business_scope_type && row.business_scope_id
        ? { type: row.business_scope_type, id: row.business_scope_id }
        : null,
    assignable: row.assignable
  }));
}

// ---------------------------------------------------------------------------
// Disconnect / delete
// ---------------------------------------------------------------------------

/** Clears the reference, THEN deletes the ciphertext (the FK would refuse the reverse). */
async function eraseAccountCredential(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  accountId: string,
  secretId: string | null
): Promise<void> {
  if (!secretId) return;

  await tx`
    UPDATE awcms_channel_accounts SET secret_id = NULL
    WHERE tenant_id = ${tenantId} AND id = ${accountId}
  `;
  await store.remove(tx, tenantId, secretId);
}

/**
 * Locks the connection an account names BEFORE the account itself, so this path
 * takes the two row locks in the same order as `revokeConnection` (connection,
 * then its accounts) and two disconnects of sibling accounts serialise on the
 * connection: the second one then sees the first one's account as revoked and
 * revokes the orphaned grant (the #1145 credential-path review, MEDIUM-4).
 * Returns the account locked, or `null` when it is not a live account of this
 * tenant. An account whose `connection_id` changed between the two reads is
 * re-read under the new connection's lock.
 */
async function lockAccountWithConnection(
  tx: Bun.SQL,
  tenantId: string,
  accountId: string
): Promise<AccountRecord | null> {
  let lockedConnection: string | null = null;

  for (let round = 0; round < 3; round += 1) {
    const peek = await fetchAccountRecord(tx, tenantId, accountId);

    if (!peek) return null;

    if (peek.connectionId && peek.connectionId !== lockedConnection) {
      await tx`
        SELECT 1 FROM awcms_channel_provider_connections
        WHERE tenant_id = ${tenantId} AND id = ${peek.connectionId}
        FOR UPDATE
      `;
      lockedConnection = peek.connectionId;
    }

    const account = await fetchAccountRecord(tx, tenantId, accountId, {
      lock: true
    });

    if (!account) return null;
    if (!account.connectionId || account.connectionId === lockedConnection) {
      return account;
    }
  }

  throw new Error("channel account connection kept changing while locking it");
}

/**
 * MEDIUM-4 of the #1145 credential-path review: an OAuth account keeps its
 * token on its CONNECTION, not on itself (sql/318), so erasing the account's
 * own `secret_id` left that token alive (decryptable by the app role and the
 * key ring, and usable again, without a new consent, by any account later
 * bound to the same connection). When the account just taken out of service
 * was the last live account on its connection, the connection is revoked too:
 * its access, refresh, pending-code and PKCE ciphertexts are deleted
 * (`revokeConnection`). A connection still serving another live account
 * (pending, connected, degraded or disabled) keeps its grant: revoking it
 * would cut that account off, which is the explicit "revoke connection" act.
 * The caller holds the connection's row lock (`lockAccountWithConnection`).
 */
export async function revokeOrphanedConnection(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  accountId: string,
  connectionId: string | null
): Promise<boolean> {
  if (!connectionId) return false;

  const siblings = (await tx`
    SELECT 1 FROM awcms_channel_accounts
    WHERE tenant_id = ${tenantId} AND connection_id = ${connectionId}
      AND id <> ${accountId} AND deleted_at IS NULL AND status <> 'revoked'
    LIMIT 1
  `) as unknown[];

  if (siblings.length > 0) return false;

  const revoked = await revokeConnection(tx, store, tenantId, connectionId);

  return revoked.outcome === "revoked";
}

export type DisconnectOutcome =
  | {
      outcome: "disconnected";
      account: AccountView;
      credentialErased: boolean;
      connectionRevoked: boolean;
    }
  | { outcome: "not_found" }
  | { outcome: "refused"; code: "ACCOUNT_STATE_INVALID" };

/**
 * Disconnect: the account becomes `revoked`, its OWN credential is erased, its
 * webhook subscriptions are revoked, and every later capability check fails on
 * the status. When it was the last live account on its OAuth connection, that
 * connection is revoked as well and its token ciphertexts deleted
 * (`connectionRevoked`; the #1145 credential-path review, MEDIUM-4). Capability
 * rows are kept as history; they cannot be used again. Idempotent in effect (a
 * second call is `ACCOUNT_STATE_INVALID`).
 */
export async function disconnectAccount(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  actorTenantUserId: string,
  accountId: string
): Promise<DisconnectOutcome> {
  const account = await lockAccountWithConnection(tx, tenantId, accountId);

  if (!account) return { outcome: "not_found" };
  if (account.status === "revoked") {
    return { outcome: "refused", code: "ACCOUNT_STATE_INVALID" };
  }

  await tx`
    UPDATE awcms_channel_accounts
    SET status = 'revoked', status_reason = 'DISCONNECTED', revoked_at = now(),
        connected_at = NULL, updated_by = ${actorTenantUserId},
        updated_at = now(), version = version + 1
    WHERE tenant_id = ${tenantId} AND id = ${accountId}
  `;
  // Revoked AND their app-secret ciphertext erased (Issue #1143 review M-3).
  await revokeAccountWebhookSubscriptions(tx, store, tenantId, accountId);
  await eraseAccountCredential(
    tx,
    store,
    tenantId,
    accountId,
    account.secretId
  );

  const connectionRevoked = await revokeOrphanedConnection(
    tx,
    store,
    tenantId,
    accountId,
    account.connectionId
  );
  const refreshed = await fetchAccountRecord(tx, tenantId, accountId);

  return {
    outcome: "disconnected",
    account: toPublicAccount(refreshed!),
    credentialErased: account.secretId !== null || connectionRevoked,
    connectionRevoked
  };
}

export type DeleteOutcome =
  | { outcome: "deleted"; connectionRevoked: boolean }
  | { outcome: "not_found" }
  | {
      outcome: "refused";
      code: "ACCOUNT_STATE_INVALID" | "HAS_CHILD_ACCOUNTS";
    };

/**
 * Soft delete. Only an account that is not serving traffic can be deleted, and
 * never one that still has live children. A deleted account that was the last
 * live one on its OAuth connection takes the connection's grant with it
 * (`connectionRevoked`), exactly as a disconnect does (MEDIUM-4).
 */
export async function deleteAccount(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  actorTenantUserId: string,
  accountId: string
): Promise<DeleteOutcome> {
  const account = await lockAccountWithConnection(tx, tenantId, accountId);

  if (!account) return { outcome: "not_found" };
  if (account.status === "connected" || account.status === "degraded") {
    return { outcome: "refused", code: "ACCOUNT_STATE_INVALID" };
  }

  const children = (await tx`
    SELECT 1 FROM awcms_channel_accounts
    WHERE tenant_id = ${tenantId} AND parent_account_id = ${accountId}
      AND deleted_at IS NULL
    LIMIT 1
  `) as unknown[];

  if (children.length > 0) {
    return { outcome: "refused", code: "HAS_CHILD_ACCOUNTS" };
  }

  await eraseAccountCredential(
    tx,
    store,
    tenantId,
    accountId,
    account.secretId
  );
  // Revoked AND their app-secret ciphertext erased (Issue #1143 review M-3).
  await revokeAccountWebhookSubscriptions(tx, store, tenantId, accountId);
  await tx`
    UPDATE awcms_channel_accounts
    SET status = 'deleted', deleted_at = now(), deleted_by = ${actorTenantUserId},
        updated_by = ${actorTenantUserId}, updated_at = now(),
        version = version + 1
    WHERE tenant_id = ${tenantId} AND id = ${accountId}
  `;

  const connectionRevoked = await revokeOrphanedConnection(
    tx,
    store,
    tenantId,
    accountId,
    account.connectionId
  );

  return { outcome: "deleted", connectionRevoked };
}

export const CLAIM_RELEASED_REASON_CODE = "CLAIM_RELEASED_BY_PLATFORM";

export type ReleasedChild = {
  accountId: string;
  accountKind: string;
  credentialErased: boolean;
};

export type ReleaseHeldAccountOutcome =
  | {
      outcome: "released";
      accountKind: string;
      credentialErased: boolean;
      /** Live children that held NO claim and were ended with the container (audit M1). */
      children: ReleasedChild[];
    }
  | { outcome: "not_found" }
  | { outcome: "refused"; code: "HAS_CHILD_ACCOUNTS" };

/**
 * The tenant-side half of the platform release action (ADR-0170 option C),
 * run in the HOLDER tenant's own RLS context by the platform route: the account
 * that holds a contested `(provider, external id)` claim is ended with the same
 * steps a tenant's own delete takes (credential ciphertext erased, webhook
 * subscriptions revoked and their secrets erased, soft delete), minus the
 * "not while connected" refusal, which is exactly what a release overrides. The
 * terminal row carries the fixed reason {@link CLAIM_RELEASED_REASON_CODE}, so
 * the tenant sees WHY its account ended. `deleted_by` stays NULL: the operator
 * is not a member of this tenant (ADR-0091).
 *
 * Returns `not_found` when the account is gone or no longer holds the claim (it
 * became `pending` and `verification`-basis, was deleted, ...): there is nothing
 * to release, and the platform route answers the same as for an unknown id.
 * A container whose live child HOLDS a claim is refused (release that child by
 * its own id); children that hold none are ended with it.
 */
export async function releaseHeldAccount(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  accountId: string
): Promise<ReleaseHeldAccountOutcome> {
  const rows = (await tx`
    SELECT account_kind, secret_id, status, claim_basis
    FROM awcms_channel_accounts
    WHERE tenant_id = ${tenantId} AND id = ${accountId} AND deleted_at IS NULL
    FOR UPDATE
  `) as {
    account_kind: string;
    secret_id: string | null;
    status: string;
    claim_basis: string;
  }[];
  const account = rows[0];

  if (
    !account ||
    !(
      account.claim_basis === "registration" ||
      account.status === "connected" ||
      account.status === "degraded"
    )
  ) {
    return { outcome: "not_found" };
  }

  // The children, locked. A child that HOLDS a claim of its own blocks the
  // release (its holder is a different dispute and the operator releases it by
  // its own id). A child that holds none (a `pending` verification-basis row) is
  // invisible to the locator, so it could never be released by itself: it is
  // ended with its container (audit M1), with its own credential erased.
  const children = (await tx`
    SELECT id, account_kind, secret_id, status, claim_basis
    FROM awcms_channel_accounts
    WHERE tenant_id = ${tenantId} AND parent_account_id = ${accountId}
      AND deleted_at IS NULL
    ORDER BY id
    FOR UPDATE
  `) as {
    id: string;
    account_kind: string;
    secret_id: string | null;
    status: string;
    claim_basis: string;
  }[];

  if (
    children.some(
      (child) =>
        child.claim_basis === "registration" ||
        child.status === "connected" ||
        child.status === "degraded"
    )
  ) {
    return { outcome: "refused", code: "HAS_CHILD_ACCOUNTS" };
  }

  const releasedChildren: ReleasedChild[] = [];

  for (const child of children) {
    await endHeldAccount(tx, store, tenantId, child.id, child.secret_id);
    releasedChildren.push({
      accountId: child.id,
      accountKind: child.account_kind,
      credentialErased: child.secret_id !== null
    });
  }

  await endHeldAccount(tx, store, tenantId, accountId, account.secret_id);

  return {
    outcome: "released",
    accountKind: account.account_kind,
    credentialErased: account.secret_id !== null,
    children: releasedChildren
  };
}

/** Credential erased, webhook subscriptions revoked, soft delete with the fixed release reason. */
async function endHeldAccount(
  tx: Bun.SQL,
  store: SecretStorePort,
  tenantId: string,
  accountId: string,
  secretId: string | null
): Promise<void> {
  await eraseAccountCredential(tx, store, tenantId, accountId, secretId);
  await revokeAccountWebhookSubscriptions(tx, store, tenantId, accountId);
  await tx`
    UPDATE awcms_channel_accounts
    SET status = 'deleted', status_reason = ${CLAIM_RELEASED_REASON_CODE},
        deleted_at = now(), connected_at = NULL, updated_at = now(),
        version = version + 1
    WHERE tenant_id = ${tenantId} AND id = ${accountId}
  `;
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

export type AccountHealthView = {
  accountId: string;
  state: ChannelHealthState;
  reasonCode: string | null;
  checkedAt: string;
  tokenExpiresAt: string | null;
  quotaRemaining: number | null;
  quotaLimit: number | null;
};

export async function fetchAccountHealth(
  tx: Bun.SQL,
  tenantId: string,
  accountId: string
): Promise<AccountHealthView | null> {
  const rows = (await tx`
    SELECT account_id, state, reason_code, checked_at, token_expires_at,
           quota_remaining::float8 AS quota_remaining,
           quota_limit::float8 AS quota_limit
    FROM awcms_channel_account_health
    WHERE tenant_id = ${tenantId} AND account_id = ${accountId}
  `) as {
    account_id: string;
    state: ChannelHealthState;
    reason_code: string | null;
    checked_at: Date;
    token_expires_at: Date | null;
    quota_remaining: number | null;
    quota_limit: number | null;
  }[];

  const row = rows[0];

  return row
    ? {
        accountId: row.account_id,
        state: row.state,
        reasonCode: row.reason_code,
        checkedAt: row.checked_at.toISOString(),
        tokenExpiresAt: row.token_expires_at?.toISOString() ?? null,
        quotaRemaining: row.quota_remaining,
        quotaLimit: row.quota_limit
      }
    : null;
}

export type RecordHealthInput = {
  state: ChannelHealthState;
  /** A fixed code (`TOKEN_EXPIRED`), never provider text. */
  reasonCode: string | null;
  tokenExpiresAt?: Date | null;
  quotaRemaining?: number | null;
  quotaLimit?: number | null;
};

export const CLAIM_LOST_REASON_CODE = "ACCOUNT_ALREADY_REGISTERED";

/** The provider named the account itself as the subject of the grant a person bound it to (ADR-0205). */
export const SUBJECT_VERIFIED_REASON_CODE = "SUBJECT_VERIFIED";

export type RecordHealthResult = {
  recorded: boolean;
  /**
   * `lost` (ADR-0170): the report was `ok` for a `verification`-basis account
   * that another tenant had ALREADY verified for the same external id. The
   * account stays `pending`, the health row says `failing` with
   * {@link CLAIM_LOST_REASON_CODE}, and the connector must treat the account as
   * not connected. Whoever reports health maps it to the one answer a refused
   * registration gives (`409 ACCOUNT_ALREADY_REGISTERED`); it never names the
   * other tenant.
   */
  claim?: "lost";
};

/**
 * The unique violation of the global claim index
 * (`awcms_channel_accounts_live_external_key`). Bun.SQL carries the SQLSTATE in
 * `errno`, not `code`. Anything else is not a lost claim and is rethrown.
 */
export function isClaimConflict(error: unknown): boolean {
  const failure = error as { errno?: unknown; constraint?: unknown } | null;

  return (
    String(failure?.errno) === "23505" &&
    (failure?.constraint === undefined ||
      failure.constraint === "awcms_channel_accounts_live_external_key")
  );
}

/**
 * Called by health jobs and dispatch failures of provider connectors, and by ONE
 * route: `attest-device` (Issue #1142), for a device of an UNOFFICIAL provider
 * with no status call a connector could verify with. That is the single
 * recorded exception to "a person cannot assert that an account works"; it is
 * stamped `OPERATOR_ATTESTED` and gated by the attester's own risk
 * acknowledgement and a step-up. Binding an account to a connection (register,
 * `PUT /accounts/{id}/connection`) reports `ok` too, but asserts nothing: the
 * provider named that account as the grant's subject (ADR-0205). Every other
 * route is read-only here. It records the latest health and moves the account between
 * `pending`/`connected`/`degraded`:
 *
 *   ok       pending|degraded -> connected
 *   degraded connected        -> degraded
 *   failing  connected        -> degraded
 *   unknown  no status change
 *
 * `revoked`, `disabled` and `deleted` are NEVER changed by health: a stale
 * success report cannot resurrect an account somebody turned off.
 *
 * ADR-0170: `ok` is also the moment a `verification`-basis account claims its
 * external id globally. If another tenant verified the same id first, the
 * account stays `pending` and the result says `claim: "lost"`.
 */
export async function recordAccountHealth(
  tx: Bun.SQL,
  tenantId: string,
  accountId: string,
  input: RecordHealthInput
): Promise<RecordHealthResult> {
  const account = await fetchAccountRecord(tx, tenantId, accountId);

  if (!account) return { recorded: false };

  let claimLost = false;

  if (input.state === "ok") {
    // First, and inside a savepoint: for a `verification`-basis account the move
    // to `connected` is the moment it claims the external id globally, and the
    // partial unique index (sql/416) is what makes the first of two racing
    // tenants the winner. The loser's statement fails with 23505; the savepoint
    // keeps that from aborting the caller's transaction.
    const trx = tx as Bun.TransactionSQL;

    try {
      await trx.savepoint(async (sp) => {
        await sp`
          UPDATE awcms_channel_accounts
          SET status = 'connected', status_reason = NULL,
              connected_at = COALESCE(connected_at, now()), updated_at = now(),
              version = version + 1
          WHERE tenant_id = ${tenantId} AND id = ${accountId}
            AND status IN ('pending', 'degraded')
        `;
      });
    } catch (error) {
      if (!isClaimConflict(error)) throw error;

      claimLost = true;
    }
  }

  const state = claimLost ? "failing" : input.state;
  const reasonCode = claimLost ? CLAIM_LOST_REASON_CODE : input.reasonCode;

  await tx`
    INSERT INTO awcms_channel_account_health
      (tenant_id, account_id, state, reason_code, checked_at,
       token_expires_at, quota_remaining, quota_limit)
    VALUES (${tenantId}, ${accountId}, ${state}, ${reasonCode},
            now(), ${claimLost ? null : (input.tokenExpiresAt ?? null)},
            ${claimLost ? null : (input.quotaRemaining ?? null)},
            ${claimLost ? null : (input.quotaLimit ?? null)})
    ON CONFLICT (tenant_id, account_id) DO UPDATE
    SET state = EXCLUDED.state, reason_code = EXCLUDED.reason_code,
        checked_at = EXCLUDED.checked_at,
        token_expires_at = EXCLUDED.token_expires_at,
        quota_remaining = EXCLUDED.quota_remaining,
        quota_limit = EXCLUDED.quota_limit, updated_at = now()
  `;

  // The account row itself is NOT touched on a lost claim: it stays `pending`
  // exactly as it was. The health row carries the reason (the connector roles
  // that report health may write a pending account's health but, by their
  // RESTRICTIVE policies, never another status or reason onto the account).
  if (claimLost) return { recorded: true, claim: "lost" };

  if (input.state === "degraded" || input.state === "failing") {
    await tx`
      UPDATE awcms_channel_accounts
      SET status = 'degraded', status_reason = ${input.reasonCode},
          updated_at = now(), version = version + 1
      WHERE tenant_id = ${tenantId} AND id = ${accountId}
        AND status = 'connected'
    `;
  }

  return { recorded: true };
}

// ---------------------------------------------------------------------------
// Assignments
// ---------------------------------------------------------------------------

export type AssignmentView = {
  id: string;
  accountId: string;
  tenantUserId: string;
  kind: ChannelAssignmentKind;
  createdAt: string;
};

type AssignmentRow = {
  id: string;
  account_id: string;
  tenant_user_id: string;
  kind: ChannelAssignmentKind;
  created_at: Date;
};

function toAssignment(row: AssignmentRow): AssignmentView {
  return {
    id: row.id,
    accountId: row.account_id,
    tenantUserId: row.tenant_user_id,
    kind: row.kind,
    createdAt: row.created_at.toISOString()
  };
}

export type ListAssignmentsResult =
  | { ok: true; items: AssignmentView[]; nextCursor: string | null }
  | { ok: false; code: "INVALID_CURSOR" };

/** Oldest first, keyset-paginated (#1215 N3: was `LIMIT 200` with no way past it). */
export async function listAssignments(
  tx: Bun.SQL,
  tenantId: string,
  accountId: string,
  query: { limit: number; cursor: string | null }
): Promise<ListAssignmentsResult> {
  const cursor = query.cursor ? decodeKeysetCursor(query.cursor) : null;

  if (query.cursor && !cursor) return { ok: false, code: "INVALID_CURSOR" };

  const rows = (await tx`
    SELECT id, account_id, tenant_user_id, kind, created_at,
           ${tx.unsafe(keysetCursorCreatedAtSql())} AS created_at_cursor
    FROM awcms_channel_account_assignments
    WHERE tenant_id = ${tenantId} AND account_id = ${accountId}
      AND (${cursor?.createdAt ?? null}::timestamptz IS NULL
           OR (created_at, id) >
              (${cursor?.createdAt ?? null}::timestamptz, ${cursor?.id ?? null}::uuid))
    ORDER BY created_at, id
    LIMIT ${query.limit + 1}
  `) as (AssignmentRow & { created_at_cursor: string })[];
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];

  return {
    ok: true,
    items: page.map(toAssignment),
    nextCursor:
      rows.length > query.limit && last
        ? encodeKeysetCursor(last.created_at_cursor, last.id)
        : null
  };
}

export type AssignOutcome =
  | { outcome: "assigned"; assignment: AssignmentView }
  | { outcome: "refused"; code: "USER_NOT_FOUND" | "LAST_OWNER" };

/**
 * Takes the account row lock and returns its mode (`null` when the account is
 * not live). Every writer of assignments goes through it first, so "is this the
 * last owner?" is decided with the other owners' writers held off: two
 * concurrent removals of two owners cannot each see the other remain. The
 * database guards (sql/399) are the second wall.
 */
async function lockAccountMode(
  tx: Bun.SQL,
  tenantId: string,
  accountId: string
): Promise<ChannelAccessMode | null> {
  const rows = (await tx`
    SELECT access_mode FROM awcms_channel_accounts
    WHERE tenant_id = ${tenantId} AND id = ${accountId} AND deleted_at IS NULL
    FOR UPDATE
  `) as { access_mode: ChannelAccessMode }[];

  return rows.length === 0 ? null : rows[0]!.access_mode;
}

/**
 * The owner rows are SHARE-locked (not only read): a data-subject erasure
 * deletes assignments without taking the account lock, and the lock makes it
 * wait for this transaction, so it sees the state this decision produced (and
 * its orphan-audit trigger fires) instead of both sides counting an owner that
 * the other is about to remove (sql/398, sql/399).
 */
async function otherOwnerExists(
  tx: Bun.SQL,
  tenantId: string,
  accountId: string,
  exceptTenantUserId: string
): Promise<boolean> {
  const rows = (await tx`
    SELECT 1 FROM awcms_channel_account_assignments
    WHERE tenant_id = ${tenantId} AND account_id = ${accountId}
      AND kind = 'owner' AND tenant_user_id <> ${exceptTenantUserId}
    FOR SHARE
  `) as unknown[];

  return rows.length > 0;
}

/**
 * Upserts one assignee. The user must belong to THIS tenant (composite FK + this
 * check gives a clean refusal instead of a constraint error). Demoting the last
 * owner of an `assigned` account is refused (#1215 M-c).
 */
export async function assignAccount(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  accountId: string,
  input: AssignmentInput
): Promise<AssignOutcome> {
  const user = (await tx`
    SELECT 1 FROM awcms_tenant_users
    WHERE tenant_id = ${tenantId} AND id = ${input.tenantUserId}
  `) as unknown[];

  if (user.length === 0) return { outcome: "refused", code: "USER_NOT_FOUND" };

  if (input.kind !== "owner") {
    const mode = await lockAccountMode(tx, tenantId, accountId);
    const current = (await tx`
      SELECT kind FROM awcms_channel_account_assignments
      WHERE tenant_id = ${tenantId} AND account_id = ${accountId}
        AND tenant_user_id = ${input.tenantUserId}
    `) as { kind: ChannelAssignmentKind }[];

    if (
      mode === "assigned" &&
      current[0]?.kind === "owner" &&
      !(await otherOwnerExists(tx, tenantId, accountId, input.tenantUserId))
    ) {
      return { outcome: "refused", code: "LAST_OWNER" };
    }
  }

  const rows = (await tx`
    INSERT INTO awcms_channel_account_assignments
      (tenant_id, account_id, tenant_user_id, kind, created_by)
    VALUES (${tenantId}, ${accountId}, ${input.tenantUserId}, ${input.kind},
            ${actorTenantUserId})
    ON CONFLICT (tenant_id, account_id, tenant_user_id) DO UPDATE
    SET kind = EXCLUDED.kind
    RETURNING id, account_id, tenant_user_id, kind, created_at
  `) as AssignmentRow[];

  return { outcome: "assigned", assignment: toAssignment(rows[0]!) };
}

export type UnassignOutcome = "removed" | "not_found" | "last_owner";

/**
 * Removes one assignee. Removing the LAST OWNER of an `assigned` account is
 * refused (#1215 M-c): the account would be left with nobody who answers for it.
 * (An erasure of the person is not this path: it must always complete, and the
 * database leaves an audit row when it orphans an account, sql/399.)
 */
export async function unassignAccount(
  tx: Bun.SQL,
  tenantId: string,
  accountId: string,
  assignmentId: string
): Promise<UnassignOutcome> {
  const mode = await lockAccountMode(tx, tenantId, accountId);
  const target = (await tx`
    SELECT kind, tenant_user_id FROM awcms_channel_account_assignments
    WHERE tenant_id = ${tenantId} AND account_id = ${accountId}
      AND id = ${assignmentId}
  `) as { kind: ChannelAssignmentKind; tenant_user_id: string }[];

  if (target.length === 0) return "not_found";

  if (
    mode === "assigned" &&
    target[0]!.kind === "owner" &&
    !(await otherOwnerExists(
      tx,
      tenantId,
      accountId,
      target[0]!.tenant_user_id
    ))
  ) {
    return "last_owner";
  }

  const rows = (await tx`
    DELETE FROM awcms_channel_account_assignments
    WHERE tenant_id = ${tenantId} AND account_id = ${accountId}
      AND id = ${assignmentId}
    RETURNING id
  `) as unknown[];

  return rows.length > 0 ? "removed" : "not_found";
}

export type SetAccessModeOutcome =
  | { outcome: "set"; accessMode: ChannelAccessMode; changed: boolean }
  | { outcome: "refused"; code: "OWNER_REQUIRED" | "NOT_FOUND" };

/**
 * Sets the account's access mode (#1215 M-c). Switching to `assigned` needs an
 * owner to exist, so the switch cannot create an account only an administrator
 * can reach; the database refuses it too (sql/398). Idempotent: setting the
 * mode it already has changes nothing and reports `changed: false`.
 */
export async function setAccountAccessMode(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  accountId: string,
  input: AccessModeInput
): Promise<SetAccessModeOutcome> {
  const current = await lockAccountMode(tx, tenantId, accountId);

  if (current === null) return { outcome: "refused", code: "NOT_FOUND" };

  if (current === input.mode) {
    return { outcome: "set", accessMode: current, changed: false };
  }

  if (input.mode === "assigned") {
    const owners = (await tx`
      SELECT 1 FROM awcms_channel_account_assignments
      WHERE tenant_id = ${tenantId} AND account_id = ${accountId}
        AND kind = 'owner'
      FOR SHARE
    `) as unknown[];

    if (owners.length === 0) {
      return { outcome: "refused", code: "OWNER_REQUIRED" };
    }
  }

  await tx`
    UPDATE awcms_channel_accounts
    SET access_mode = ${input.mode}, updated_by = ${actorTenantUserId},
        updated_at = now(), version = version + 1
    WHERE tenant_id = ${tenantId} AND id = ${accountId} AND deleted_at IS NULL
  `;

  return { outcome: "set", accessMode: input.mode, changed: true };
}
