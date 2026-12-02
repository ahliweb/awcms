/**
 * Session inactivity bounds per assurance level (#1642, S4 of #1531).
 *
 * NIST SP 800-63B-4: an AAL2 session SHOULD end after at most one hour of
 * inactivity. The defaults are one hour at `aal2` and twelve hours at `aal1`;
 * both are operator-configurable, but only within bounds that keep the control
 * meaningful. A value outside the bounds is a configuration error
 * (`bun run config:validate` refuses it) and, at runtime, falls back to the
 * DEFAULT with one warning — never to "no limit", and never to the
 * out-of-range value.
 *
 * Read per call rather than frozen at module load, like `resolveLoginPolicyConfig`:
 * a test or process manager that changes the environment must take effect.
 */
import { log } from "../../../lib/logging/logger";

export const SESSION_IDLE_ENV = {
  aal1: "AUTH_SESSION_IDLE_TIMEOUT_AAL1_MIN",
  aal2: "AUTH_SESSION_IDLE_TIMEOUT_AAL2_MIN"
} as const;

export const DEFAULT_SESSION_IDLE_MIN = { aal1: 720, aal2: 60 } as const;

/**
 * Inclusive bounds, in minutes. The `aal2` ceiling IS the NIST figure: a
 * deployment may make it stricter, not looser. The floor keeps an operator
 * typo (`1`) from signing everybody out between two clicks.
 */
export const SESSION_IDLE_BOUNDS_MIN = {
  aal1: { min: 5, max: 1440 },
  aal2: { min: 5, max: 60 }
} as const;

/** The activity stamp is rewritten at most this often (seconds). */
export const SESSION_ACTIVITY_STAMP_INTERVAL_SEC = 60;

export type SessionIdlePolicy = { aal1Sec: number; aal2Sec: number };

const warned = new Set<string>();

function resolveLevel(level: "aal1" | "aal2"): number {
  const name = SESSION_IDLE_ENV[level];
  const raw = process.env[name];
  const fallback = DEFAULT_SESSION_IDLE_MIN[level];

  if (raw === undefined || raw.trim() === "") return fallback;

  const { min, max } = SESSION_IDLE_BOUNDS_MIN[level];
  const value = Number(raw);

  if (Number.isInteger(value) && value >= min && value <= max) return value;

  const key = `${name}=${raw}`;

  if (!warned.has(key)) {
    warned.add(key);
    // Echoed deliberately: an operator-set number, never a secret.
    log("warning", "identity_access.session_idle.invalid_env_value", {
      moduleKey: "identity_access",
      envVar: name,
      value: raw,
      fallback,
      reason: `not an integer in [${min}, ${max}] minutes — using the default`
    });
  }

  return fallback;
}

export function resolveSessionIdlePolicy(): SessionIdlePolicy {
  return {
    aal1Sec: resolveLevel("aal1") * 60,
    aal2Sec: resolveLevel("aal2") * 60
  };
}

/** Test-only: clears the warn-once memory. */
export function resetSessionIdleWarningsForTests(): void {
  warned.clear();
}
