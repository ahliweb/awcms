import { log } from "../../lib/logging/logger";
import { recordCounter } from "../../lib/observability/metrics-port";
import {
  RATE_LIMIT_UNAVAILABLE_RETRY_AFTER_SEC,
  checkRateLimit,
  checkSharedRateLimit,
  resolveClientIp,
  type RateLimitConfig,
  type RateLimitResult
} from "../../lib/security/rate-limit";
import { recordAuditEvent } from "../logging/application/audit-log";

import { fail } from "./api-response";
import {
  enforceFenceProblem,
  setEnforceFenceGapForTests
} from "./route-rate-limit-contract-gap";

/**
 * ADR-0193 — the default per-principal rate limit of the authenticated route
 * factories (`defineTenantRoute`, `defineSelfServiceTenantRoute`,
 * `defineClientCredentialTenantRoute`).
 *
 * Step 1 of the migration plan: the MECHANISM, with no behavior change. The
 * mode defaults to `report`, in which the limiter counts and logs what it WOULD
 * refuse and refuses nothing. Enforcement is a later, per-class decision of the
 * owner after reading real distributions.
 *
 * ## Where it runs
 *
 * After authorization ALLOWED the request, before the handler, inside the
 * tenant transaction (ADR-0193 section 5): a denied request never charges, and
 * a 429 never records an idempotency row.
 *
 * ## What it does NOT cover (step 1)
 *
 * `defineClientCredentialTenantRoute` does not charge. Its route authenticates
 * the client itself inside the handler, so there is no authenticated principal
 * at charge time, and ADR-0193 section 5 forbids charging before the principal
 * is known (a bucket keyed by an unverified identity lets an unauthenticated
 * caller spend or create allowances). Its only user,
 * `auth/session-handoff/redeem`, already has a stricter per-source limiter.
 * Step 2 gives that factory a reasoned opt-out.
 *
 * ## It never fails a request in `report` mode
 *
 * Every step of the charge is inside a try/catch. An error is logged and the
 * request is served; in `enforce` mode `costly_write` answers 503 (the class
 * policy) and the other classes fail open.
 *
 * ## Two budgets per person (step 1, deliberate)
 *
 * The principal is a `user` (tenant user id) on `defineTenantRoute` and an
 * `identity` (the session's identity id) on `defineSelfServiceTenantRoute`, so
 * one person has a separate allowance per class on each of the two factories
 * (effectively doubled). The keys are NOT unified in step 1; the self-service
 * lookup is the cheapest principal available and a tenant-user lookup would add
 * queries. Only a `user` principal is recorded as the audit actor.
 *
 * ## Enforce is fenced at runtime too
 *
 * `readEffectiveRouteRateLimitSettings` clamps `enforce` to `report` (and logs
 * one structured error per process) while the committed 429 gap is above zero,
 * so a deploy that skipped `config:validate` still cannot refuse requests the
 * contract does not describe (ADR-0193 amendment).
 *
 * ## The key
 *
 * `route-default:{tenantId}:{principalKind}:{principalId}:{class}`, never the
 * token or its hash. `costly_write` also carries the method and route template.
 */

export const ROUTE_RATE_CLASSES = [
  "write",
  "sensitive_write",
  "costly_write",
  "heavy_read",
  "machine_bulk"
] as const;

export type RouteRateClass = (typeof ROUTE_RATE_CLASSES)[number];

/**
 * The `rateLimit` field of a factory route config (ADR-0193 section 7).
 *
 * Three shapes, so a typo or a half-declared override is a compile error:
 * an opt-out (with its reason), a class declaration, or a class plus a `max`
 * override that must carry a `reason`. The reason RULES (minimum length,
 * placeholders, the ledger) are step 2 and are not enforced here.
 */
