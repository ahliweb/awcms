/**
 * `loadAdminScreen` (issue #450, PROJECT_STATE §4 R3) — the one place an admin
 * screen's access decision and its data read happen, in that order, inside one
 * transaction.
 *
 * ## The defect
 *
 * All 32 `src/pages/admin/**\/*.astro` files decided what to render from
 * `ssr.permissions.has(...)`. That set is `fetchGrantedPermissionKeys` — raw
 * RBAC. It skips `authorizeInTransaction`, and therefore skips everything that
 * only exists there: ABAC policy evaluation (a tenant's `deny` written through
 * `/api/v1/access/policies` was enforced on the API and inert on the screen),
 * `resolveModuleAvailability` (a tenant that disabled a module still saw its
 * screen full of data), business-scope facts, action-time SoD, and
 * `recordDecisionLog` — so a read that happened left no row saying it did.
 *
 * What was NOT lost, stated so the finding is not inflated: basic RBAC still
 * held, and there was never cross-tenant leakage — `withTenantOrThrow` and
 * FORCE RLS were always in the path.
 *
 * ## Why it must be fixed before scoped grants (Gelombang 3)
 *
 * Today `ssr.permissions` answers "is this key granted anywhere". Once a grant
 * carries its own scope, that stops meaning "may read THIS", and R3 turns from
 * a missing policy layer into real read-side over-disclosure.
 *
 * ## Why this EXECUTES instead of returning a wrapper
 *
 * `defineTenantRoute` returns an `APIRoute` because a route module exports a
 * handler that something else calls. An `.astro` frontmatter has no handler to
 * wrap — it is a script that runs top-to-bottom — so the honest shape is a
 * function the page awaits. The program plan called this `defineAdminScreen`;
 * the name changed rather than the shape being bent to fit it.
 *
 * ## One transaction, and the order inside it
 *
 * `authorizeInTransaction` and `load` share one `tx`. Splitting them would mean
 * deciding against one snapshot and reading against another — and once grants
 * carry scope, the scope filter a decision computed could be applied to rows
 * fetched under a different one. It is also the same connection discipline
 * `defineTenantRoute` documents: `tx` is ONE reserved connection, so `load`
 * must `await` in sequence and never `Promise.all` over it.
 *
 * ## Deny RENDERS, it does not redirect
 *
 * Over twenty `tests/admin-*-page-contract.test.ts` assert a denied element id
 * (`#users-denied`, `#form-drafts-denied`, …). A redirect would also hand a
 * tenant that authored a `deny` policy a login loop instead of a refusal. So
 * the outcome is data for the template, never a `Response`.
 *
 * ## `error` is a THIRD state, never a denial
 *
 * `withTenantOrThrow` throws when the pool or circuit breaker refuses. A
 * refusal rendered as "you may not see this" is a lie in the direction that
 * gets investigated as a permissions bug; rendered as "there are no rows" it is
 * worse. Screens already distinguish this (`loadError`), and the type keeps
 * them honest by making the three outcomes mutually exclusive.
 */
import type { WorkClass } from "../database/work-class";
import { getDatabaseClient } from "../database/client";
import { withTenantOrThrow } from "../database/tenant-context";
import {
  assertOwnershipGrantAppliesToRead,
  authorizeInTransaction,
  type AuthorizeResult,
  type OwnershipGrant
} from "../../modules/identity-access/application/access-guard";
import type { AccessRequest } from "../../modules/identity-access/domain/access-control";
import { MFA_ENROLMENT_REQUIRED_CODE } from "../../modules/identity-access/domain/mfa-enrolment-refusal";
import type { BusinessScopeHierarchyPort } from "../../modules/_shared/ports/business-scope-hierarchy-port";
import type { SoDRuleDescriptor } from "../../modules/_shared/module-contract";
import type { SsrContext } from "./ssr-session";
import { createAuthorizationReadCache } from "../../modules/identity-access/application/authorization-read-cache";

/** The `allowed: true` half, so `auth.context.tenantUserId` reads as in a route. */
export type AuthorizedScreenAccess = Extract<
  AuthorizeResult,
  { allowed: true }
>;

