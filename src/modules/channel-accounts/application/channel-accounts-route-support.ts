/**
 * Shared plumbing for the `/api/v1/channel-accounts/*` route files (Issue #1140):
 * the deployment switch, body parsing, `Idempotency-Key` handling, and the
 * per-account access check. Kept here so the route files stay thin and cannot
 * drift into different spellings of the same refusal.
 */
import { fail, jsonResponse } from "../../_shared/api-response";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../_shared/idempotency";
import type { TenantRouteHandlerContext } from "../../_shared/tenant-route";
import { resolveChannelSecretsRing } from "../domain/channel-accounts-config";
import { resolveClientIp } from "../../../lib/security/rate-limit";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../lib/security/request-body-limit";
import { authorizeInTransaction } from "../../identity-access/application/access-guard";
import { getMfaStatus } from "../../identity-access/application/mfa";
import {
  requireStepUp,
  resolveSessionAssurance
} from "../../identity-access/application/mfa-session-assurance";
import { holdsTenantWidePermissionKey } from "../../identity-access/application/auth-context";
import {
  queryCallerScopeConfined,
  queryHeldScopeCandidates
} from "../../identity-access/application/business-scope-confinement";
import {
  createAuthorizationReadCache,
  type AuthorizationReadCache
} from "../../identity-access/application/authorization-read-cache";
import type { ConnectionView, OAuthActor } from "./connection-directory";
import { officeScopeHierarchyPortAdapter } from "../../tenant-admin/application/office-scope-hierarchy-port-adapter";
import type { AccessRequest } from "../../identity-access/domain/access-control";
import {
  CHANNEL_ACCOUNTS_GUARDS,
  CHANNEL_ACCOUNTS_MODULE_KEY,
  isChannelAccountsEnabled,
  type ChannelAssignmentKind
} from "../domain/channel-accounts-constants";
import { isUuid, type Validated } from "../domain/channel-accounts-validation";
import {
  fetchAccountRecord,
  isAccountVisibleTo,
  listConnectionAccountBindings,
  type AccountRecord
} from "./account-directory";

/** The deployment switch. Checked AFTER authorization so an unauthorized caller learns nothing about it. */
export function disabledResponse(): Response | null {
  return isChannelAccountsEnabled()
    ? null
    : fail(
        503,
        "CHANNEL_ACCOUNTS_DISABLED",
        "Channel accounts are not enabled for this deployment."
      );
}

/**
 * After authorization, before any work: the deployment switch, and a refusal of
 * a machine credential. The control plane is operated by accountable people:
 * assignments, step-up and idempotency records are all filed per person, and the
 * authorised context does not carry a credential's own id.
 */
export function commonRefusal(auth: {
  context: { viaMachineCredential?: boolean };
}): Response | null {
  const disabled = disabledResponse();

  if (disabled) return disabled;

  if (auth.context.viaMachineCredential === true) {
    return fail(
      403,
      "INTERACTIVE_SESSION_REQUIRED",
      "This action needs a signed-in person; a machine credential cannot do it."
    );
  }

  return null;
}

/**
 * Fail closed BEFORE any work when a route would have to store a credential and
 * the key ring is not a valid ring: no plaintext fallback, no half-written grant.
 */
export function secretStoreUnavailable(): Response | null {
  return resolveChannelSecretsRing().ok
    ? null
    : fail(
        503,
        "SECRET_STORE_UNAVAILABLE",
        "Credentials cannot be stored on this deployment."
      );
}

export function readIdempotencyKey(request: Request): string | Response {
  const key = request.headers.get("idempotency-key");

  if (!key || key.length > 255) {
    return fail(
      400,
      "IDEMPOTENCY_REQUIRED",
      "Idempotency-Key header is required (at most 255 characters)."
    );
  }

  return key;
}

/** Parses + validates a JSON body, answering the right 4xx without touching the database. Error text never echoes the value. */
export async function readValidatedBody<T>(
  request: Request,
  validate: (raw: unknown) => Validated<T>
): Promise<T | Response> {
  const bodyRead = await readJsonBody(request);

  if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

  if (bodyRead.malformed) {
    return fail(400, "VALIDATION_ERROR", "Request body must be valid JSON.");
  }

  const validation = validate(bodyRead.value);

  if (!validation.valid) {
    return fail(
      400,
      "VALIDATION_ERROR",
      "Request is invalid.",
      {},
      validation.errors
    );
  }

  return validation.value;
}