export type RouteRateLimitConfig =
  | {
      /** Why this route must not be limited by default. */
      optOut: string;
      class?: undefined;
      max?: undefined;
      reason?: undefined;
    }
  | {
      optOut?: undefined;
      class?: RouteRateClass;
      max?: undefined;
      reason?: undefined;
    }
  | {
      optOut?: undefined;
      class?: RouteRateClass;
      /** Replaces the class budget for this route. */
      max: number;
      /** Why this route needs more (or less) than the class default. */
      reason: string;
    };

export const DEFAULT_ROUTE_WRITE_RATE_LIMIT_MAX = 120;
export const DEFAULT_ROUTE_SENSITIVE_WRITE_RATE_LIMIT_MAX = 20;
export const DEFAULT_ROUTE_COSTLY_WRITE_RATE_LIMIT_MAX = 10;
export const DEFAULT_ROUTE_HEAVY_READ_RATE_LIMIT_MAX = 30;
export const DEFAULT_ROUTE_MACHINE_BULK_RATE_LIMIT_MAX = 600;
export const DEFAULT_ROUTE_RATE_LIMIT_WINDOW_SEC = 60;

export type RouteRateLimitMode = "report" | "enforce";

export type RouteRateLimitSettings = {
  mode: RouteRateLimitMode;
  windowSec: number;
  budgets: Record<RouteRateClass, number>;
};

function parseCeiling(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim();

  if (!trimmed) return fallback;

  const parsed = Number.parseInt(trimmed, 10);

  return Number.isInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

/**
 * Reads the named parameters. Every variable is written out in full (never
 * `env[name]`) so `config:env:coverage:check` sees it. A malformed mode reads
 * as `report`, the mode that refuses nothing; `config:validate` is what rejects
 * the typo.
 */
export function readRouteRateLimitSettings(
  env: NodeJS.ProcessEnv = process.env
): RouteRateLimitSettings {
  const mode: RouteRateLimitMode =
    env.ROUTE_RATE_LIMIT_MODE?.trim().toLowerCase() === "enforce"
      ? "enforce"
      : "report";

  return {
    mode,
    windowSec: parseCeiling(
      env.ROUTE_RATE_LIMIT_WINDOW_SEC,
      DEFAULT_ROUTE_RATE_LIMIT_WINDOW_SEC
    ),
    budgets: {
      write: parseCeiling(
        env.ROUTE_WRITE_RATE_LIMIT_MAX,
        DEFAULT_ROUTE_WRITE_RATE_LIMIT_MAX
      ),
      sensitive_write: parseCeiling(
        env.ROUTE_SENSITIVE_WRITE_RATE_LIMIT_MAX,
        DEFAULT_ROUTE_SENSITIVE_WRITE_RATE_LIMIT_MAX
      ),
      costly_write: parseCeiling(
        env.ROUTE_COSTLY_WRITE_RATE_LIMIT_MAX,
        DEFAULT_ROUTE_COSTLY_WRITE_RATE_LIMIT_MAX
      ),
      heavy_read: parseCeiling(
        env.ROUTE_HEAVY_READ_RATE_LIMIT_MAX,
        DEFAULT_ROUTE_HEAVY_READ_RATE_LIMIT_MAX
      ),
      machine_bulk: parseCeiling(
        env.ROUTE_MACHINE_BULK_RATE_LIMIT_MAX,
        DEFAULT_ROUTE_MACHINE_BULK_RATE_LIMIT_MAX
      )
    }
  };
}

let warnedAboutFence = false;

/** Test-only: the 429 gap the runtime fence sees (`null` restores the committed constant). Cannot be set from the environment. */
export function setRouteRateLimitFenceGapForTests(gap: number | null): void {
  setEnforceFenceGapForTests(gap);
  warnedAboutFence = false;
}

/**
 * The settings the RUNTIME uses: `enforce` is clamped to `report` while the
 * contract fence is closed. `config:validate` and `security:readiness` read the
 * raw settings so they can report the refusal.
 */
export function readEffectiveRouteRateLimitSettings(
  env: NodeJS.ProcessEnv = process.env
): RouteRateLimitSettings {
  const settings = readRouteRateLimitSettings(env);

  if (settings.mode !== "enforce") return settings;

  const fence = enforceFenceProblem();

  if (!fence) return settings;

  if (!warnedAboutFence) {
    warnedAboutFence = true;
    log("error", "security.route_rate_limit.enforce_fenced", {
      reason: fence
    });
  }

  return { ...settings, mode: "report" };
}

/**
 * A strict `YYYY-MM-DD` calendar date as epoch milliseconds (UTC midnight), or
 * `null`. `Date.parse` alone accepts far too much ("soon" aside, "1", "2027",
 * locale strings), which would make the readiness deadline unpredictable.
 */
export function parseStrictIsoDate(raw: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);

  if (!match) return null;

  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const back = new Date(ms).toISOString().slice(0, 10);

  return back === raw ? ms : null;
}

