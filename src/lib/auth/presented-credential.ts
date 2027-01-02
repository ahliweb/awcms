/**
 * What a presented credential may cost before it is known to be good.
 *
 * Every request that names a tenant and carries any bearer used to open a
 * transaction to find out that the bearer is nobody. Two rules bound that:
 *
 * 1. **Shape.** A value that cannot be a session token or a machine credential
 *    is not looked up. This is not a defence by itself, because a random value
 *    of the right shape is easy to make; it keeps garbage, stale formats and
 *    the token kinds that never authenticate away from the database.
 * 2. **One lane per failing source.** After `FAILED_CREDENTIAL_LIMIT` failed
 *    credentials within a window, a source's further UNKNOWN credentials are
 *    looked up one at a time, with a bounded queue. So a source holds at most
 *    one pool slot with credentials that are likely to fail.
 *
 * ## Why a lane and not a refusal
 *
 * Many people can share one address (an office, a mobile carrier). Refusing the
 * address would let one of them sign everybody else out. A credential that this
 * process verified recently skips the lane, and a new one still gets its turn.
 * Only when the queue is full is a request refused, with `429` and
 * `Retry-After: 1`, and its cookies are left alone.
 *
 * ## Why per process
 *
 * What is protected is this process's connection pool, so the counters live in
 * this process and need no round trip. They hold hashes and rate-limit keys,
 * never a token.
 *
 * ## How it reaches every path
 *
 * `src/middleware.ts` opens the request scope. Whoever reads a credential calls
 * `presentCredential`; the transaction gate in `lib/database/tenant-context.ts`
 * calls `admitPresentedCredential` before it takes a slot; every query that finds
 * a live session or machine credential reports `verifyPresentedCredential`. A route that reads no credential, and
 * every job, is not affected.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import { log } from "../logging/logger";
// Types only: every job imports this file through the transaction gate, and the
// limiter brings the Redis client with it. The middleware hands the counter in.
import type { checkRateLimit } from "../security/rate-limit";
import { parseMachineCredentialToken } from "./machine-credential-token";
import { hashSessionToken, isSessionTokenShaped } from "./session-token";

/** Failed credentials a source may present per window before the lane applies. */
export const FAILED_CREDENTIAL_LIMIT = 30;
const FAILED_CREDENTIAL_WINDOW_MS = 60_000;
/** Requests that may wait for the lane of one source. */
export const FAILED_CREDENTIAL_QUEUE_LIMIT = 20;
const LANE_WAIT_TIMEOUT_MS = 2000;

const VERIFIED_TTL_MS = 15 * 60_000;
const VERIFIED_MAX_ENTRIES = 10_000;
const SLOWED_MAX_ENTRIES = 10_000;

type Presented = {
  hash: string;
  /** Its key in `verified` for the tenant asked last; `null` before that. */
  knownAs: string | null;
  verified: boolean;
  rejected: boolean;
  releaseLane: (() => void) | null;
};
export type CredentialSource = {
  /** The rate-limit key of the source, resolved only if needed. */
  key: () => string;
  count: typeof checkRateLimit;
};
type RequestScope = { source: CredentialSource; presented: Presented | null };
type Lane = { queue: (() => void)[] };

const scope = new AsyncLocalStorage<RequestScope>();
/** Tenant and credential hash to the instant of the last verification, oldest first. */
const verified = new Map<string, number>();
/** Source to the instant its lane stops applying. */
const slowed = new Map<string, number>();
/** Present while somebody holds the lane of that source. */
const lanes = new Map<string, Lane>();

/** True for the two token kinds that can authenticate a request. */
export function isCredentialShaped(token: string): boolean {
  return (
    isSessionTokenShaped(token) || parseMachineCredentialToken(token) !== null
  );
}

/** Runs one request that came from `source`. */
export async function runWithCredentialSource<T>(
  source: CredentialSource,
  fn: () => Promise<T>
): Promise<T> {
  return scope.run({ source, presented: null }, async () => {
    const result = await fn();

    if (result instanceof Response && result.status === 401) {
      rejectPresentedCredential();
    }

    return result;
  });
}

/**
 * Declares the credential this request authenticates with. Returns it, or
 * `null` when it cannot be one, in which case the caller answers as if none had
 * been sent and no transaction is opened.
 */
export function presentCredential(token: string): string | null {
  if (!isCredentialShaped(token)) return null;

  const current = scope.getStore();

  if (current) {
    const hash = hashSessionToken(token);

    // The body boundary and then the route present the same credential.
    if (current.presented?.hash !== hash) {
      current.presented = {
        hash,
        knownAs: null,
        verified: false,
        rejected: false,
        releaseLane: null
      };
    }
  }

  return token;
}

/**
 * A signed request (a sync node, ADR-0200 section 7) is counted and laned like a
 * credential, by the same source. It is never remembered as verified: every
 * request has its own signature, and remembering them would push the session
 * entries out.
 */