/**
 * One audit row. `attributes` carries ids, fixed codes and counts ONLY: never a
 * credential, a token, a provider message or an external identifier, so the audit
 * log (read by more people than the screen) cannot become a second copy of them.
 * `recordAuditEvent` redacts defensively on top of this.
 */
export async function auditChannelAccounts(
  context: {
    tx: Bun.SQL;
    tenantId: string;
    auth: { context: { tenantUserId: string } };
    locals: { correlationId?: string };
  },
  input: {
    action: string;
    resourceType: string;
    resourceId: string | null;
    severity: "info" | "warning";
    message: string;
    attributes?: Record<string, unknown>;
  }
): Promise<void> {
  await recordAuditEvent(context.tx, {
    tenantId: context.tenantId,
    actorTenantUserId: context.auth.context.tenantUserId,
    moduleKey: CHANNEL_ACCOUNTS_MODULE_KEY,
    action: input.action,
    resourceType: input.resourceType,
    ...(input.resourceId ? { resourceId: input.resourceId } : {}),
    severity: input.severity,
    message: input.message,
    ...(input.attributes ? { attributes: input.attributes } : {}),
    ...(context.locals.correlationId
      ? { correlationId: context.locals.correlationId }
      : {})
  });
}

/**
 * Conditional step-up (ADR-0141 section 4), the same rule as the credential
 * route: a person who HAS an MFA factor must present a fresh step-up; a person
 * with none is not locked out (no enrolment is imposed by this check). Used by
 * the acts that put an unofficial provider into service: acknowledging its risk
 * and attesting a device (Issue #1142, audit M4); and by registering an
 * account, disconnecting it (disconnect, delete, connection revoke) and changing
 * its status to `disabled` or `pending` (Issue #1154, owner decision
 * 2027-01-02). Revoking a risk acknowledgement, which degrades accounts, does
 * not use it. Returns the refusal to send, or `null` to go on.
 */
export async function requireConditionalStepUp(
  context: Pick<
    TenantRouteHandlerContext<unknown>,
    "tx" | "tenantId" | "tokenHash" | "auth" | "now"
  >
): Promise<Response | null> {
  const mfa = await getMfaStatus(
    context.tx,
    context.tenantId,
    context.auth.context.identityId
  );

  if (!mfa.enabled) return null;

  const stepUp = await requireStepUp(
    context.tx,
    context.tenantId,
    context.tokenHash,
    context.now
  );

  return stepUp.ok ? null : stepUp.denied;
}

/**
 * Who runs an authorization: the person and the id of THIS session (ADR-0205).
 * The guard has already accepted the session; one that ended since answers as
 * the guard would.
 */
export async function oauthActorOf(
  context: Pick<
    TenantRouteHandlerContext<unknown>,
    "tx" | "tenantId" | "tokenHash" | "auth" | "now"
  >
): Promise<OAuthActor | Response> {
  const session = await resolveSessionAssurance(
    context.tx,
    context.tenantId,
    context.tokenHash,
    context.now
  );

  return session
    ? {
        tenantUserId: context.auth.context.tenantUserId,
        sessionId: session.sessionId
      }
    : fail(401, "AUTH_REQUIRED", "Session is invalid or expired.");
}

export function asUuid(value: string | undefined | null): string | null {
  return isUuid(value) ? value.toLowerCase() : null;
}

export function badId(field = "id"): Response {
  return fail(400, "VALIDATION_ERROR", `${field} must be a UUID.`);
}

/** One uniform answer for "no such account" and "not yours": an account id must not be enumerable (IDOR). */
export function accountNotFound(): Response {
  return fail(404, "RESOURCE_NOT_FOUND", "Channel account not found.");
}

/**
 * Runs `produce` at most once per `(scope, Idempotency-Key, acting user)`:
 * same key + same request -> the STORED response; same key + different request
 * -> `409 IDEMPOTENCY_CONFLICT`; unseen key -> `produce()`, and a SUCCESS is
 * stored. Refusals are not stored: the caller fixes something and retries. The
 * stored response is built from the already-redacted view, so it can never
 * contain a credential.
 */