/**
 * Cross-checks of the effective budgets, shared by `config:validate`. A
 * `costly_write` or `sensitive_write` ceiling above the `write` ceiling is
 * nonsensical: the class exists to be tighter.
 */
export function routeRateLimitBudgetProblems(
  settings: RouteRateLimitSettings
): string[] {
  const problems: string[] = [];
  const { budgets } = settings;

  for (const tighter of ["costly_write", "sensitive_write"] as const) {
    if (budgets[tighter] > budgets.write) {
      problems.push(
        `The ${tighter} route rate limit (${budgets[tighter]}) is above the write ceiling (${budgets.write}); that class exists to be tighter than an ordinary write.`
      );
    }
  }

  return problems;
}

/**
 * The effective class of a request, or `null` when the factory does not limit
 * it. Derived from the method unless the route declares one, so existing routes
 * need no edit: `GET`/`HEAD` are not limited unless the route declares a class
 * (a heavy read opts in); a machine credential on a mutation is `machine_bulk`
 * unless the route declares a stricter class.
 */
export function resolveRouteRateClass(input: {
  method: string;
  declared?: RouteRateClass;
  viaMachineCredential?: boolean;
}): RouteRateClass | null {
  if (input.declared) {
    if (input.declared === "write" && input.viaMachineCredential) {
      return "machine_bulk";
    }

    return input.declared;
  }

  const method = input.method.toUpperCase();

  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return null;
  }

  return input.viaMachineCredential ? "machine_bulk" : "write";
}

export type RouteRatePrincipal = {
  kind: "user" | "identity" | "machine";
  /** A tenant user id (or, on the self-service factory, the session's identity id) or a machine credential id. Never a token or its hash. */
  id: string;
};

export function routeRateLimitKey(input: {
  tenantId: string;
  principal: RouteRatePrincipal;
  class: RouteRateClass;
  method: string;
  routeTemplate: string;
}): string {
  const base = `route-default:${input.tenantId}:${input.principal.kind}:${input.principal.id}:${input.class}`;

  // Two provider-costing endpoints are two spending decisions.
  return input.class === "costly_write"
    ? `${base}:${input.method.toUpperCase()}:${input.routeTemplate}`
    : base;
}

/** A principal reference that is safe to log: enough to correlate, not to look up. */
export function maskPrincipalId(id: string): string {
  return id.length <= 8 ? `${id.slice(0, 2)}...` : `${id.slice(0, 8)}...`;
}

export type RouteRateLimitDeps = {
  settings?: RouteRateLimitSettings;
  now?: number;
  check?: (
    key: string,
    config: RateLimitConfig,
    now: number,
    options: {
      onBackendError: "local" | "deny";
      onBackendFailure: () => void;
    }
  ) => Promise<RateLimitResult>;
  /** Once per principal per window; defaults to a shared counter of one. */
  firstInWindowShared?: (
    key: string,
    windowMs: number,
    now: number
  ) => Promise<boolean>;
  recordAudit?: typeof recordAuditEvent;
};

