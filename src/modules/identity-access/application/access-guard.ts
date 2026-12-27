import type { AstroCookies } from "astro";

import { fail } from "../../_shared/api-response";
import { normalizeTenantId } from "../../../lib/database/tenant-context";
import {
  SESSION_COOKIE_NAME,
  TENANT_COOKIE_NAME
} from "../../../lib/auth/ssr-session";
import type {
  AccessRequest,
  BusinessScopeFact,
  TenantContext
} from "../domain/access-control";
import {
  evaluateAccess,
  isHighRiskAction,
  permissionKey
} from "../domain/access-control";
import { isPlatformScopedPermissionKey } from "../domain/platform-scope";
import {
  MFA_ENROLMENT_REQUIRED_CODE,
  MFA_ENROLMENT_REQUIRED_POLICY
} from "../domain/mfa-required-permissions";
import { checkMfaEnrolmentRequirement } from "./mfa-enrolment-gate";
import {
  resolvePlatformTenant,
  resolvePlatformTenantIdIgnoringStatus
} from "../../../lib/tenant/platform-tenant";
import {
  isAllowedWhileSuspended,
  isSuspensionExemptTenant,
  isTenantServiceStopped
} from "../domain/suspended-tenant-allowlist";
import type { BusinessScopeHierarchyPort } from "../../_shared/ports/business-scope-hierarchy-port";
import type { SoDRuleDescriptor } from "../../_shared/module-contract";
import { resolveBusinessScopeFacts } from "./business-scope-facts";
import { checkHighRiskSoDConflicts } from "./high-risk-sod-guard";
import {
  evaluateEntitlementRequirement,
  requiredEntitlementForModule
} from "../domain/entitlement";
import { listModules } from "../../index";
import {
  fetchGrantedPermissionKeys,
  resolveDelegatedGrantState,
  resolveModuleAvailability,
  resolveTenantPrincipal,
  resolveTenantPrincipalForTenantUser
} from "./auth-context";
import { isDelegatedPartnerRefused } from "../domain/partner-suspension";
import { evaluatePayrollAddendumRequirement } from "../../_shared/payroll-dpia-addendum-gate";
import {
  cachedRead,
  type AuthorizationReadCache
} from "./authorization-read-cache";
import { recordDecisionLog as writeDecisionLog } from "./decision-log";
import { loadActivePolicies } from "./policy-cache";
import { extractBearerToken } from "./session-lookup";
import { resolveActiveMachineCredential } from "./machine-credential-lookup";
import {
  isMachineCredentialWriteRefused,
  isMachineWriteRefusedByRoute,
  narrowPermissionKeys,
  type MachineRoutePosture
} from "../domain/machine-credential";
import {
  isMachineCredentialHash,
  isMachineCredentialToken,
  parseMachineCredentialToken
} from "../../../lib/auth/machine-credential-token";
import { presentCredential } from "../../../lib/auth/presented-credential";
import { isPrincipalSelectionHash } from "../../../lib/auth/principal-selection-token";
import { isDelegatedAccessCodeHash } from "../../../lib/auth/delegated-access-code";
import {
  isDelegatedGrantNotInForce,
  isDelegatedPayrollForbidden,
  isDelegatedWriteForbidden
} from "../domain/delegated-access";

/**
 * Resolves the tenant id + bearer token an endpoint should authenticate with,
 * accepting EITHER the bearer/tenant headers (API clients) OR the httpOnly SSR
 * cookies (the admin UI). Headers take priority; cookies are the fallback.
 *
 * ## Machine credentials carry their own tenant (ADR-0049 §4)
 *
 * A machine credential token embeds the tenant it belongs to, so a caller that
 * presents one needs no tenant header at all — the single-env-var build client
 * ADR-0047 found impossible. When such a token is present, the TOKEN wins and
 * any tenant header is ignored: the header is unauthenticated input, and the
 * credential is only ever valid for its own tenant, so ignoring it cannot raise
 * any privilege. A malformed machine token resolves to a null tenant and is
 * refused — never silently retried as a session token.
 *
 * ## A value that cannot be a credential
 *
 * It is returned as `token: null`, so every caller answers `401` as it does for
 * a missing token, before it opens a transaction. A bad header does not fall
 * back to the cookie: the header is what the caller chose to present.
 * `presented` tells the two apart where the order of the answers needs it.
 *
 * The canonical header for human sessions stays `x-awcms-tenant-id`. No alias
 * is accepted: every future route would have to honour every spelling, and an
 * alias missed in one route is a confusing 400 rather than an obvious failure.
 */
export function resolveAuthInputs(
  request: Request,
  cookies: AstroCookies
): { tenantId: string | null; token: string | null; presented: boolean } {
  const raw = readBearer(request, cookies);

  return {
    presented: raw !== null,
    tenantId: tenantIdFor(raw, request, cookies),
    token: raw === null ? null : presentCredential(raw)
  };
}

/**
 * The tenant alone, for an endpoint that authenticates a registered client
 * instead of a session or a machine credential. Presents no credential.
 */
export function resolveTenantInput(
  request: Request,
  cookies: AstroCookies
): string | null {
  return tenantIdFor(readBearer(request, cookies), request, cookies);
}

function readBearer(request: Request, cookies: AstroCookies): string | null {
  return (
    extractBearerToken(request.headers.get("authorization")) ??
    cookies.get(SESSION_COOKIE_NAME)?.value ??
    null
  );
}

function tenantIdFor(
  bearer: string | null,
  request: Request,
  cookies: AstroCookies
): string | null {
  if (bearer !== null && isMachineCredentialToken(bearer)) {
    return parseMachineCredentialToken(bearer)?.tenantId ?? null;
  }

  return normalizeTenantId(
    request.headers.get("x-awcms-tenant-id") ??
      cookies.get(TENANT_COOKIE_NAME)?.value ??
      null
  );
}