export type AdminScreenLoadContext = {
  tx: Bun.TransactionSQL;
  auth: AuthorizedScreenAccess;
  /**
   * One boolean per entry request, in the order `authorize` declared them.
   *
   * Only interesting for the any-of form: eight consoles show several
   * independently-readable panels and refuse the page only when EVERY panel is
   * refused, so each panel needs its own answer as well as the page-level one.
   *
   * Every entry request is evaluated — the array is not short-circuited at the
   * first allow — precisely so a screen can read its panel answers from here
   * instead of asking `can()` for something already decided. Re-asking would
   * write a second `awcms_abac_decision_logs` row for the identical decision in
   * the same render, which is noise in an audit trail, not evidence.
   */
  entry: readonly boolean[];
  /**
   * A SECOND decision, for the affordances a screen shows or hides (a create
   * form, a delete button) once the entry decision has allowed the page.
   *
   * It runs the full chokepoint on the same transaction, so a `deny` policy
   * hides the button rather than merely failing when it is pressed. These
   * remain UX-only in the sense that matters — the endpoint behind the button
   * is still the authority — but "UX-only" is no longer an excuse for the
   * affordance to be decided by a different rule than the endpoint uses.
   */
  can: (
    request: AccessRequest,
    options?: { ownershipGrant?: OwnershipGrant }
  ) => Promise<boolean>;
  /**
   * Issue #1965 — the QUIET sibling of `can`, for a boolean that only decides
   * whether a button or section is SHOWN (a projection). Same chokepoint, same
   * answer; the only difference is that an ALLOW leaves no decision-log row. A
   * DENY, MFA refusal or SoD block is still recorded.
   *
   * RULE: if the truthiness of the result can lead to a query, a read of
   * resource data or any write, use `can` (which logs), never this. The
   * allow-list test pins that rule at the call sites it knows about. It takes
   * no ownership grant on purpose: a grant widens access, so it never answers
   * a quiet probe.
   */
  canShow: (request: AccessRequest) => Promise<boolean>;
};

export type AdminScreenOutcome<TData> =
  | { state: "allowed"; data: TData; auth: AuthorizedScreenAccess }
  /**
   * The chokepoint refused. `status` is the decision's own — 403 for a policy
   * refusal, and NOT flattened, because a screen that wants to say something
   * more specific later should not have to re-derive it.
   */
  | {
      state: "denied";
      status: number;
      /**
       * The refusal's own error code when a caller can act on it — today only
       * `MFA_ENROLMENT_REQUIRED` (ADR-0141), so a screen can say "enrol" instead
       * of "forbidden". Absent for every other refusal.
       */
      code?: string;
    }
  /** The transaction never ran, or `load` threw. NOT a denial. */
  | { state: "error" };

export type AdminScreenConfig<TData> = {
  /** The resolved session. `null` cannot happen behind the SSR guard, but see below. */
  ssr: SsrContext;
  /**
   * REQUIRED, no default — the same reasoning `defineTenantRoute` writes down.
   * Screens are `"interactive"` unless they run a genuinely heavy report.
   */
  workClass: WorkClass;
  queueTimeoutMs?: number;
  /**
   * The screen's ENTRY permission: what it takes to see the page at all.
   *
   * An ARRAY means any-of — allowed when at least one is allowed. That is not a
   * convenience: eight consoles (`sync`, `domain-events`, `reporting`, …) show
   * panels that are independently readable and have always refused the page
   * only when EVERY panel is refused. Forcing a single entry on them would deny
   * an operator who legitimately holds one panel's read and not another's — a
   * real narrowing of access dressed up as a refactor.
   *
   * An EMPTY array denies. "No request authorizes this page" must never read as
   * "any request does"; the same fail-closed reasoning as an unresolvable
   * platform tenant in `access-guard.ts`.
   */
  authorize: AccessRequest | readonly AccessRequest[];
  authorizeOptions?: {
    hierarchyPort?: BusinessScopeHierarchyPort;
    sodRules?: readonly SoDRuleDescriptor[];
  };
  /** Runs inside the same transaction, only when access was ALLOWED. */
  load: (context: AdminScreenLoadContext) => Promise<TData>;
  /**
   * Called with whatever was thrown, before `{ state: "error" }` is returned.
   * Logging stays with the screen so `logAdminPageError`'s message names the
   * page and carries its correlation id.
   */
  onError: (error: unknown) => void;
  /** Injectable for tests. Defaults to the process-wide pool. */
  sql?: Bun.SQL;
  /** One clock for the whole render. */
  now?: Date;
};

/**
 * The any-of rule, as a pure function over already-evaluated results, so every
 * branch is testable without a database.
 *
 * Kept separate from `loadAdminScreen` deliberately: the interesting part is
 * not "does it call the chokepoint" — the gate proves that — but what it does
 * with N answers, and that is where an off-by-one reads as an access grant.
 */