export type RouteRateLimitInput = {
  tenantId: string;
  principal: RouteRatePrincipal;
  class: RouteRateClass;
  method: string;
  /** Astro's static route pattern (`/api/v1/things/[id]`), never a concrete path. */
  routeTemplate: string;
  /** Per-route override (already reasoned in the route config). */
  max?: number;
  clientIp: string;
  /** The tenant transaction, for the audit row of an enforced sensitive/costly refusal. */
  tx: Bun.TransactionSQL;
  correlationId?: string;
};

async function defaultCheck(
  key: string,
  config: RateLimitConfig,
  now: number,
  options: {
    onBackendError: "local" | "deny";
    onBackendFailure: () => void;
  }
): Promise<RateLimitResult> {
  return checkSharedRateLimit(key, config, now, options);
}

async function defaultFirstInWindowShared(
  key: string,
  windowMs: number,
  now: number
): Promise<boolean> {
  const result = await checkSharedRateLimit(
    key,
    { maxAttempts: 1, windowMs },
    now,
    { onBackendError: "local" }
  );

  return result.allowed;
}

/** Log sampling is per process: a log line needs no cross-instance agreement. */
function firstInWindowLocal(
  key: string,
  windowMs: number,
  now: number
): boolean {
  return checkRateLimit(key, { maxAttempts: 1, windowMs }, now).allowed;
}

/**
 * Charges the default budget and decides. Returns a `Response` only to refuse
 * (`429`, or `503` for `costly_write` when the shared counter is down), and
 * only in `enforce` mode: `report` mode records what would have happened and
 * returns `undefined`.
 */
export async function applyRouteRateLimit(
  input: RouteRateLimitInput,
  deps: RouteRateLimitDeps = {}
): Promise<Response | undefined> {
  const settings = deps.settings ?? readEffectiveRouteRateLimitSettings();
  const now = deps.now ?? Date.now();
  const windowMs = settings.windowSec * 1000;
  const max = input.max ?? settings.budgets[input.class];
  const key = routeRateLimitKey(input);
  const failClosed = input.class === "costly_write";

  let backendFailed = false;
  let result: RateLimitResult;

  try {
    result = await (deps.check ?? defaultCheck)(
      key,
      { maxAttempts: max, windowMs },
      now,
      {
        onBackendError: failClosed ? "deny" : "local",
        onBackendFailure: () => {
          backendFailed = true;
        }
      }
    );
  } catch (error) {
    // The limiter itself threw (not a Redis error, which it handles). Report
    // mode never fails a request; enforce mode follows the class policy.
    log("error", "security.route_rate_limit.check_failed", {
      class: input.class,
      mode: settings.mode,
      error: error instanceof Error ? error.name : "unknown"
    });

    if (settings.mode !== "enforce" || !failClosed) return undefined;

    result = {
      allowed: false,
      retryAfterSec: RATE_LIMIT_UNAVAILABLE_RETRY_AFTER_SEC,
      unavailable: true
    };
  }

  if (backendFailed && !failClosed) {
    recordCounter("route_rate_limit_decisions_total", {
      class: input.class,
      outcome: "degraded_local"
    });
  }

  if (result.allowed) return undefined;

  const unavailable = result.unavailable === true;
  const enforce = settings.mode === "enforce";

  recordCounter("route_rate_limit_decisions_total", {
    class: input.class,
    outcome: !enforce
      ? "allowed_report_only"
      : unavailable
        ? "closed_unavailable"
        : "refused"
  });

  // One line per principal per window, so a loop cannot flood the log. The
  // client address is recorded for forensics; never the token or its hash.
  if (firstInWindowLocal(`${key}:log`, windowMs, now)) {
    log(
      "warning",
      enforce
        ? "security.route_rate_limit.refused"
        : "security.route_rate_limit.would_refuse",
      {
        class: input.class,
        outcome: unavailable ? "unavailable" : "over_budget",
        mode: settings.mode,
        method: input.method.toUpperCase(),
        routeTemplate: input.routeTemplate,
        principalKind: input.principal.kind,
        principalRef: maskPrincipalId(input.principal.id),
        clientAddress: input.clientIp,
        windowSec: settings.windowSec
      }
    );
  }

  if (!enforce) return undefined;

  // Plain write refusals are log and metric only; sensitive and costly ones are
  // audit events, once per principal per window (ADR-0193 section 9).
  if (
    !unavailable &&
    (input.class === "sensitive_write" || input.class === "costly_write")
  ) {
    const first = await (
      deps.firstInWindowShared ?? defaultFirstInWindowShared
    )(`${key}:audit`, windowMs, now);

    if (first) {
      try {
        // A savepoint, so a failed INSERT cannot abort the request's own
        // transaction (the 429 is COMMITTED, and so is whatever the factory
        // already wrote).
        await input.tx.savepoint((sp) =>
          (deps.recordAudit ?? recordAuditEvent)(sp, {
            tenantId: input.tenantId,
            actorTenantUserId:
              input.principal.kind === "user" ? input.principal.id : undefined,
            moduleKey: "security",
            action: "route_rate_limited",
            resourceType: "route_rate_limit",
            severity: "warning",
            message: "A route rate limit refused a request.",
            attributes: {
              class: input.class,
              method: input.method.toUpperCase(),
              routeTemplate: input.routeTemplate,
              principalKind: input.principal.kind,
              principalRef: maskPrincipalId(input.principal.id),
              windowSec: settings.windowSec
            },
            correlationId: input.correlationId
          })
        );
      } catch (error) {
        log("error", "security.route_rate_limit.audit_failed", {
          class: input.class,
          error: error instanceof Error ? error.name : "unknown"
        });
      }
    }
  }

  if (unavailable) {
    return fail(
      503,
      "RATE_LIMIT_UNAVAILABLE",
      "Rate limiting is temporarily unavailable. Try again shortly.",
      {},
      undefined,
      { "Retry-After": String(RATE_LIMIT_UNAVAILABLE_RETRY_AFTER_SEC) }
    );
  }

  return fail(429, "RATE_LIMITED", "Too many requests.", {}, undefined, {
    "Retry-After": String(result.retryAfterSec)
  });
}