export type AuthorizeResult =
  | {
      allowed: true;
      context: TenantContext;
      grantedPermissionKeys: Set<string>;
      /**
       * The tenant's ABAC policy version this decision was made at (Issue
       * #1482), read in THIS transaction. A caller asking a follow-up ABAC
       * question in the SAME transaction (`evaluateFieldAccessInTransaction`)
       * passes it on so the cache check costs no further query. Never carry it
       * into another transaction.
       */
      abacPolicyVersion?: string;
    }
  | {
      allowed: false;
      denied: Response;
      /**
       * The error code of `denied`, set only where a caller needs to choose
       * between several refusals without reading a response body: the ADR-0141
       * enrolment refusal, which an any-of caller must prefer over a generic
       * `ACCESS_DENIED` from a sibling candidate (finding F-4), and the refusal
       * of a support session, which the subject export names as its reason.
       */
      code?: string;
    };

/**
 * A domain-supplied basis for allowing an action the subject's ROLES do not
 * grant — ADR-0063.
 *
 * `reason` is not decoration: it is what the decision log carries so an auditor
 * can tell an ownership allow from an RBAC allow after the fact. Supply a
 * stable, specific phrase ("author of an unpublished post"), never a message
 * assembled from user input.
 */
export type OwnershipGrant = {
  granted: boolean;
  reason: string;
};

/**
 * An ownership grant may only widen a `read` guard on surfaces that hand the
 * grant to callers generically: `defineTenantRoute` (ADR-0063,
 * `assertOwnershipGrantIsReadOnly`) and an admin screen's `can()` (Issue #952
 * re-audit, N-1). Throws for any other action while a grant is supplied,
 * whether or not it is `granted`: the mistake is in the call, not in the data.
 *
 * It is deliberately NOT enforced inside `authorizeInTransaction` itself:
 * hand-written routes legitimately pass a write-scoped grant there after their
 * own ownership check (e.g. a blog author updating or submitting their own
 * unpublished post/page), and that path is reviewed per route.
 */
export function assertOwnershipGrantAppliesToRead(
  guard: AccessRequest,
  grant: OwnershipGrant | undefined
): void {
  if (grant && guard.action !== "read") {
    throw new Error(
      `authorizeInTransaction: an ownershipGrant may only widen a \`read\` guard; ${guard.moduleKey}.${guard.activityCode}.${guard.action} is not one.`
    );
  }
}

/**
 * Runs the full guard chain inside an existing tenant transaction: resolve
 * session -> fetch granted permission keys -> evaluate ABAC (default deny,
 * deny overrides allow) -> record the decision log. Returns the authorized
 * context on allow, or a ready-to-return `fail()` Response (401/403) on
 * deny. Every guarded endpoint should call this instead of inlining the
 * chain itself.
 *
 * `options.hierarchyPort` (Issue #180) is OPTIONAL and forwarded to the
 * business-scope layer: when the `guard` opts into a required-scope check
 * (`resourceAttributes.requiredScopeType`/`.requiredScopeId`) AND a hierarchy
 * port is supplied, this resolves the subject's `businessScopeFacts` and
 * passes them to `evaluateAccess` for exact/descendant/ancestor/tenant-wide
 * coverage. If the guard opts in but NO port is supplied, `evaluateAccess`
 * default-denies (empty fact set) — fail-closed. Every existing 5-argument
 * call site (none of which sets a required scope) is completely unaffected.
 * The base ships only a no-op hierarchy adapter; a domain module in
 * `src/modules/` passes its own real resolver here (ADR-0034 removed the
 * derived-application pathway that this sentence used to name).
 *
 * `options.sodRules` (Issue #181) is OPTIONAL — segregation-of-duties conflict
 * enforcement for HIGH-RISK actions runs at this chokepoint (deny-overrides-
 * allow, ACTION-TIME) using the composed registry's rules by default. Every
 * pre-existing call site is unaffected: the base registry declares no SoD
 * rules, so the guard short-circuits at zero cost. A test/composition root may
 * inject a rule set here to exercise enforcement.
 *
 * `options.ownershipGrant` (ADR-0063) is OPTIONAL — a DOMAIN basis for allowing
 * an action the subject's roles do not grant ("the author may edit their own
 * unpublished post"). It WIDENS the permission set this function evaluates; it
 * does not short-circuit anything. ABAC still runs and an explicit `deny` still
 * wins (it is matched before the RBAC key check), the platform-scope gate still
 * applies, and SoD still runs afterwards. Ignored for machine credentials.
 */