export async function runIdempotent(
  tx: Bun.SQL,
  tenantId: string,
  scope: string,
  idempotencyKey: string,
  actorTenantUserId: string,
  requestPayload: unknown,
  produce: () => Promise<
    | {
        status: number;
        body: unknown;
        /**
         * Issue #1143. Data for the FIRST caller only, never stored: a callback
         * token is shown once, so a replay answers the stored body without it
         * and with `revealed: false` (the `website_engagement` source pattern).
         * Only meaningful when `body` is an object.
         */
        reveal?: Record<string, unknown>;
      }
    | Response
  >
): Promise<Response> {
  // The credential is part of `requestPayload` for the write endpoint; the hash
  // is a KEYED HMAC (`computeRequestHash`), so it is not recoverable from the table.
  const requestHash = computeRequestHash({
    actor: actorTenantUserId,
    request: requestPayload
  });
  const existing = await findIdempotencyRecord(
    tx,
    tenantId,
    scope,
    idempotencyKey,
    userIdempotencyActor(actorTenantUserId)
  );

  if (existing) {
    if (existing.requestHash !== requestHash) {
      return fail(
        409,
        "IDEMPOTENCY_CONFLICT",
        "Idempotency-Key was already used with a different request."
      );
    }

    return jsonResponse(existing.responseBody, {
      status: existing.responseStatus
    });
  }

  const produced = await produce();

  if (produced instanceof Response) return produced;

  const body = {
    success: true as const,
    data: produced.reveal
      ? { ...(produced.body as Record<string, unknown>), revealed: false }
      : produced.body,
    meta: {}
  };

  await saveIdempotencyRecord(
    tx,
    tenantId,
    scope,
    idempotencyKey,
    userIdempotencyActor(actorTenantUserId),
    requestHash,
    produced.status,
    body
  );

  if (produced.reveal) {
    return jsonResponse(
      {
        success: true as const,
        data: {
          ...(produced.body as Record<string, unknown>),
          ...produced.reveal,
          revealed: true
        },
        meta: {}
      },
      { status: produced.status }
    );
  }

  return jsonResponse(body, { status: produced.status });
}

type AccountRouteContext = Pick<
  TenantRouteHandlerContext<unknown>,
  "tx" | "tenantId" | "tokenHash" | "auth" | "now" | "request" | "clientAddress"
>;

/**
 * One memo per request: the decisions below are asked several times while one
 * request is served (every account of a list, every connection), and nothing
 * they depend on changes inside a request. Keyed by the `Request` object so it
 * dies with it and can never leak a decision to another caller.
 */
const decisionMemo = new WeakMap<Request, Map<string, Promise<boolean>>>();

function memoised(
  context: AccountRouteContext,
  key: string,
  decide: () => Promise<boolean>
): Promise<boolean> {
  let memo = decisionMemo.get(context.request);

  if (!memo) {
    memo = new Map();
    decisionMemo.set(context.request, memo);
  }

  let pending = memo.get(key);

  if (!pending) {
    pending = decide();
    memo.set(key, pending);
  }

  return pending;
}

/**
 * One authorization read cache per request (ADR-0148 audit M3): every decision
 * below re-reads the same principal-scoped inputs (session, grants, scope facts,
 * policies), and a list asks several decisions in one request. Keyed by the
 * `Request` so it dies with it; it memoises reads, never a decision.
 */
const readCaches = new WeakMap<Request, AuthorizationReadCache>();

function readCacheFor(context: AccountRouteContext): AuthorizationReadCache {
  let cache = readCaches.get(context.request);

  if (!cache) {
    cache = createAuthorizationReadCache();
    readCaches.set(context.request, cache);
  }

  return cache;
}

/**
 * Whether the caller may see EVERY account regardless of assignments: the
 * holder of `assignments.assign`, decided by the access CHOKEPOINT (so an ABAC
 * deny policy on that action closes the bypass), not read from the raw role
 * grants (ADR-0148 audit M-a).
 *
 * The key must come from a TENANT-WIDE grant (`scope_type = 'tenant'`, ADR-0080,
 * #1215 LOW-1). ADR-0080 keeps a scoped grant's keys tenant-level at the
 * chokepoint, so the chokepoint alone would let a grant that was confined to one
 * office act as the administrator of every office. Today the grant writer only
 * writes `tenant`, so this closes nothing exploitable yet; it is the binding
 * requirement for the PR that adds a scoped-grant writer
 * (`tests/integration/channel-accounts-api.integration.test.ts`, LOW-1).
 */