export function presentSignedRequest(signature: string): void {
  const current = scope.getStore();

  if (!current) return;

  current.presented = {
    hash: hashSessionToken(`signed:${signature}`),
    knownAs: null,
    verified: false,
    rejected: false,
    releaseLane: null
  };
}

/** The signature of this request holds. Frees the lane of its source. */
export function acceptSignedRequest(): void {
  const presented = scope.getStore()?.presented;

  if (!presented || presented.verified) return;

  presented.verified = true;
  presented.releaseLane?.();
}

function knownKey(tenantId: string | null, tokenHash: string): string {
  return `${tenantId?.toLowerCase() ?? ""}:${tokenHash}`;
}

/** Reported by a credential lookup that found a live row in that tenant. */
export function verifyPresentedCredential(
  tenantId: string,
  tokenHash: string
): void {
  const presented = scope.getStore()?.presented;

  if (!presented || presented.verified || presented.hash !== tokenHash) return;

  const key = knownKey(tenantId, tokenHash);

  presented.verified = true;
  verified.delete(key);
  verified.set(key, Date.now());

  if (verified.size > VERIFIED_MAX_ENTRIES) {
    verified.delete(verified.keys().next().value!);
  }

  presented.releaseLane?.();
}

/** The request ended without the credential being verified. Counts it once. */
export function rejectPresentedCredential(): void {
  const current = scope.getStore();
  const presented = current?.presented;

  if (!current || !presented || presented.verified || presented.rejected) {
    return;
  }

  presented.rejected = true;
  if (presented.knownAs !== null) verified.delete(presented.knownAs);

  const now = Date.now();
  const source = current.source.key();
  const charge = current.source.count(
    `failed-credential:${source}`,
    {
      maxAttempts: FAILED_CREDENTIAL_LIMIT,
      windowMs: FAILED_CREDENTIAL_WINDOW_MS
    },
    now
  );

  if (charge.allowed) return;
  if (!isSlowed(source, now)) {
    log("warning", "security.failed_credentials.source_slowed", {
      moduleKey: "identity_access",
      limit: FAILED_CREDENTIAL_LIMIT,
      windowSec: FAILED_CREDENTIAL_WINDOW_MS / 1000
    });
  }

  slowed.delete(source);
  slowed.set(source, now + charge.retryAfterSec * 1000);

  if (slowed.size > SLOWED_MAX_ENTRIES) {
    slowed.delete(slowed.keys().next().value!);
  }
}

function isSlowed(source: string, now: number): boolean {
  const until = slowed.get(source);

  if (until === undefined) return false;
  if (until > now) return true;

  slowed.delete(source);

  return false;
}

const FREE: { admitted: true; release: () => void } = {
  admitted: true,
  release: () => {}
};

/**
 * Asked before a transaction is opened. Resolves at once for everything except
 * an unknown credential from a slowed source, which waits for its lane.
 */
export async function admitPresentedCredential(
  tenantId: string | null
): Promise<{ admitted: true; release: () => void } | { admitted: false }> {
  const current = scope.getStore();
  const presented = current?.presented;

  if (!current || !presented || presented.verified || presented.releaseLane) {
    return FREE;
  }

  const now = Date.now();
  presented.knownAs = knownKey(tenantId, presented.hash);

  // Cheapest question first: no source is slowed on an ordinary day.
  if (slowed.size === 0) return FREE;

  const verifiedAt = verified.get(presented.knownAs);

  if (verifiedAt !== undefined && now - verifiedAt < VERIFIED_TTL_MS) {
    return FREE;
  }

  const source = current.source.key();

  if (!isSlowed(source, now)) return FREE;
  if (!(await enterLane(source))) return { admitted: false };

  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    presented.releaseLane = null;
    leaveLane(source);
  };

  presented.releaseLane = release;

  return { admitted: true, release };
}

async function enterLane(source: string): Promise<boolean> {
  const lane = lanes.get(source);

  if (!lane) {
    lanes.set(source, { queue: [] });

    return true;
  }

  if (lane.queue.length >= FAILED_CREDENTIAL_QUEUE_LIMIT) return false;

  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      lane.queue.splice(lane.queue.indexOf(admit), 1);
      resolve(false);
    }, LANE_WAIT_TIMEOUT_MS);
    const admit = () => {
      clearTimeout(timer);
      resolve(true);
    };

    lane.queue.push(admit);
  });
}

/** Hands the lane to the next waiter, or removes it. */
function leaveLane(source: string): void {
  const next = lanes.get(source)?.queue.shift();

  if (next) {
    next();
  } else {
    lanes.delete(source);
  }
}

/** Test-only. Never call this from production code. */
export function resetPresentedCredentialsForTests(): void {
  verified.clear();
  slowed.clear();
  lanes.clear();
}