export async function authorizeInTransaction(
  tx: Bun.SQL,
  tenantId: string,
  tokenHash: string,
  now: Date,
  guard: AccessRequest,
  options?: {
    hierarchyPort?: BusinessScopeHierarchyPort;
    sodRules?: readonly SoDRuleDescriptor[];
    ownershipGrant?: OwnershipGrant;
    /**
     * ADR-0141 — EXTRA permission keys that require an enrolled MFA factor,
     * UNIONED with the ones the composed registry flags with
     * `requiresMfaEnrolment`. Additive only: it can add enforcement and can
     * never remove it, so passing an empty set changes nothing. A test injects
     * a fixture set to exercise the gate without editing a shipped module.
     */
    mfaRequiredKeys?: ReadonlySet<string>;
    /**
     * An OPT-IN memo for the reads this function repeats when one caller makes
     * several decisions about the same principal in one transaction — finding
     * B1. `loadAdminScreen` supplies one per render; nothing else does, and a
     * caller that omits it reads fresh exactly as before.
     *
     * Only principal-scoped inputs are memoised, never a decision. See
     * `authorization-read-cache.ts` for the full list and for why a cache
     * living INSIDE this function would be unsafe for a caller that writes.
     */
    readCache?: AuthorizationReadCache;
    /**
     * ADR-0092 — the caller's resolved address, used ONLY to decide whether a
     * write-class machine credential may act from here.
     *
     * Absent is a DENY for that class and nothing else. A route that has not
     * been taught to pass this would otherwise silently switch the IP condition
     * off for every credential it serves, which is a control that reads as
     * enforced and is not. `defineTenantRoute` fills it in for every route it
     * owns, so the omission can only happen in a hand-written one.
     */
    clientIp?: string;
    /**
     * Issue #2184 — the route's posture towards a machine credential,
     * evaluated at the machine-credential gate below.
     *
     * `"refuse"` refuses a machine credential for EVERY action, `read`
     * included. `"refuse-write"` refuses every action but `read`. Both are the
     * same DENY row, with the `machine_credential_write_forbidden` sentinel
     * (a read-only credential refused on a non-read action keeps its own
     * `machine_credential_readonly`), before anything is charged. `{ admit }`
     * and absent change nothing. `defineTenantRoute` forwards it and defaults
     * an undeclared route to `"refuse-write"`; a hand-written route that wants
     * the same answer passes it itself.
     */
    machineWrite?: MachineRoutePosture;
    /**
     * `false` suppresses the `awcms_abac_decision_logs` row of THIS call only,
     * and ONLY when the decision is an ALLOW: a deny, MFA refusal or SoD block
     * is logged regardless (#1363 audit).
     *
     * Only two kinds of caller may pass it, and
     * `tests/decision-log-quiet-allow.test.ts` pins the allow-list of source
     * files:
     * - scope probes (the progress-SSE streams and the covered-scope list of
     *   `crm_leads`, Issue #1820); and
     * - the `canShow` probe of `loadAdminScreen` in
     *   `src/lib/auth/admin-screen.ts` (Issue #1965), whose boolean only
     *   decides whether a button or section is SHOWN. Its call sites must
     *   never let the result lead to a query; those use the logging `can`.
     *
     * (Issue #1171 audit M-1.) It exists for a caller that asks the same
     * chokepoint many auxiliary questions, each of which would otherwise
     * append an allow row to the ledger. The decision itself is unchanged
     * (RBAC, ABAC deny-overrides-allow, MFA, SoD all run); only the append is
     * skipped. The primary, resource-access decision of the request is made
     * WITHOUT this flag and still logs. Default: log.
     */
    recordDecision?: boolean;
  }
): Promise<AuthorizeResult> {
  const quietAllow = options?.recordDecision === false;
  // `recordDecision: false` may only skip a repeated ALLOW. A deny, an MFA
  // refusal and a SoD block always append their row (#1363 audit L-2): they
  // are exactly what the decision log exists to answer, and a quiet caller
  // must not be able to hide them.
  const recordDecisionLog: typeof writeDecisionLog = (
    tx,
    tenantId,
    tenantUserId,
    request,
    outcome,
    machineCredentialId,
    delegatedGrantId
  ) =>
    quietAllow && outcome.allowed
      ? Promise.resolve()
      : writeDecisionLog(
          tx,
          tenantId,
          tenantUserId,
          request,
          outcome,
          machineCredentialId,
          delegatedGrantId
        );

  // ADR-0088 — THE invariant of Gelombang 7 PR 7.4, and the reason it is the
  // very first statement in this function.
  //
  // A tenant-selection token proves a human authenticated with the GLOBAL
  // credential and has not yet chosen a tenant. It is the only bearer in this
  // system that is bound to no tenant at all, so a path that let one authorize
  // anything would be authorizing against a tenant nobody selected — and
  // `resolveTenantContext` would happily supply whichever tenant the caller
  // named in the header.
  //
  // Refused HERE rather than trusted to fail downstream. A selection hash would
  // in fact find no session row today, so the 401 would happen anyway — but
  // that is an accident of where the token is stored, and the whole point is
  // that this must not depend on storage. It also short-circuits before any
  // query, which is what makes "zero decision log rows" true by construction
  // rather than by inspection.
  //
  // ADR-0090 adds the second bearer kind that must never authorize, on the same
  // argument: a delegated-access CODE is a redemption artefact handed between
  // two organisations, and somebody will eventually paste one into an
  // `Authorization` header. It buys a membership at exactly one endpoint and
  // authenticates nothing anywhere else.
  if (
    isPrincipalSelectionHash(tokenHash) ||
    isDelegatedAccessCodeHash(tokenHash)
  ) {
    // Byte-identical to every other authentication failure below: a caller
    // must not learn that the token it holds is a REAL selection token.
    return {
      allowed: false,
      denied: fail(401, "AUTH_REQUIRED", "Session is invalid or expired.")
    };
  }

  // ADR-0049 — the bearer's KIND is carried by the hash namespace, so exactly
  // one table is consulted and neither kind is ever searched in the other's.
  // Everything after this block is identical for both: a machine credential
  // AUTHENTICATES, it never AUTHORIZES.
  const readCache = options?.readCache;

  const machine = isMachineCredentialHash(tokenHash)
    ? await cachedRead(readCache, `machine:${tenantId}:${tokenHash}`, () =>
        resolveActiveMachineCredential(tx, tenantId, tokenHash, now)
      )
    : null;

  const principal = machine
    ? await cachedRead(
        readCache,
        `principal-by-user:${tenantId}:${machine.tenantUserId}`,
        () =>
          resolveTenantPrincipalForTenantUser(
            tx,
            tenantId,
            machine.tenantUserId
          )
      )
    : await cachedRead(readCache, `principal:${tenantId}:${tokenHash}`, () =>
        resolveTenantPrincipal(tx, tenantId, tokenHash, now)
      );

  const context = principal?.context ?? null;

  if (!context) {
    // One shape for every failure — unknown, expired, revoked, and "machine
    // credential whose service account no longer exists" are indistinguishable.
    return {
      allowed: false,
      denied: fail(401, "AUTH_REQUIRED", "Session is invalid or expired.")
    };
  }

  // ADR-0073 — a SUSPENDED (or inactive) tenant stops being served, for
  // sessions AND machine credentials alike.
  //
  // Decided here, before any permission is looked up, for the same reason the
  // machine-credential refusal below is: the answer must not be able to depend
  // on what the actor was granted. Before this existed, suspending a tenant
  // killed its public site instantly while every already-issued admin session
  // kept full access until it expired on its own, and machine credentials —
  // which live up to a year — were untouched entirely. The customer lost what
  // their visitors saw and kept what could change their data.
  //
  // The allow-list is a code declaration, not a column: a suspension a row
  // could quietly undo is not a suspension. The platform tenant is exempt as a
  // whole, because a control that can brick its own remedy is not a control.
  if (
    principal &&
    isTenantServiceStopped(principal.tenantStatus) &&
    !isAllowedWhileSuspended(guard) &&
    !isSuspensionExemptTenant(
      tenantId,
      await cachedRead(readCache, "platform-tenant-any-status", () =>
        resolvePlatformTenantIdIgnoringStatus(tx)
      )
    )
  ) {
    const decision = {
      allowed: false,
      reason: "Tenant is suspended.",
      matchedPolicy: "tenant_suspended"
    };

    await recordDecisionLog(
      tx,
      tenantId,
      context.tenantUserId,
      guard,
      decision,
      machine?.id,
      context.delegatedGrantId
    );

    return {
      allowed: false,
      denied: fail(403, "TENANT_SUSPENDED", decision.reason)
    };
  }

  // READ-ONLY BY DEFAULT, decided before any permission is looked up and
  // independent of what the service account holds (ADR-0049 §3). A leaked build
  // token cannot mutate anything even if it was pointed at an `owner`.
  //
  // ADR-0092 opens a second class: a credential may ALSO hold write actions,
  // and only those named by BOTH the code ceiling and its own column — plus a
  // client IP inside its allow-list. `isMachineCredentialWriteRefused` is
  // deny-only and answers `false` for every ordinary read, so this gate is
  // exactly as strict as it was for every credential issued before the class
  // existed.
  //
  // Two sentinels, not one. `machine_credential_readonly` is kept VERBATIM
  // because it is in decision-log history and in ADR-0049; recycling it for the
  // write refusal would rewrite the past for every consumer of that log.
  //
  // Issue #2184: a route may also declare `machineWrite: "refuse"`. It is
  // evaluated HERE, at the same gate, so the refusal is a deny row, with the
  // same sentinel, decided before the rate limiter is reached. A handler-level
  // refusal records an allow first, has already been charged, and answers in
  // another voice.
  const refusedByRoute =
    machine !== null &&
    isMachineWriteRefusedByRoute({
      action: guard.action,
      posture: options?.machineWrite
    });

  if (
    machine &&
    (isMachineCredentialWriteRefused({
      action: guard.action,
      allowedWriteActions: machine.allowedWriteActions,
      allowedIpCidrs: machine.allowedIpCidrs,
      clientIp: options?.clientIp
    }) ||
      refusedByRoute)
  ) {
    // The read-only sentence is about a non-read action. A route posture can
    // also refuse a `read` (`"refuse"`: no machine credential at all), and
    // there the read-only sentence would be false, so that refusal keeps the
    // write-forbidden sentinel whatever the credential's class.
    const writeClass =
      machine.allowedWriteActions.length > 0 ||
      (refusedByRoute && guard.action === "read");

    const decision = {
      allowed: false,
      reason: writeClass
        ? "This machine credential may not perform that action from this address."
        : "Machine credentials may only perform read-only actions.",
      matchedPolicy: writeClass
        ? "machine_credential_write_forbidden"
        : "machine_credential_readonly"
    };

    await recordDecisionLog(
      tx,
      tenantId,
      context.tenantUserId,
      guard,
      decision,
      machine.id,
      context.delegatedGrantId
    );

    return {
      allowed: false,
      denied: fail(403, "ACCESS_DENIED", decision.reason)
    };
  }

  // Disabling a module must block its endpoints server-side, not just hide
  // them from the navigation — checked here, before permissions are even
  // looked up, so a disabled module is refused no matter what the actor was
  // granted. `module_management` is `isCore` and cannot be disabled, so its
  // own lifecycle endpoints can never lock a tenant out of re-enabling.
  const requiredEntitlementKey = requiredEntitlementForModule(
    guard.moduleKey,
    listModules()
  );

  // Memoised per render only when the caller opted into a read cache (Issue
  // #1965). The answer is a function of exactly (tenant, module, required
  // entitlement, request clock) and the cache is created per screen render,
  // inside one read-only transaction, so it cannot cross requests, tenants or
  // principals. Every part of the key is in the key, and a caller without a
  // cache still reads fresh.
  const availability = await cachedRead(
    readCache,
    `module-availability:${tenantId}:${guard.moduleKey}:${requiredEntitlementKey ?? "-"}:${now.getTime()}`,
    () =>
      resolveModuleAvailability(
        tx,
        tenantId,
        guard.moduleKey,
        requiredEntitlementKey,
        now
      )
  );

  if (!availability.enabled) {
    const decision = {
      allowed: false,
      reason: "Module is disabled for this tenant.",
      matchedPolicy: "module_disabled"
    };

    await recordDecisionLog(
      tx,
      tenantId,
      context.tenantUserId,
      guard,
      decision,
      machine?.id,
      context.delegatedGrantId
    );

    return {
      allowed: false,
      denied: fail(403, "MODULE_DISABLED", decision.reason)
    };
  }

  // Issue #1449 — the payroll DPIA-addendum go-live gate. Environment-only (no
  // round trip), decided before any permission is looked up for the same reason
  // as every structural gate here, and independent of `awcms_tenant_modules`
  // because "no row" means ENABLED: a gate on the enable endpoint alone would
  // never be reached by a module that arrives enabled-by-default. Fail-closed:
  // no approved addendum recorded means every `hr_payroll` guard is refused,
  // platform tenant included (the addendum is the deployment's, not a tenant's).
  const addendumDenial = evaluatePayrollAddendumRequirement(
    guard.moduleKey,
    process.env
  );

  if (addendumDenial) {
    const decision = {
      allowed: false,
      reason: addendumDenial.reason,
      matchedPolicy: addendumDenial.matchedPolicy
    };

    await recordDecisionLog(
      tx,
      tenantId,
      context.tenantUserId,
      guard,
      decision,
      machine?.id,
      context.delegatedGrantId
    );

    return {
      allowed: false,
      denied: fail(403, "PAYROLL_DPIA_ADDENDUM_REQUIRED", decision.reason)
    };
  }

  // ADR-0084 — a commercial precondition, decided AFTER `module_disabled` and
  // before any permission is looked up.
  //
  // The order between these two is a decision, not an accident. A tenant that
  // turned its OWN module off is owed that answer, not an upsell: telling
  // someone to upgrade when the fix is a toggle they already control is a
  // support ticket manufactured by an error message. So `module_disabled` wins
  // whenever both apply.
  //
  // Above `fetchGrantedPermissionKeys` for the reason every structural gate in
  // this function is (the program's cross-wave rule 1): the answer must not be
  // able to depend on what the caller was granted. A plan wall a grant row could
  // step over is not a plan wall.
  //
  // This branch is UNREACHABLE in this base — no module declares
  // `requiresEntitlement`, so `requiredEntitlementKey` is `null` for all 22 and
  // `evaluateEntitlementRequirement` returns `null` without consulting anything
  // else. `tests/entitlement-guard-chain.test.ts` proves that rather than
  // asserting it.
  //
  // The platform tenant is resolved HERE and not earlier so the round trip is
  // paid only on the path that is about to refuse. Its exemption is the same one
  // ADR-0073 wrote for suspension: a control that can lock the operator out of
  // the screen where the control is fixed is not a control.
  // Only a request that is otherwise ABOUT to be refused needs this answer, and
  // asking costs a round trip. `false` here is not a fail-open: it feeds a
  // function that has already decided to allow on one of the two branches above
  // it, so the value is unread. Writing it as an explicit variable rather than a
  // conditional inside the call keeps "when do we ask" reviewable.
  const entitlementRefusalPending =
    requiredEntitlementKey !== null && !availability.entitlementHeld;

  const entitlementDenial = evaluateEntitlementRequirement({
    requiredEntitlementKey,
    held: availability.entitlementHeld,
    actingTenantIsPlatform: entitlementRefusalPending
      ? tenantId ===
        (await cachedRead(readCache, "platform-tenant-any-status", () =>
          resolvePlatformTenantIdIgnoringStatus(tx)
        ))
      : false
  });

  if (entitlementDenial) {
    const decision = {
      allowed: false,
      reason: entitlementDenial.reason,
      matchedPolicy: entitlementDenial.matchedPolicy
    };

    await recordDecisionLog(
      tx,
      tenantId,
      context.tenantUserId,
      guard,
      decision,
      machine?.id,
      context.delegatedGrantId
    );

    return {
      allowed: false,
      denied: fail(403, "ENTITLEMENT_REQUIRED", decision.reason)
    };
  }

  // ADR-0053 — a PLATFORM-scoped permission may only be exercised by the
  // platform tenant. Decided BEFORE permissions are looked up, like the
  // machine-credential read-only refusal above, so the answer cannot depend on
  // what the caller happens to hold: a grant row that reached the wrong tenant
  // (a restored backup, a hand-written INSERT, a future provisioning path that
  // forgets `WHERE scope = 'tenant'`) is inert rather than sufficient.
  //
  // Fail-closed twice over: an unresolvable platform tenant — no setup state, a
  // `PLATFORM_TENANT_ID` naming a tenant that is absent or inactive — denies.
  // "Nobody is the platform" must never read as "everybody is".
  if (
    isPlatformScopedPermissionKey(
      permissionKey(guard.moduleKey, guard.activityCode, guard.action)
    )
  ) {
    const platformTenant = await resolvePlatformTenant(tx);

    if (!platformTenant || platformTenant.tenantId !== tenantId) {
      const decision = {
        allowed: false,
        reason: "This action may only be performed by the platform tenant.",
        matchedPolicy: "platform_scope_required"
      };

      await recordDecisionLog(
        tx,
        tenantId,
        context.tenantUserId,
        guard,
        decision,
        machine?.id,
        context.delegatedGrantId
      );

      return {
        allowed: false,
        denied: fail(403, "ACCESS_DENIED", decision.reason)
      };
    }
  }

  // ADR-0090 — an actor who is in this tenant because a GRANT put them here may
  // read `identity_access` and write nothing in it.
  //
  // The customer chooses the role a delegated actor holds, and that choice is
  // the general control. It cannot bound this one thing: authority granted by a
  // delegated actor OUTLIVES the grant. Revoke the grant, deactivate its tenant
  // user, and the role row they handed to somebody else is still there —
  // revocation stops being revocation. So the refusal is structural and sits
  // with the other structural gates, above `fetchGrantedPermissionKeys`, where
  // no grant row can influence it (cross-wave rule 1).
  //
  // Deny-only, and never the reverse: `isDelegatedWriteForbidden` returns
  // `false` for every ordinary member, which leaves the decision exactly where
  // it was.
  if (
    isDelegatedWriteForbidden({
      principalKind: context.principalKind ?? "user",
      moduleKey: guard.moduleKey,
      action: guard.action
    })
  ) {
    const decision = {
      allowed: false,
      reason:
        "Delegated access may read identity and access data, but never change it.",
      matchedPolicy: "delegated_access_forbidden"
    };

    await recordDecisionLog(
      tx,
      tenantId,
      context.tenantUserId,
      guard,
      decision,
      machine?.id,
      context.delegatedGrantId
    );

    return {
      allowed: false,
      denied: fail(403, "ACCESS_DENIED", decision.reason)
    };
  }

  // Issue #957 — a support session never reaches pay, whatever role it was given.
  // Deny-only and above the permission lookup, like the gate before it. It sits
  // here and not in the payroll and commission routes so that no later route, no
  // screen, and no other module that asks for one of their permissions (the
  // subject export), can leave it out.
  if (
    isDelegatedPayrollForbidden({
      principalKind: context.principalKind ?? "user",
      moduleKey: guard.moduleKey
    })
  ) {
    const decision = {
      allowed: false,
      reason: "A support session has no access to payroll or commission.",
      matchedPolicy: "delegated_payroll_forbidden"
    };

    await recordDecisionLog(
      tx,
      tenantId,
      context.tenantUserId,
      guard,
      decision,
      machine?.id,
      context.delegatedGrantId
    );

    return {
      allowed: false,
      denied: fail(403, "SUPPORT_SESSION_FORBIDDEN", decision.reason),
      code: "SUPPORT_SESSION_FORBIDDEN"
    };
  }

  // ADR-0093 — a SUSPENDED partner stops reaching in, immediately.
  //
  // Same shape and same reasoning as the tenant-suspension gate above: a
  // suspension enforced by a job leaves a window, and the window is exactly
  // when it matters. The difference is only WHOSE state is read — the partner
  // registry row behind the grant that put this actor here.
  //
  // Structural, and above `fetchGrantedPermissionKeys`, so no grant row can
  // influence it. Nothing is revoked: `sql/120` made grants outlive their
  // engagement on purpose, because "who could see our data, and until when"
  // has to stay answerable AFTER the vendor is dismissed. The row stays; the
  // access it confers stops, and reinstating the partner restores it without
  // anybody rewriting anything.
  //
  // The read costs one query, and only for a delegated actor — a support
  // episode, not the hot path. `resolveDelegatedGrantState` short-circuits for
  // every ordinary member, and both deny rules answer `false` for them before
  // they look at either field at all.
  const delegatedGrantState = await cachedRead(
    readCache,
    `delegated-state:${tenantId}:${context.tenantUserId}:${context.principalKind ?? "user"}`,
    () =>
      resolveDelegatedGrantState(
        tx,
        tenantId,
        context.tenantUserId,
        context.principalKind ?? "user"
      )
  );

  // ADR-0090 — a grant that is past its date confers nothing, from that instant.
  //
  // Above the partner check, and the ORDER is the point rather than an accident:
  // an expired grant also reads as "no live row" to the partner resolver, so
  // whichever branch runs first is the one that names the refusal. Recording an
  // expiry as `partner_suspended` would put a false fact in the decision log and
  // send a customer to ask a vendor about a suspension that never happened.
  //
  // Structural, and above `fetchGrantedPermissionKeys`, so no grant row can
  // influence it — the redemption path also stamps `effective_to` on the role
  // grant it writes, but that only covers grants redeemed since, and this covers
  // every one of them.
  if (
    isDelegatedGrantNotInForce({
      principalKind: context.principalKind ?? "user",
      grantLive: delegatedGrantState.grantLive
    })
  ) {
    const decision = {
      allowed: false,
      reason:
        "The delegated access grant behind this session is no longer in force.",
      matchedPolicy: "delegated_grant_expired"
    };

    await recordDecisionLog(
      tx,
      tenantId,
      context.tenantUserId,
      guard,
      decision,
      machine?.id,
      context.delegatedGrantId
    );

    return {
      allowed: false,
      denied: fail(403, "DELEGATED_GRANT_EXPIRED", decision.reason)
    };
  }

  if (
    isDelegatedPartnerRefused({
      principalKind: context.principalKind ?? "user",
      partnerRegistryStatus: delegatedGrantState.partnerRegistryStatus
    })
  ) {
    const decision = {
      allowed: false,
      reason: "The partner that granted this access is suspended.",
      matchedPolicy: "partner_suspended"
    };

    await recordDecisionLog(
      tx,
      tenantId,
      context.tenantUserId,
      guard,
      decision,
      machine?.id,
      context.delegatedGrantId
    );

    return {
      allowed: false,
      denied: fail(403, "PARTNER_SUSPENDED", decision.reason)
    };
  }

  const accountPermissionKeys = await cachedRead(
    readCache,
    `permission-keys:${tenantId}:${context.tenantUserId}`,
    () => fetchGrantedPermissionKeys(tx, tenantId, context.tenantUserId)
  );

  // ADR-0049 §2 — a credential NARROWS, it can never widen. The effective set
  // is the intersection with the credential's allow-list, so adding a role to
  // the service account leaves already-issued credentials exactly where they
  // were, and an allow-list naming a permission nobody holds grants nothing.
  const roleGrantedPermissionKeys = machine
    ? narrowPermissionKeys(accountPermissionKeys, machine.allowedPermissionKeys)
    : accountPermissionKeys;

  // ADR-0063 — a DOMAIN grant basis, applied here rather than in the route.
  //
  // Some access is granted on an axis the permission catalogue cannot express:
  // "an author may update their own not-yet-published post even without
  // `blog_content.posts.update`". Before this seam existed, the three routes
  // implementing that rule could not sit behind this function at all — it
  // returns `denied` before any domain rule is consulted — so they evaluated
  // permissions themselves and silently lost ABAC, the platform-scope gate,
  // business-scope facts and SoD along with it.
  //
  // Widening the key set here rather than short-circuiting is what keeps every
  // one of those intact, and the ORDER inside `evaluateAccess` is what makes it
  // safe: an ABAC `deny` is matched BEFORE the RBAC key check, so an ownership
  // grant can never overrule an explicit deny. Deny-overrides-allow still holds.
  //
  // A machine credential is deliberately excluded: it AUTHENTICATES and never
  // AUTHORIZES (ADR-0049 §3), so a build token pointed at an author's account
  // must not inherit that author's ownership.
  const ownershipApplied = Boolean(
    options?.ownershipGrant?.granted && !machine
  );
  const grantedPermissionKeys = ownershipApplied
    ? new Set([
        ...roleGrantedPermissionKeys,
        permissionKey(guard.moduleKey, guard.activityCode, guard.action)
      ])
    : roleGrantedPermissionKeys;

  // Issue #180 — resolve the subject's business-scope facts only when the
  // guard opts into a required-scope check AND a hierarchy port is available.
  // A guard that opts in without a port available resolves to `undefined`
  // here, which `evaluateAccess` treats as an empty fact set -> default-deny
  // (fail-closed).
  let businessScopeFacts: readonly BusinessScopeFact[] | undefined;
  if (
    options?.hierarchyPort &&
    typeof guard.resourceAttributes?.requiredScopeType === "string" &&
    typeof guard.resourceAttributes?.requiredScopeId === "string"
  ) {
    businessScopeFacts = await resolveBusinessScopeFacts(
      tx,
      tenantId,
      context.tenantUserId,
      now,
      options.hierarchyPort
    );
  }

  // Issue #179 — load the tenant's active, compiled ABAC policies (tenant-keyed
  // cache, invalidated by the database policy version on any mutation in any
  // process — Issue #1482) and evaluate
  // them at this single chokepoint, AFTER session/tenant/module-enabled/RBAC
  // resolution. An empty policy set (the default for every tenant that has
  // authored none) makes ABAC a no-op — behavior is unchanged. `ipTrusted`
  // defaults to false (fail-closed) until a deployment wires a trusted-network
  // resolver; `env.now` is the request timestamp already threaded through here.
  //
  // Issue #1482 — the cache is checked against the tenant's policy version as
  // the principal query read it, in THIS transaction, so a policy change made
  // by any other process or replica is honoured here without a round trip.
  const policies = await loadActivePolicies(
    tx,
    tenantId,
    principal?.abacPolicyVersion
  );
  const evaluated = evaluateAccess(
    context,
    guard,
    grantedPermissionKeys,
    businessScopeFacts,
    { policies, env: { now, ipTrusted: false } }
  );

  // An allow that only happened BECAUSE of the ownership grant is labelled as
  // such in the decision log. Without this the log would read exactly like an
  // RBAC allow, and an auditor asking "who could do this, and why" would get a
  // wrong answer for the one case where the answer is not "a role granted it".
  // A DENY is never relabelled: the reason it was denied is the reason it was
  // denied.
  const rbacDecision =
    ownershipApplied && evaluated.allowed
      ? {
          ...evaluated,
          matchedPolicy: `ownership_grant:${options!.ownershipGrant!.reason}`
        }
      : evaluated;

  // ADR-0141 (finding PS-13) — a permission flagged `requiresMfaEnrolment` is
  // refused to anyone without an active MFA factor, evaluated ONLY on a decision
  // that has already allowed.
  //
  // Both halves of that sentence are deliberate. After the allow, because a
  // caller who lacks the permission is owed `ACCESS_DENIED` and nothing that
  // teaches them the action exists or what it needs; and deny-only, because it
  // can turn this allow into a refusal and never the reverse, so no grant, no
  // ownership basis and no policy can make an unenrolled caller pass it.
  //
  // This is NOT one of the structural gates above the grant read
  // (`guard-structural-gate-order.test.ts`), and the difference is principled
  // rather than an oversight: those answer "the caller's grants must not be able
  // to affect this", whereas this reads the caller's own enrolment and is
  // applied to every holder alike — it is already unaffected by what they hold.
  //
  // Folded into THE decision rather than logged as a second row, so the log
  // reads "refused: mfa_enrolment_required" instead of an allow followed by a
  // contradicting deny for the same request. Evaluated before the log write for
  // that reason; `viaMachineCredential` because a credential can never hold a
  // factor and its linked account having one proves nothing about the request.
  const mfaRefusal = rbacDecision.allowed
    ? await checkMfaEnrolmentRequirement(
        tx,
        tenantId,
        context,
        permissionKey(guard.moduleKey, guard.activityCode, guard.action),
        {
          requiredKeys: options?.mfaRequiredKeys,
          viaMachineCredential: Boolean(machine)
        }
      )
    : null;

  // Issue #181 — segregation-of-duties conflict enforcement, deny-only and
  // additive to the ABAC decision (it can only turn an already-`allowed`
  // HIGH-RISK decision into a deny). ACTION-TIME enforcement; see
  // `high-risk-sod-guard.ts`. Evaluated BEFORE the decision-log write and folded
  // into the logged decision (like the MFA refusal) so a SoD block is recorded
  // as a deny with its reason, never as an allow contradicting the 403.
  const sodCheck =
    rbacDecision.allowed && !mfaRefusal && isHighRiskAction(guard.action)
      ? await checkHighRiskSoDConflicts(tx, tenantId, context, guard, now, {
          hierarchyPort: options?.hierarchyPort,
          rules: options?.sodRules
        })
      : null;
  const sodBlock = sodCheck?.blocked ? sodCheck : null;

  const decision = mfaRefusal
    ? {
        allowed: false,
        reason: mfaRefusal.message,
        matchedPolicy: MFA_ENROLMENT_REQUIRED_POLICY
      }
    : sodBlock
      ? {
          allowed: false,
          reason: sodBlock.reason,
          matchedPolicy: "sod_conflict"
        }
      : rbacDecision;

  await recordDecisionLog(
    tx,
    tenantId,
    context.tenantUserId,
    guard,
    decision,
    machine?.id,
    context.delegatedGrantId
  );

  if (mfaRefusal) {
    return {
      allowed: false,
      code: MFA_ENROLMENT_REQUIRED_CODE,
      denied: fail(
        403,
        MFA_ENROLMENT_REQUIRED_CODE,
        mfaRefusal.message,
        {},
        { reason: mfaRefusal.reason }
      )
    };
  }

  if (sodBlock) {
    return {
      allowed: false,
      denied: fail(403, "SOD_CONFLICT", sodBlock.reason)
    };
  }

  if (!decision.allowed) {
    return {
      allowed: false,
      denied: fail(403, "ACCESS_DENIED", decision.reason)
    };
  }

  return {
    allowed: true,
    // Machine-ness travels WITH the authorised context (ADR-0141 / audit F-1),
    // so `evaluateFieldAccessInTransaction` cannot be handed a credential's
    // context and treat it as a session by omission.
    context: machine
      ? {
          ...context,
          viaMachineCredential: true,
          // WHICH credential acted (Issue #1685): for a caller that audits it.
          machineCredentialId: machine.id
        }
      : context,
    grantedPermissionKeys,
    abacPolicyVersion: principal?.abacPolicyVersion
  };
}