export function canSeeAllAccounts(
  context: AccountRouteContext
): Promise<boolean> {
  return memoised(context, "manage-assignments", async () => {
    const decision = await authorizeInTransaction(
      context.tx,
      context.tenantId,
      context.tokenHash,
      context.now,
      {
        ...CHANNEL_ACCOUNTS_GUARDS.manageAssignments,
        resourceType: "channel_account"
      },
      {
        clientIp: resolveClientIp(context.request, context.clientAddress),
        readCache: readCacheFor(context)
      }
    );

    if (!decision.allowed) return false;

    const { manageAssignments } = CHANNEL_ACCOUNTS_GUARDS;

    return holdsTenantWidePermissionKey(
      context.tx,
      context.tenantId,
      context.auth.context.tenantUserId,
      `${manageAssignments.moduleKey}.${manageAssignments.activityCode}.${manageAssignments.action}`
    );
  });
}

/**
 * The scope resolver the business-scope check consults. Without a port the
 * chokepoint resolves NO facts and denies every scoped request, so a scoped
 * account would be unreachable by anyone; this is the composition root's wiring
 * (ADR-0011, ADR-0060), the same adapter the business-scope assignment API uses.
 */
const HIERARCHY_PORT = officeScopeHierarchyPortAdapter;

type ScopeRef = { type: string; id: string };
type AccountGuard = Pick<
  AccessRequest,
  "moduleKey" | "activityCode" | "action"
>;

/**
 * Whether the caller ALSO holds `guard`, decided through the same chokepoint
 * (and written to the decision log like every guard). For an action whose
 * effect reaches another surface's authority: a signed Meta webhook
 * subscription can change WABA-level template approvals and restrictions, so
 * creating one also needs those permissions (Issue #1143 review M-1).
 */
export async function callerAlsoHolds(
  context: AccountRouteContext,
  guard: AccountGuard,
  resourceType: string
): Promise<boolean> {
  const decision = await authorizeInTransaction(
    context.tx,
    context.tenantId,
    context.tokenHash,
    context.now,
    { ...guard, resourceType },
    {
      clientIp: resolveClientIp(context.request, context.clientAddress),
      readCache: readCacheFor(context)
    }
  );

  return decision.allowed;
}

/**
 * Whether the caller holds `scope`, re-evaluated through the SAME chokepoint
 * with the route's own guard, so a deny policy and the decision log both apply.
 *
 * The question is "does the caller hold this SCOPE", so it is decided per scope
 * and carries NO resource id: with the id in the memo key a list wrote one
 * decision-log row per connection or account (ADR-0148 audit M3). A resource
 * TYPE is kept so a policy can still tell the questions apart.
 */
export function scopeCoveredFor(
  context: AccountRouteContext,
  guard: AccountGuard,
  scope: ScopeRef,
  resource: { type: string } = { type: "channel_account" },
  options: { recordDecision?: boolean } = {}
): Promise<boolean> {
  const quiet = options.recordDecision === false ? ":quiet" : "";

  return memoised(
    context,
    `scope:${guard.activityCode}.${guard.action}:${scope.type}:${scope.id}:${resource.type}${quiet}`,
    () => decideScope(context, guard, scope, resource, options)
  );
}

async function decideScope(
  context: AccountRouteContext,
  guard: AccountGuard,
  scope: ScopeRef,
  resource: { type: string },
  options: { recordDecision?: boolean } = {}
): Promise<boolean> {
  const decision = await authorizeInTransaction(
    context.tx,
    context.tenantId,
    context.tokenHash,
    context.now,
    {
      ...guard,
      resourceType: resource.type,
      resourceAttributes: {
        requiredScopeType: scope.type,
        requiredScopeId: scope.id
      }
    },
    {
      clientIp: resolveClientIp(context.request, context.clientAddress),
      hierarchyPort: HIERARCHY_PORT,
      readCache: readCacheFor(context),
      ...(options.recordDecision === false ? { recordDecision: false } : {})
    }
  );

  return decision.allowed;
}

