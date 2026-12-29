/**
 * The optional privileged login of the BEHAVIOURAL PROBES of
 * `security:readiness` (Issue #2421, owner decision of 2026-12-29).
 *
 * The command runs as the application role (`DATABASE_URL`, `awcms_app`). A
 * probe seeds rows in a rolled-back transaction and assumes the role it checks,
 * which that login cannot do. `SECURITY_READINESS_PROBE_DATABASE_URL` names a
 * second login for those transactions and for nothing else: every other check
 * keeps the application login, and no application or job code reads it.
 *
 *  - Only `probeConnection` hands the login out, and only the probe functions
 *    call it (`tests/security-readiness-probe-connection.test.ts`).
 *  - The login must reach the SAME database as `DATABASE_URL`. Probes of
 *    another database would prove nothing about this one, so a mismatch is a
 *    critical failure and the login is not used.
 *  - Unset, nothing changes: the probes get the connection they were given.
 *  - Statements of that login have a `statement_timeout` and a short
 *    `lock_timeout`. A probe reads an error as "the database refused this", so
 *    a statement cut short is recorded here, whatever the probe made of it, and
 *    fails the probe login check.
 *  - The URL and its password are removed from everything the command prints
 *    (`redactProbeSecrets`).
 */

/** The result shape of `openProbeConnection`: `null` when the variable is unset. */
export type ProbeLogin = { usable: boolean; evidence: string };

/** Session limits of the probe login, in milliseconds. */
export const PROBE_STATEMENT_TIMEOUT_MS = 30_000;
export const PROBE_LOCK_TIMEOUT_MS = 5_000;

/** SQLSTATEs of a statement that was cut short rather than refused. */
const CUT_SHORT = new Set(["57014", "55P03", "40P01"]);

let connection: Bun.SQL | null = null;
const cutShort: string[] = [];

/** SQLSTATEs of the probe statements cut short since the login was opened. */
export function probeStatementsCutShort(): string[] {
  return [...cutShort];
}

function noteCutShort(error: unknown): void {
  const state = String((error as { errno?: unknown } | null)?.errno ?? "");

  if (CUT_SHORT.has(state)) cutShort.push(state);
}

/** Record the SQLSTATE of a failed query; the caller still gets the error. */
function watchResult(result: unknown): unknown {
  const query = result as { then?: unknown } | null;

  if (typeof query?.then !== "function") return result;

  const then = query.then as Promise<unknown>["then"];

  // Replaced on the object itself: a query stays lazy and keeps its identity.
  query.then = function (
    this: Promise<unknown>,
    onFulfilled?: (value: unknown) => unknown,
    onRejected?: (error: unknown) => unknown
  ) {
    return then.call(this, onFulfilled, (error: unknown) => {
      noteCutShort(error);
      if (onRejected) return onRejected(error);
      throw error;
    });
  };

  return result;
}

/** A `begin`/`savepoint` callback that is handed a watched transaction. */
function watchArgument(argument: unknown): unknown {
  if (typeof argument !== "function") return argument;

  return (handle: object) => argument(watch(handle));
}

/** `client` with every query, transaction and savepoint of it watched. */
function watch<T extends object>(client: T): T {
  return new Proxy(client, {
    apply: (target, self, args) =>
      watchResult(
        Reflect.apply(target as (...a: unknown[]) => unknown, self, args)
      ),
    get: (target, key) => {
      const value: unknown = Reflect.get(target, key, target);

      if (typeof value !== "function") return value;

      return (...args: unknown[]) =>
        watchResult(value.apply(target, args.map(watchArgument)));
    }
  });
}

function probeUrl(env: NodeJS.ProcessEnv): string {
  return (env.SECURITY_READINESS_PROBE_DATABASE_URL ?? "").trim();
}

const REDACTED = "[redacted]";