/**
 * Secondary FIELD-level access check, reusing a context already authorized by
 * `authorizeInTransaction`.
 *
 * The primary guard decides whether a caller may reach an endpoint at all; some
 * endpoints then expose extra DE-ANONYMIZING fields behind a SEPARATE permission
 * (e.g. `visitor_analytics.raw_detail.read`). Gating those on
 * `grantedPermissionKeys.has(fieldKey)` alone checks only RBAC membership and
 * silently ignores the ABAC layer — so a `deny` DSL policy on the field key would
 * NOT be honored (deny-overrides-allow bypassed for the field). This routes the
 * field decision through the SAME `evaluateAccess` used for the primary action,
 * so RBAC grant AND no applicable ABAC deny are both required. Returns a plain
 * boolean (never a Response): a denied field is omitted from the response, not an
 * endpoint-level 403.
 *
 * Reuses the caller's already-resolved `context`/`grantedPermissionKeys` and the
 * tenant's active policies (tenant-keyed cache — no extra session/permission
 * round-trips). It deliberately records NO decision log: this is a projection
 * refinement of an already-logged allowed decision, not a separate
 * resource-access decision. `fieldGuard.action` must be a read-only action (this
 * never runs the high-risk SoD chokepoint).
 */
export async function evaluateFieldAccessInTransaction(
  tx: Bun.SQL,
  tenantId: string,
  context: TenantContext,
  grantedPermissionKeys: ReadonlySet<string>,
  fieldGuard: AccessRequest,
  now: Date,
  /**
   * `AuthorizeResult.abacPolicyVersion` from the authorization made in THIS
   * transaction (Issue #1482). Supplied, the policy cache check costs no query;
   * omitted, the version is read here (one primary-key lookup). Never pass a
   * version read in another transaction.
   */
  observedPolicyVersion?: string
): Promise<boolean> {
  const policies = await loadActivePolicies(
    tx,
    tenantId,
    observedPolicyVersion
  );
  const decision = evaluateAccess(
    context,
    fieldGuard,
    grantedPermissionKeys,
    undefined,
    { policies, env: { now, ipTrusted: false } }
  );

  if (!decision.allowed) return false;

  // ADR-0141 — a FIELD gated on a flagged permission must not be a way round the
  // enrolment requirement the same key carries on an endpoint. The field omits
  // rather than refusing (see above), so a refusal here is simply `false`.
  //
  // Whether the request is a machine credential is read from the authorised
  // context itself (`authorizeInTransaction` stamps it), never from an optional
  // argument: a credential is bound to an EXISTING tenant user, who may be a
  // person with a factor, so "enrolled" would be true of a request in which
  // nobody presented one (audit F-1).
  const mfaRefusal = await checkMfaEnrolmentRequirement(
    tx,
    tenantId,
    context,
    permissionKey(
      fieldGuard.moduleKey,
      fieldGuard.activityCode,
      fieldGuard.action
    ),
    { viaMachineCredential: context.viaMachineCredential === true }
  );

  return mfaRefusal === null;
}