/**
 * A caller whose access is CONFINED to business scopes (holds at least one
 * active, non-tenant-wide scope assignment that has not ENDED). Such a caller
 * must name a scope they hold when creating an account: "no scope" means
 * tenant-wide, and a confined operator is not allowed to mint a tenant-wide
 * account that escapes the confinement they were given (ADR-0148 review M3).
 *
 * An assignment that has not STARTED yet confines too (Issue #1171, fail-closed).
 * Every caller of this answer reads `true` as "show / allow less", so the
 * uncertain side must be `true`. `effective_from` is stamped by the database
 * (microseconds, its own clock) and compared here with the request's
 * `new Date()` (milliseconds, truncated, the application host's clock): a
 * request made within a millisecond of the grant — or on a host whose clock
 * runs behind the database's — judged a just-granted confinement "not yet in
 * force" and treated the caller as tenant-wide, showing them every brand's rows
 * of a tenant-wide sender. A deliberately future-dated confinement is the same
 * question asked earlier: until it starts the caller holds no scope that COVERS
 * anything (`coveredScopesFor` still decides coverage at the chokepoint, which
 * honours `effective_from`), so they see the rows of no brand rather than of
 * every brand.
 */
export function callerIsScopeConfined(
  context: AccountRouteContext
): Promise<boolean> {
  return memoised(context, "confined", () => queryScopeConfined(context));
}

async function queryScopeConfined(
  context: AccountRouteContext
): Promise<boolean> {
  return queryCallerScopeConfined(
    context.tx,
    context.tenantId,
    context.auth.context.tenantUserId,
    context.now
  );
}

/**
 * The business scopes a scope-confined caller holds for `guard`, as concrete
 * `(type, id)` pairs a query can filter on (Issue #1171 audit M-1).
 *
 * Candidates are the caller's own active, non-tenant assignments plus their
 * descendants through the same hierarchy port the chokepoint uses; each
 * candidate is then decided by `scopeCoveredFor` (the chokepoint), so an ABAC
 * deny or an expired assignment removes it exactly as it would for a single
 * request. Bounded and fail-closed: a truncated candidate list hides rows, it
 * never shows more. Memoised per `context.request`, like every decision here.
 *
 * `options.recordDecision: false` decides each candidate WITHOUT appending a
 * decision-log row (audit M-1): a timer-driven caller (the inbox stream, one
 * call per tick) would otherwise write 1 + N rows per tick. The decisions are
 * identical; the primary decision of the caller still logs.
 */
export function coveredScopesFor(
  context: AccountRouteContext,
  guard: AccountGuard,
  options: { recordDecision?: boolean } = {}
): Promise<ScopeRef[]> {
  const memoKey = `covered:${guard.moduleKey}.${guard.activityCode}.${guard.action}${options.recordDecision === false ? ":quiet" : ""}`;
  let memo = coveredScopesMemo.get(context.request);

  if (!memo) {
    memo = new Map();
    coveredScopesMemo.set(context.request, memo);
  }

  let pending = memo.get(memoKey);

  if (!pending) {
    pending = decideCoveredScopes(context, guard, options);
    memo.set(memoKey, pending);
  }

  return pending;
}

const coveredScopesMemo = new WeakMap<
  Request,
  Map<string, Promise<ScopeRef[]>>
>();

async function decideCoveredScopes(
  context: AccountRouteContext,
  guard: AccountGuard,
  options: { recordDecision?: boolean }
): Promise<ScopeRef[]> {
  // The candidates are the shared question (`identity_access`, ADR-0181
  // section 2): held assignments plus their descendants, bounded.
  const candidates = await queryHeldScopeCandidates(
    context.tx,
    context.tenantId,
    context.auth.context.tenantUserId,
    context.now,
    HIERARCHY_PORT
  );

  const covered: ScopeRef[] = [];

  for (const candidate of candidates) {
    if (
      await scopeCoveredFor(
        context,
        guard,
        candidate,
        { type: "channel_account" },
        options
      )
    )
      covered.push(candidate);
  }

  return covered;
}

/**
 * The business scope a CLIENT asks an account to carry is not a fact: it is
 * authorised as the required scope (the caller must hold it), and it must
 * resolve to a real scope of THIS tenant. Absent = tenant-wide, which a
 * scope-confined caller may not create. Returns the refusal, or null to go on.
 */
export async function authorizeRequestedScope(
  context: AccountRouteContext,
  guard: AccountGuard,
  scope: ScopeRef | null
): Promise<Response | null> {
  const denied = () => fail(403, "ACCESS_DENIED", "Access denied.");

  if (!scope) {
    return (await callerIsScopeConfined(context)) ? denied() : null;
  }

  if (!(await scopeCoveredFor(context, guard, scope))) return denied();

  const resolution = await HIERARCHY_PORT.resolveScope(
    context.tx,
    context.tenantId,
    scope.type,
    scope.id
  );

  return resolution.resolved
    ? null
    : fail(
        422,
        "SCOPE_UNRESOLVED",
        "The business scope does not exist in this tenant."
      );
}

