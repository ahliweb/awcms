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
 *  - The URL and its password are removed from everything the command prints
 *    (`redactProbeSecrets`).
 */

/** The result shape of `openProbeConnection`: `null` when the variable is unset. */
export type ProbeLogin = { usable: boolean; evidence: string };

let connection: Bun.SQL | null = null;

function probeUrl(env: NodeJS.ProcessEnv): string {
  return (env.SECURITY_READINESS_PROBE_DATABASE_URL ?? "").trim();
}

/** `text` with the probe URL and its password replaced. */
export function redactProbeSecrets(
  text: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const url = probeUrl(env);

  if (url === "") return text;

  const secrets = [url];

  try {
    const { password } = new URL(url);

    if (password !== "") {
      secrets.push(password, decodeURIComponent(password));
    }
  } catch {
    // Not a URL: the whole value is redacted above.
  }

  return secrets.reduce(
    (result, secret) => result.split(secret).join("[redacted]"),
    text
  );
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
  const candidate = new Bun.SQL(url, { max: 2, connectionTimeout: 10 });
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

  connection = outcome.login;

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