/** Every spelling of the probe URL's secrets. */
function probeSecrets(url: string): string[] {
  const secrets = [url];
  const add = (value: string): void => {
    if (value === "") return;
    secrets.push(value);

    try {
      secrets.push(decodeURIComponent(value));
    } catch {
      // Malformed escape: the raw spelling above is the only one.
    }
  };

  // The `password` query parameter, as written and as decoded.
  for (const match of url.matchAll(/[?&]password=([^&#]*)/g)) add(match[1]!);

  try {
    const parsed = new URL(url);

    add(parsed.password);
    add(parsed.searchParams.get("password") ?? "");
  } catch {
    // Not a URL: the whole value is redacted.
  }

  return secrets.filter((secret) => secret !== "");
}

/** `text` with the probe URL and its password replaced. */
export function redactProbeSecrets(
  text: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const url = probeUrl(env);

  if (url === "") return text;

  // One pass, longest first, the marker among the alternatives: a short
  // password can then not rewrite an existing marker.
  const pattern = [REDACTED, ...probeSecrets(url)]
    .sort((a, b) => b.length - a.length)
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");

  return text
    .replace(new RegExp(pattern, "g"), REDACTED)
    .replace(/([?&]password=)[^&\s"']+/g, `$1${REDACTED}`);
}

/** The connection a probe runs on: the probe login when open, else `fallback`. */
export function probeConnection(fallback: Bun.SQL): Bun.SQL {
  return connection ?? fallback;
}

async function databaseIdentity(db: Bun.SQL): Promise<string> {
  const rows = (await db`
    SELECT concat_ws('/',
             extract(epoch FROM pg_postmaster_start_time()),
             (SELECT oid FROM pg_database WHERE datname = current_database()),
             current_database(), current_schema()) AS identity
  `) as { identity: string }[];

  return rows[0]!.identity;
}

/**
 * A client of `url` when it reaches the same database as `primary`, else null.
 * Whatever is not handed back is closed; errors reach the caller.
 */
async function connectToSameDatabase(
  url: string,
  primary: () => Bun.SQL
): Promise<Bun.SQL | null> {
  const candidate = new Bun.SQL(url, {
    max: 2,
    connectionTimeout: 10,
    connection: {
      statement_timeout: PROBE_STATEMENT_TIMEOUT_MS,
      lock_timeout: PROBE_LOCK_TIMEOUT_MS
    }
  });
  let keep = false;

  try {
    keep =
      (await databaseIdentity(candidate)) ===
      (await databaseIdentity(primary()));

    return keep ? candidate : null;
  } finally {
    if (!keep) await candidate.end();
  }
}

/**
 * Open the probe login, if one is configured. `primary` is the connection every
 * other check uses. Never throws; a login that cannot be used is not kept.
 */
export async function openProbeConnection(
  primary: () => Bun.SQL,
  env: NodeJS.ProcessEnv = process.env
): Promise<ProbeLogin | null> {
  const url = probeUrl(env);

  await closeProbeConnection();
  cutShort.length = 0;

  if (url === "") return null;

  const outcome = await connectToSameDatabase(url, primary).then(
    (login) => ({ login, failure: null }),
    (failure: unknown) => ({ login: null, failure })
  );

  if (outcome.failure !== null) {
    const reason =
      outcome.failure instanceof Error
        ? outcome.failure.message
        : String(outcome.failure);

    return {
      usable: false,
      evidence: redactProbeSecrets(
        `The probe login could not be used: ${reason}.`,
        env
      )
    };
  }

  if (outcome.login === null) {
    return {
      usable: false,
      evidence:
        "SECURITY_READINESS_PROBE_DATABASE_URL does not reach the same database (server, database and schema) as DATABASE_URL, so it is not used: its probes would prove nothing about this database."
    };
  }

  connection = watch(outcome.login);

  return {
    usable: true,
    evidence:
      "SECURITY_READINESS_PROBE_DATABASE_URL reaches the same database as DATABASE_URL; it is used for the rolled-back behavioural probes only."
  };
}

/** Close the probe login; `probeConnection` hands out its fallback again. */
export async function closeProbeConnection(): Promise<void> {
  const open = connection;

  connection = null;
  await open?.end();
}