/**
 * How many of each connection's accounts the caller may act on (assignment of at
 * least `minimumKind` AND the business scope), so a connection is never wider
 * than the accounts behind it: `revoke` needs ALL of them, a list needs ANY.
 * A connection with no accounts has no entry.
 */
export async function connectionAccountAccess(
  context: AccountRouteContext,
  guard: AccountGuard,
  minimumKind: ChannelAssignmentKind,
  filter: { connectionId: string | null; connectionIds?: readonly string[] },
  options: { recordDecision?: boolean } = {}
): Promise<Map<string, { accounts: number; allowed: number }>> {
  const bindings = await listConnectionAccountBindings(
    context.tx,
    context.tenantId,
    {
      tenantUserId: context.auth.context.tenantUserId,
      bypass: await canSeeAllAccounts(context)
    },
    minimumKind,
    filter
  );
  const decided = new Map<string, boolean>();
  const result = new Map<string, { accounts: number; allowed: number }>();

  for (const binding of bindings) {
    let ok = binding.assignable;

    if (ok && binding.businessScope) {
      const key = `${binding.businessScope.type}:${binding.businessScope.id}`;
      let covered = decided.get(key);

      if (covered === undefined) {
        covered = await scopeCoveredFor(
          context,
          guard,
          binding.businessScope,
          undefined,
          options
        );
        decided.set(key, covered);
      }

      ok = covered;
    }

    const entry = result.get(binding.connectionId) ?? {
      accounts: 0,
      allowed: 0
    };

    entry.accounts += 1;
    if (ok) entry.allowed += 1;
    result.set(binding.connectionId, entry);
  }

  return result;
}

/**
 * Break-glass authority over a connection: the people who can ALWAYS see and
 * revoke it, whatever the assignments on the accounts bound to it, so no account
 * can be used to veto a revocation (ADR-0148 audit H1):
 *
 *   - whoever holds the connection's business scope (a scoped connection);
 *   - the tenant administrator: the holder of `assignments.assign`, a
 *     tenant-level permission decided by the chokepoint. Holding a business
 *     scope does NOT take it away (audit M1: the old "scope-confined" test made
 *     an owner who was given one scope lose authority over every other
 *     connection). A holder of `accounts.revoke` alone is NOT enough: that
 *     would let them disconnect accounts they may not even see (review M1).
 */
export async function connectionBreakGlass(
  context: AccountRouteContext,
  guard: AccountGuard,
  connection: ConnectionView,
  options: { recordDecision?: boolean } = {}
): Promise<boolean> {
  // The tenant-level question first (#1215 LOW-3): it is ONE memoised decision
  // per request, and when it is "yes" the per-scope questions are never asked,
  // so an administrator listing connections of many scopes writes no scope rows.
  // Asking the scope first made every distinct scope a decision-log row, and a
  // deny row for each scope the caller did not hold, before the answer that
  // settles the matter anyway.
  if (await canSeeAllAccounts(context)) return true;

  return connection.businessScope
    ? scopeCoveredFor(
        context,
        guard,
        connection.businessScope,
        { type: "channel_connection" },
        options
      )
    : false;
}

/**
 * Whether the caller started this connection AND that still means something
 * (#1215 L5). Having started a connection is authority over a TENANT-WIDE one
 * only. A SCOPED connection answers to the business scope it was started for
 * (`connectionBreakGlass`, `scopeCoveredFor`), and a creator whose scope was
 * withdrawn since must not keep seeing, binding to or revoking it on the
 * strength of the old act: the stamp says who clicked, not who may still hold
 * the scope. Before this, listing, revoking an empty connection and the
 * tenant-wide bind rule honoured the stamp while binding to a scoped
 * connection already required the scope, so one connection had two answers.
 */
const isCreator = (context: AccountRouteContext, connection: ConnectionView) =>
  connection.businessScope === null &&
  connection.connectedBy === context.auth.context.tenantUserId;

