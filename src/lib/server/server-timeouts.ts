/**
 * Connection timeouts of the standalone server.
 *
 * Measured against `node:http` under Bun 1.4.5 (the runtime pinned when measured):
 *
 * - `headersTimeout`, `requestTimeout` and `keepAliveTimeout` are applied, but
 *   the first two only when the server checks its connections, every
 *   `connectionsCheckingInterval` (30 s unless set, so it is set here).
 * - Bun itself closes a connection whose request header is still incomplete
 *   after about 12 s, whatever `headersTimeout` says. A larger value would be a
 *   promise the runtime does not keep, so it is not accepted.
 * - `requestTimeout` bounds the time to RECEIVE a request (header and body). A
 *   response that stays open afterwards, such as a server-sent event stream, is
 *   not cut.
 * - An idle keep-alive connection is closed about 1 s after `keepAliveTimeout`.
 */

export const CONNECTIONS_CHECKING_INTERVAL_MS = 1_000;

type TimeoutSpec = { env: string; fallback: number; min: number; max: number };

export const SERVER_TIMEOUT_SPECS = {
  headersTimeoutMs: {
    env: "APP_HEADERS_TIMEOUT_MS",
    fallback: 10_000,
    min: 1_000,
    max: 12_000
  },
  // The floor leaves room for a route that allows 30 s for a request body.
  requestTimeoutMs: {
    env: "APP_REQUEST_TIMEOUT_MS",
    fallback: 120_000,
    min: 45_000,
    max: 600_000
  },
  keepAliveTimeoutMs: {
    env: "APP_KEEP_ALIVE_TIMEOUT_MS",
    fallback: 5_000,
    min: 1_000,
    max: 600_000
  }
} as const satisfies Record<string, TimeoutSpec>;

export type ServerTimeouts = Record<keyof typeof SERVER_TIMEOUT_SPECS, number>;

/** Invalid values THROW; they do not fall back (as `APP_PROCESS_COUNT` does). */
function read(env: NodeJS.ProcessEnv, spec: TimeoutSpec): number {
  const text = (env[spec.env] ?? "").trim();

  if (text === "") return spec.fallback;

  const value = /^[0-9]+$/.test(text) ? Number(text) : Number.NaN;

  if (!(value >= spec.min && value <= spec.max)) {
    throw new Error(
      `${spec.env}=${JSON.stringify(env[spec.env])} must be a whole number of milliseconds from ${spec.min} to ${spec.max}.`
    );
  }

  return value;
}

export function resolveServerTimeouts(
  env: NodeJS.ProcessEnv = process.env
): ServerTimeouts {
  return {
    headersTimeoutMs: read(env, SERVER_TIMEOUT_SPECS.headersTimeoutMs),
    requestTimeoutMs: read(env, SERVER_TIMEOUT_SPECS.requestTimeoutMs),
    keepAliveTimeoutMs: read(env, SERVER_TIMEOUT_SPECS.keepAliveTimeoutMs)
  };
}

/** Structural, so both `http.Server` and `https.Server` fit. */
export function applyServerTimeouts(
  server: object,
  timeouts: ServerTimeouts
): void {
  Object.assign(server, {
    headersTimeout: timeouts.headersTimeoutMs,
    requestTimeout: timeouts.requestTimeoutMs,
    keepAliveTimeout: timeouts.keepAliveTimeoutMs,
    connectionsCheckingInterval: CONNECTIONS_CHECKING_INTERVAL_MS
  });
}