/**
 * The factory-facing wrapper: resolves the class from the route config and the
 * request, skips an opt-out and an unlimited method without touching Redis, and
 * names the principal.
 */
export async function chargeFactoryRouteRateLimit(
  input: {
    config: RouteRateLimitConfig | undefined;
    request: Request;
    /** Astro's `context.routePattern`; absent only in a unit-test context. */
    routePattern: string | undefined;
    clientAddress: string | undefined;
    tenantId: string;
    /** Resolves the principal; may query. Called only when a class applies. */
    resolvePrincipal: () => Promise<RouteRatePrincipal | null>;
    tx: Bun.TransactionSQL;
    correlationId?: string;
  },
  deps: RouteRateLimitDeps = {}
): Promise<Response | undefined> {
  if (input.config?.optOut) return undefined;

  const declared = input.config?.class;

  // A method the factory does not limit costs nothing: no principal lookup,
  // no Redis round trip.
  if (
    !declared &&
    resolveRouteRateClass({ method: input.request.method }) === null
  ) {
    return undefined;
  }

  try {
    const principal = await input.resolvePrincipal();

    if (!principal) return undefined;

    const rateClass = resolveRouteRateClass({
      method: input.request.method,
      declared,
      viaMachineCredential: principal.kind === "machine"
    });

    if (!rateClass) return undefined;

    return await applyRouteRateLimit(
      {
        tenantId: input.tenantId,
        principal,
        class: rateClass,
        method: input.request.method,
        routeTemplate: input.routePattern ?? "unknown",
        max: input.config?.max,
        clientIp: resolveClientIp(input.request, input.clientAddress),
        tx: input.tx,
        correlationId: input.correlationId
      },
      deps
    );
  } catch (error) {
    // tx-swallow-ok: every statement this try runs on the request transaction
    // is inside a savepoint (the principal lookup in tenant-route.ts and the
    // audit insert above), so a failure here leaves the transaction usable.
    // Principal resolution or the limiter threw. Never fail the request on the
    // limiter's account: log and serve it (ADR-0193, report mode).
    log("error", "security.route_rate_limit.charge_failed", {
      error: error instanceof Error ? error.name : "unknown"
    });

    // Enforce mode follows the class backend-error policy: only a declared
    // `costly_write` fails closed.
    const mode = (deps.settings ?? readEffectiveRouteRateLimitSettings()).mode;

    return mode === "enforce" && declared === "costly_write"
      ? fail(
          503,
          "RATE_LIMIT_UNAVAILABLE",
          "Rate limiting is temporarily unavailable. Try again shortly.",
          {},
          undefined,
          { "Retry-After": String(RATE_LIMIT_UNAVAILABLE_RETRY_AFTER_SEC) }
        )
      : undefined;
  }
}