/** Keeps the connections the caller may see: break-glass, the creator, or at least one visible account. */
export async function filterVisibleConnections(
  context: AccountRouteContext,
  guard: AccountGuard,
  connections: ConnectionView[]
): Promise<ConnectionView[]> {
  if (connections.length === 0) return [];

  const access = await connectionAccountAccess(context, guard, "viewer", {
    connectionId: null,
    connectionIds: connections.map((connection) => connection.id)
  });
  const visible: ConnectionView[] = [];

  for (const connection of connections) {
    const entry = access.get(connection.id);

    if (
      (entry && entry.allowed > 0) ||
      isCreator(context, connection) ||
      (await connectionBreakGlass(context, guard, connection))
    ) {
      visible.push(connection);
    }
  }

  return visible;
}

/**
 * Whether the caller may revoke `connection` (already locked by the caller, so
 * the decision cannot race a concurrent change): break-glass always; otherwise
 * `owner` authority over EVERY account bound to it; a connection with no
 * account yet belongs to whoever started it.
 */
export async function mayRevokeConnection(
  context: AccountRouteContext,
  guard: AccountGuard,
  connection: ConnectionView
): Promise<boolean> {
  if (await connectionBreakGlass(context, guard, connection)) return true;

  const entry = (
    await connectionAccountAccess(context, guard, "owner", {
      connectionId: connection.id
    })
  ).get(connection.id);

  return entry
    ? entry.allowed === entry.accounts
    : isCreator(context, connection);
}

/**
 * Binding an account to an existing connection lends it that connection's
 * token, so it is an act on the connection: the caller must hold the
 * connection's business scope, or (for a tenant-wide connection) be its creator
 * or an unconfined caller, AND must have `owner` authority over every account
 * already bound. Only the tenant administrator (`assignments.assign`) skips the
 * owner check: holding the connection's scope is NOT enough, or a colleague of
 * the same scope could borrow the token of an account assigned to someone else
 * (audit M2). A connection the caller has no authority over answers like one
 * that does not exist. Null = go on.
 *
 * SCOPE CONTAINMENT comes first and has NO administrator exception (#1215): an
 * account lends its connection's token to everyone who can act on the account,
 * so the account must not be visible to a wider audience than the connection.
 * See {@link accountScopeWithinConnection} for the exact rule. A binding that
 * breaks it answers exactly like a connection that does not exist.
 *
 * A connection that holds NO account yet belongs to whoever started it (the
 * same rule as revoking it, `mayRevokeConnection`): binding to it needs
 * break-glass authority (administrator, or the holder of its scope) or being its
 * creator, not merely "not scope-confined" (#1215 LOW-3).
 */
export async function authorizeConnectionBinding(
  context: AccountRouteContext,
  guard: AccountGuard,
  connection: ConnectionView | null,
  accountScope: ScopeRef | null,
  /** A screen that only asks whether to offer a button skips ALLOW rows. */
  options: { recordDecision?: boolean } = {}
): Promise<Response | null> {
  const refuse = () =>
    fail(
      422,
      "CONNECTION_NOT_FOUND",
      "The account cannot be registered as requested."
    );

  // Refused HERE, before the idempotent runner, with the very response a
  // containment or authority refusal gets: were it left to `createAccount`, a
  // replayed Idempotency-Key would answer 409 for an unknown id and 422 for a
  // known-but-refused one, which is an existence oracle (#1215 audit LOW-1).
  if (!connection) return refuse();

  if (!accountScopeWithinConnection(accountScope, connection.businessScope)) {
    return refuse();
  }

  if (await canSeeAllAccounts(context)) return null;

  const eligible = connection.businessScope
    ? await scopeCoveredFor(
        context,
        guard,
        connection.businessScope,
        { type: "channel_connection" },
        options
      )
    : isCreator(context, connection) || !(await callerIsScopeConfined(context));

  if (!eligible) return refuse();

  const entry = (
    await connectionAccountAccess(
      context,
      guard,
      "owner",
      { connectionId: connection.id },
      options
    )
  ).get(connection.id);

  if (!entry) {
    // No account yet: the starter, or whoever holds the connection's scope.
    // (`canSeeAllAccounts` was already answered above, so this adds no row.)
    return isCreator(context, connection) ||
      (await connectionBreakGlass(context, guard, connection, options))
      ? null
      : refuse();
  }

  return entry.allowed === entry.accounts ? null : refuse();
}