export function selectEntryOutcome(
  results: readonly AuthorizeResult[]
):
  | { allowed: true; auth: AuthorizedScreenAccess; entry: readonly boolean[] }
  | { allowed: false; status: number; code?: string } {
  // An empty list authorizes nothing. `Array.prototype.some` on `[]` is false
  // and `every` is TRUE — writing this rule as "not every request denied" would
  // hand a screen with no entry request to everyone, which is why it is stated
  // as an explicit early return rather than left to a quantifier.
  if (results.length === 0) return { allowed: false, status: 403 };

  const auth = results.find(
    (result): result is AuthorizedScreenAccess => result.allowed
  );

  if (!auth) {
    // The FIRST request's status: screens list their primary read first, so the
    // status describes the refusal an operator is most likely asking about, and
    // it does not shift with the caller's grant shape.
    const first = results[0]!;

    // A candidate refused for want of an enrolled factor (ADR-0141) was ALLOWED
    // on the merits, which makes it the refusal the caller can fix. It wins over
    // a sibling's plain `ACCESS_DENIED`, whatever order they were listed in —
    // otherwise an any-of screen would tell an unenrolled approver "forbidden"
    // when one click on the enrolment screen would let them in.
    const enrolment = results.find(
      (result) => !result.allowed && result.code === MFA_ENROLMENT_REQUIRED_CODE
    );

    if (enrolment && !enrolment.allowed) {
      return {
        allowed: false,
        status: enrolment.denied.status,
        code: enrolment.code
      };
    }

    return {
      allowed: false,
      status: first.allowed ? 403 : first.denied.status
    };
  }

  return { allowed: true, auth, entry: results.map((r) => r.allowed) };
}

export async function loadAdminScreen<TData>(
  config: AdminScreenConfig<TData>
): Promise<AdminScreenOutcome<TData>> {
  const now = config.now ?? new Date();
  const sql = config.sql ?? getDatabaseClient();

  try {
    return await withTenantOrThrow(
      sql,
      config.ssr.tenantId,
      async (tx): Promise<AdminScreenOutcome<TData>> => {
        const requests = Array.isArray(config.authorize)
          ? (config.authorize as readonly AccessRequest[])
          : [config.authorize as AccessRequest];

        // One memo for the whole render — finding B1.
        //
        // `/admin/blog` makes ELEVEN authorization decisions (its entry plus ten
        // `can()` affordance probes), and each one re-resolved the same session,
        // the same permission set and the same tenant state. Measured against a
        // real database: 89 queries and 89 ms, on ONE reserved `interactive`
        // connection out of eight process-wide.
        //
        // Safe HERE and deliberately not inside `authorizeInTransaction`: a
        // screen render is a read path by construction, so the eleven decisions
        // describe one moment and nothing writes between them. A route that
        // granted a role and then re-authorized would want fresh reads, and it
        // still gets them — it never passes a cache.
        //
        // Only principal-scoped INPUTS are memoised, never a decision: module
        // availability, entitlement, the delegated-write rule, SoD, the policy
        // evaluation and the decision log all run per request, unchanged.
        const readCache = createAuthorizationReadCache();
        const authorizeOptions = { ...config.authorizeOptions, readCache };

        // Every request, not just up to the first allow — see `entry` on
        // `AdminScreenLoadContext` for why the extra evaluations are the point
        // rather than waste. Sequential: `tx` is ONE reserved connection.
        const results: AuthorizeResult[] = [];

        for (const request of requests) {
          results.push(
            await authorizeInTransaction(
              tx,
              config.ssr.tenantId,
              config.ssr.tokenHash,
              now,
              request,
              authorizeOptions
            )
          );
        }

        const outcome = selectEntryOutcome(results);

        if (!outcome.allowed) {
          // The refusals are already recorded — `authorizeInTransaction` writes
          // the decision log itself, which is most of the point of routing
          // screens through it. Nothing is re-derived here.
          return {
            state: "denied",
            status: outcome.status,
            ...(outcome.code ? { code: outcome.code } : {})
          };
        }

        const { auth, entry } = outcome;

        const can = async (
          request: AccessRequest,
          options?: { ownershipGrant?: OwnershipGrant }
        ): Promise<boolean> => {
          // A screen hands `can` to every page generically, so an ownership
          // grant here may only widen a READ guard (Issue #952 re-audit, N-1).
          assertOwnershipGrantAppliesToRead(request, options?.ownershipGrant);

          const secondary = await authorizeInTransaction(
            tx,
            config.ssr.tenantId,
            config.ssr.tokenHash,
            now,
            request,
            options?.ownershipGrant
              ? { ...authorizeOptions, ownershipGrant: options.ownershipGrant }
              : authorizeOptions
          );

          return secondary.allowed;
        };

        // Issue #1965: the ONLY place in the screen path that asks the
        // chokepoint to skip an ALLOW row. Callers promise the result only
        // decides visibility (see `canShow` on `AdminScreenLoadContext`). Only
        // a repeated ALLOW is skipped: the chokepoint logs every deny, MFA
        // refusal and SoD block regardless (`quietAllow && outcome.allowed`),
        // and the entry decision and every endpoint log as before.
        const canShow = async (request: AccessRequest): Promise<boolean> => {
          const secondary = await authorizeInTransaction(
            tx,
            config.ssr.tenantId,
            config.ssr.tokenHash,
            now,
            request,
            { ...authorizeOptions, recordDecision: false }
          );

          return secondary.allowed;
        };

        const data = await config.load({ tx, auth, can, canShow, entry });

        return { state: "allowed", data, auth };
      },
      { workClass: config.workClass, queueTimeoutMs: config.queueTimeoutMs }
    );
  } catch (error) {
    config.onError(error);

    return { state: "error" };
  }
}