/** The slice of an `authorizeInTransaction` ALLOW that names the principal. */
export type RouteRateLimitAuth = {
  context: {
    tenantUserId: string;
    viaMachineCredential?: boolean;
    machineCredentialId?: string | null;
    correlationId?: string;
  };
};

/**
 * The principal of an ALLOWED request: the machine credential id for a machine
 * principal, the tenant user id otherwise. Never a token or its hash. One
 * definition for the factory and for `checkRouteRateLimit`, so both key a
 * person the same way.
 */
export function principalFromAuth(
  auth: RouteRateLimitAuth
): RouteRatePrincipal {
  return auth.context.viaMachineCredential
    ? {
        kind: "machine",
        id: auth.context.machineCredentialId ?? auth.context.tenantUserId
      }
    : { kind: "user", id: auth.context.tenantUserId };
}

/**
 * ADR-0193 migration step 4: the explicit limiter call for a write handler that
 * opens its own authentication chain and cannot move onto `defineTenantRoute`
 * yet. It is `chargeFactoryRouteRateLimit` with the principal taken from the
 * ALLOWED decision, so there is one charging path, one set of budgets, one mode
 * switch (`ROUTE_RATE_LIMIT_MODE`) and one refusal shape for factory and
 * hand-rolled routes.
 *
 * Call it INSIDE the tenant transaction, right after `authorizeInTransaction`
 * ALLOWED the request (a denied request never charges) and BEFORE the
 * idempotency lookup and any held input refusal (a replay is still a request):
 *
 * ```ts
 * const limited = await checkRouteRateLimit({
 *   rateLimit: { class: "costly_write" },
 *   request, routePattern, clientAddress, tenantId, auth, tx
 * });
 * if (limited) return limited;
 * ```
 *
 * `routePattern` is Astro's `context.routePattern`. A route that calls this is
 * a ledgered exception (`ROUTE_RATE_LIMIT_HELPER_LEDGER`) until it migrates.
 */
export async function checkRouteRateLimit(
  input: {
    /** The class declaration, written as a literal so the contract gates can read it. */
    rateLimit?: RouteRateLimitConfig;
    request: Request;
    routePattern: string | undefined;
    clientAddress: string | undefined;
    tenantId: string;
    auth: RouteRateLimitAuth;
    tx: Bun.TransactionSQL;
  },
  deps: RouteRateLimitDeps = {}
): Promise<Response | undefined> {
  return chargeFactoryRouteRateLimit(
    {
      config: input.rateLimit,
      request: input.request,
      routePattern: input.routePattern,
      clientAddress: input.clientAddress,
      tenantId: input.tenantId,
      resolvePrincipal: async () => principalFromAuth(input.auth),
      tx: input.tx,
      correlationId: input.auth.context.correlationId
    },
    deps
  );
}