/**
 * Issue #1160 audit M2. Registering a CHILD identity under a parent account (a
 * Mailketing sender under its account, a WABA number under its WABA) lends the
 * child the parent's token and its credit: an act on the PARENT, authorised the
 * way `authorizeConnectionBinding` authorises binding to a connection.
 *
 *  - the parent must exist in this tenant and be an account the caller may
 *    OPERATE (assignment rule, `assignments.assign` bypass, the parent's own
 *    business scope covered);
 *  - the child's scope must be contained in the parent's (a tenant-wide parent
 *    lends to any scope; a scoped parent only to its own scope).
 *
 * Every refusal is ONE answer (`422 PARENT_INVALID`), the same one
 * `createAccount` gives for an unknown or wrong-kind parent, so it says nothing
 * about whether the id names a real account. Refused before the idempotent
 * runner, so a refusal is never stored for replay.
 */
export async function authorizeParentBinding(
  context: AccountRouteContext,
  guard: AccountGuard,
  parentAccountId: string,
  accountScope: ScopeRef | null
): Promise<Response | null> {
  const refuse = () =>
    fail(
      422,
      "PARENT_INVALID",
      "The account cannot be registered as requested."
    );
  const parent = await fetchAccountRecord(
    context.tx,
    context.tenantId,
    parentAccountId
  );

  if (!parent) return refuse();

  if (!accountScopeWithinConnection(accountScope, parent.businessScope)) {
    return refuse();
  }

  const visible = await isAccountVisibleTo(
    context.tx,
    context.tenantId,
    parentAccountId,
    context.auth.context.tenantUserId,
    await canSeeAllAccounts(context),
    "operator"
  );

  if (!visible) return refuse();

  if (
    parent.businessScope &&
    !(await scopeCoveredFor(context, guard, parent.businessScope))
  ) {
    return refuse();
  }

  return null;
}

/**
 * The binding scope rule: the scope of the ACCOUNT must be contained in the
 * scope of the CONNECTION it borrows a token from.
 *
 * | connection \ account | tenant-wide | scope A | scope B |
 * | -------------------- | ----------- | ------- | ------- |
 * | tenant-wide          | allowed     | allowed | allowed |
 * | scope A              | REFUSED     | allowed | REFUSED |
 *
 * "Contained" is EXACT equality of `(type, id)` for a scoped connection: the
 * business-scope hierarchy (ADR-0060, a child office inside a region) is
 * deliberately NOT consulted. That is the most restrictive reading, fail-closed:
 * the ADRs say a scope confines what its holders may act on, not that a child
 * scope may use a parent's token, and widening it later is a decision for the
 * owner (open question in the module README). An unscoped connection is
 * tenant-wide and contains every account scope.
 */
export function accountScopeWithinConnection(
  accountScope: ScopeRef | null,
  connectionScope: ScopeRef | null
): boolean {
  if (!connectionScope) return true;
  if (!accountScope) return false;

  return (
    accountScope.type === connectionScope.type &&
    accountScope.id.toLowerCase() === connectionScope.id.toLowerCase()
  );
}

/**
 * Loads an account and applies the two PER-ACCOUNT gates that sit on top of the
 * route's tenant-wide permission (ADR-0148 I1, pack 2.1 `channel_account_assignment`):
 *
 *   1. assignments: an account with assignees is restricted to them (at least
 *      `minimumKind`), plus holders of `assignments.manage`;
 *   2. business scope (ABAC): an account bound to a business scope requires the
 *      caller to hold that scope, re-evaluated through the SAME chokepoint with
 *      the route's own guard, so a deny policy and the decision log both apply.
 *
 * Every failure is the uniform 404 (see {@link accountNotFound}).
 */
export async function loadAuthorizedAccount(
  context: AccountRouteContext,
  accountId: string,
  guard: AccountGuard,
  minimumKind: ChannelAssignmentKind = "viewer"
): Promise<{ account: AccountRecord } | { denied: Response }> {
  const account = await fetchAccountRecord(
    context.tx,
    context.tenantId,
    accountId
  );

  if (!account) return { denied: accountNotFound() };

  const visible = await isAccountVisibleTo(
    context.tx,
    context.tenantId,
    accountId,
    context.auth.context.tenantUserId,
    await canSeeAllAccounts(context),
    minimumKind
  );

  if (!visible) return { denied: accountNotFound() };

  if (
    account.businessScope &&
    !(await scopeCoveredFor(context, guard, account.businessScope, {
      type: "channel_account"
    }))
  ) {
    return { denied: accountNotFound() };
  }

  return { account };
}

export { CHANNEL_ACCOUNTS_GUARDS, CHANNEL_ACCOUNTS_MODULE_KEY };