/**
 * A screen whose subject IS the caller, and which therefore has no entry
 * permission to evaluate (ADR-0096 §1).
 *
 * ## Why this is a separate function and not a flag on `loadAdminScreen`
 *
 * A boolean like `authorize: "none"` would make the AUTHORIZING helper
 * sometimes not authorize, and every reader of every screen would then have to
 * check which mode a given call is in before believing anything about it. The
 * two operations are genuinely different — one decides access, this one has no
 * access decision to make — so they get different names.
 *
 * `authorize: []` is not the answer either: `selectEntryOutcome` DENIES an empty
 * list, fail-closed and deliberately ("no request authorizes this page" must
 * never read as "any request does"). That rule stays exactly as it is.
 *
 * ## Why not just invent a permission
 *
 * That is the trap the `awcms-abac-guard` skill names. `identity_access.own_account.read` would
 * be an action no migration seeds, so it would deny EVERYONE — tenant owner
 * included — while the call site read as correctly guarded. A person locked out
 * of their own password-change screen is the worst possible place to discover
 * it.
 *
 * ## What this still does
 *
 * Everything except the decision: opens ONE tenant transaction under a declared
 * work class, so RLS applies and the screen cannot open its own; funnels errors
 * through `onError`; and returns the same `error` state so callers degrade
 * identically. There is no `denied` state, because nothing here can deny.
 *
 * ## The bound on its use
 *
 * `tests/admin-screen-self-service.test.ts` enumerates the screens allowed to
 * call it, with a reason each. That list is the control: without it, this
 * function is a way to put an unauthorized screen under `/admin` and still
 * satisfy `access:chokepoint:check`. It is meant to stay one entry long.
 */
export type SelfServiceScreenConfig<TData> = {
  ssr: SsrContext;
  workClass: WorkClass;
  queueTimeoutMs?: number;
  /**
   * Why this screen has no entry permission. REQUIRED, and required to be
   * non-trivial by the test above: a bare flag would let the next caller skip
   * authorization without ever writing down why they may.
   */
  selfServiceReason: string;
  load: (context: { tx: Bun.TransactionSQL }) => Promise<TData>;
  onError: (error: unknown) => void;
  sql?: Bun.SQL;
  now?: Date;
};

export type SelfServiceScreenOutcome<TData> =
  { state: "allowed"; data: TData } | { state: "error" };

export async function loadSelfServiceScreen<TData>(
  config: SelfServiceScreenConfig<TData>
): Promise<SelfServiceScreenOutcome<TData>> {
  const sql = config.sql ?? getDatabaseClient();

  try {
    return await withTenantOrThrow(
      sql,
      config.ssr.tenantId,
      async (tx): Promise<SelfServiceScreenOutcome<TData>> => ({
        state: "allowed",
        data: await config.load({ tx })
      }),
      { workClass: config.workClass, queueTimeoutMs: config.queueTimeoutMs }
    );
  } catch (error) {
    config.onError(error);

    return { state: "error" };
  }
}
