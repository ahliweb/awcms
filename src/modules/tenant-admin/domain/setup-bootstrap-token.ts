import { createHash, timingSafeEqual } from "node:crypto";

/**
 * The operator's token for the first setup of a deployment.
 *
 * `POST /api/v1/setup/initialize` runs before any account exists, so nothing
 * about the caller can be checked against the database. The token is what ties
 * the call to whoever controls the server's environment.
 *
 * - `APP_ENV=production`: setup needs a usable `SETUP_BOOTSTRAP_TOKEN` and the
 *   same value in the header. Unset or too short means setup is refused.
 * - Anywhere else: checked only when the variable is set.
 *
 * It travels in a header, not in the body, so that it is checked before the
 * body is read and never mixes with the setup input.
 */
export const SETUP_BOOTSTRAP_TOKEN_ENV = "SETUP_BOOTSTRAP_TOKEN";
export const SETUP_BOOTSTRAP_TOKEN_HEADER = "x-setup-bootstrap-token";

/** `openssl rand -hex 32` gives 64 characters. */
export const SETUP_BOOTSTRAP_TOKEN_MIN_LENGTH = 32;

type EnvBag = Readonly<Record<string, string | undefined>>;

export type SetupBootstrapTokenCheck =
  { allowed: true } | { allowed: false; reason: "not_configured" | "mismatch" };

/** Why a configured value cannot be used in production, or `null` when it can. */
export function describeSetupBootstrapTokenProblem(
  raw: string | undefined
): string | null {
  const value = raw?.trim() ?? "";

  if (value === "") return "not set";

  return value.length < SETUP_BOOTSTRAP_TOKEN_MIN_LENGTH
    ? `shorter than ${SETUP_BOOTSTRAP_TOKEN_MIN_LENGTH} characters`
    : null;
}

const digest = (value: string): Buffer =>
  createHash("sha256").update(value, "utf8").digest();

export function checkSetupBootstrapToken(
  presented: string | null,
  env: EnvBag = process.env as EnvBag
): SetupBootstrapTokenCheck {
  const configured = env[SETUP_BOOTSTRAP_TOKEN_ENV]?.trim() ?? "";

  if (env.APP_ENV?.trim().toLowerCase() === "production") {
    if (describeSetupBootstrapTokenProblem(configured) !== null) {
      return { allowed: false, reason: "not_configured" };
    }
  } else if (configured === "") {
    return { allowed: true };
  }

  // Digests have one length, so the comparison tells nothing about the token's.
  return timingSafeEqual(digest(presented?.trim() ?? ""), digest(configured))
    ? { allowed: true }
    : { allowed: false, reason: "mismatch" };
}
