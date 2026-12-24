import { describe, expect, test } from "bun:test";

import {
  buildDedicatedRoleClient,
  closeDatabaseClients,
  getDatabaseClient,
  getJobAppDatabaseClient,
  getSetupDatabaseClient,
  getWorkerDatabaseClient
} from "../src/lib/database/client";
import {
  directProbeOf,
  markClientPooled,
  setDirectProbe
} from "../src/lib/database/pooled-client-registry";
import { validateEnv } from "../scripts/validate-env";
import {
  WorkerPoolerModeError,
  assertNoPoolerAnswers,
  assertWorkerConnectionNotPooled,
  looksLikePoolerUrl,
  workerPoolerViolation
} from "../src/lib/database/worker-pooler-guard";
import { acquireAdvisoryLock } from "../src/lib/jobs/advisory-lock";
import { runJob } from "../src/lib/jobs/job-runner";
import { applyJobExitCode, isJobResultOk } from "../src/lib/jobs/job-runner";
import { classifyError } from "../src/lib/jobs/retry-classification";

const DIRECT = "postgres://awcms_worker:pw@db.internal:5432/awcms";
const POOLED = "postgres://awcms_app:pw@pgbouncer:6432/awcms";

/** Lazy `Bun.SQL` clients: constructing one opens no connection. */
function client(url: string): Bun.SQL {
  return new Bun.SQL(url, { max: 2 });
}

/** Runs with exactly these env vars set (others cleared), then restores them and closes the shared pools. */
async function withEnv<T>(
  vars: Record<string, string | undefined>,
  run: () => T | Promise<T>
): Promise<T> {
  const names = [
    "DATABASE_URL",
    "WORKER_DATABASE_URL",
    "SETUP_DATABASE_URL",
    "APP_DIRECT_DATABASE_URL",
    "DATABASE_PGBOUNCER"
  ];
  const previous = names.map((name) => process.env[name]);

  for (const name of names) delete process.env[name];
  for (const [name, value] of Object.entries(vars)) {
    if (value !== undefined) process.env[name] = value;
  }

  try {
    return await run();
  } finally {
    await closeDatabaseClients();
    names.forEach((name, i) => {
      if (previous[i] === undefined) delete process.env[name];
      else process.env[name] = previous[i];
    });
  }
}

describe("workerPoolerViolation (Issue #1973)", () => {
  test("the worker fell back to the pooled web connection under DATABASE_PGBOUNCER=true", async () => {
    await withEnv(
      {
        DATABASE_PGBOUNCER: "true",
        DATABASE_URL: "postgres://awcms_app:pw@db.internal:7000/awcms"
      },
      () => {
        expect(workerPoolerViolation(getWorkerDatabaseClient())).toContain(
          "DATABASE_PGBOUNCER=true"
        );
      }
    );
  });

  test("web through PgBouncer with a direct WORKER_DATABASE_URL is accepted", async () => {
    await withEnv(
      {
        DATABASE_PGBOUNCER: "true",
        DATABASE_URL: POOLED,
        WORKER_DATABASE_URL: DIRECT
      },
      () => {
        expect(workerPoolerViolation(getWorkerDatabaseClient())).toBeNull();
        // The web client of the same process is pooled and is not a worker.
        expect(workerPoolerViolation(getDatabaseClient())).not.toBeNull();
      }
    );
  });

  test("without the flag a worker that falls back to a direct DATABASE_URL is accepted", async () => {
    await withEnv({ DATABASE_URL: DIRECT }, () => {
      expect(workerPoolerViolation(getWorkerDatabaseClient())).toBeNull();
    });
  });

  test("an app-client job: pooled DATABASE_URL on a non-default endpoint is refused when marked", async () => {
    await withEnv(
      {
        DATABASE_PGBOUNCER: "true",
        DATABASE_URL: "postgres://awcms_app:pw@pool.internal:7000/awcms",
        WORKER_DATABASE_URL: DIRECT
      },
      () => {
        expect(workerPoolerViolation(getDatabaseClient())).toContain(
          "pooled web connection"
        );
        // The direct worker connection of the same process still runs.
        expect(workerPoolerViolation(getWorkerDatabaseClient())).toBeNull();
      }
    );
  });

  test("an app-client job on a direct DATABASE_URL without the flag runs", async () => {
    await withEnv({ DATABASE_URL: DIRECT }, () => {
      expect(workerPoolerViolation(getDatabaseClient())).toBeNull();
    });
  });

  test("the pooled mark holds even when the endpoint cannot be read", () => {
    const unreadable = { options: {} } as unknown as Bun.SQL;

    expect(workerPoolerViolation(unreadable)).toBeNull();
    markClientPooled(unreadable);
    expect(workerPoolerViolation(unreadable)).not.toBeNull();
  });

  test("a worker connection on a PgBouncer endpoint is a violation even without the flag", () => {
    expect(workerPoolerViolation(client(POOLED))).toContain("PgBouncer");
  });

  test("a direct deployment without the flag is accepted", () => {
    expect(workerPoolerViolation(client(DIRECT))).toBeNull();
  });

  test("URL heuristic: port 6432 or pgbouncer host", () => {
    expect(looksLikePoolerUrl("postgres://u:p@db:6432/x")).toBe(true);
    expect(looksLikePoolerUrl("postgres://u:p@pgbouncer-1.svc/x")).toBe(true);
    expect(looksLikePoolerUrl("postgres://u:p@db:5432/x")).toBe(false);
    expect(looksLikePoolerUrl("not a url")).toBe(false);
  });

  test("the error never echoes a URL or credential", () => {
    try {
      assertWorkerConnectionNotPooled(client(POOLED));
      throw new Error("expected a refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(WorkerPoolerModeError);

      const message = (error as Error).message;

      expect(message).not.toContain("pw@");
      expect(message).not.toContain("awcms_app");
      expect(message).not.toContain("postgres://");
    }
  });
});

describe("runJob fails closed in PgBouncer mode (Issue #1973)", () => {
  const definition = {
    name: "test:pooler-guard",
    handler: async () => {
      throw new Error("the handler must not run");
    }
  } as never;

  // `reserve` would throw if the guard let execution reach the database; the
  // refusal must happen before any connection is reserved.
  const pooledSql = client(POOLED);

  pooledSql.reserve = (() => {
    throw new Error("the database must not be touched when the guard refuses");
  }) as never;

  test("acquireAdvisoryLock throws before reserving a connection", async () => {
    await expect(acquireAdvisoryLock(pooledSql, "x")).rejects.toBeInstanceOf(
      WorkerPoolerModeError
    );
  });

  test("runJob returns a failed, not_retryable result and a non-zero exit code", async () => {
    const previous = process.exitCode;
    const result = await runJob(definition, {
      sql: pooledSql
    });

    expect(result.status).toBe("failed");
    expect(result.retryClassification).toBe("not_retryable");
    expect(result.detail).toContain("PgBouncer");
    expect(isJobResultOk(result)).toBe(false);

    applyJobExitCode(result);
    expect(process.exitCode).toBe(1);
    process.exitCode = previous ?? 0;
  });

  test("classifyError treats the refusal as a configuration error", () => {
    expect(classifyError(new WorkerPoolerModeError("x"))).toBe("not_retryable");
  });
});

describe("config:validate worker + PgBouncer (Issue #1973)", () => {
  const base = {
    APP_ENV: "development",
    APP_URL: "http://localhost:4321",
    DATABASE_URL: "postgres://awcms:awcms_password@localhost:5432/awcms"
  } as Record<string, string | undefined>;

  test("fails when workers would use the pooled connection", () => {
    const problems = validateEnv({ ...base, DATABASE_PGBOUNCER: "true" });

    expect(problems.some((p) => p.includes("PgBouncer"))).toBe(true);
  });

  test("passes for web PgBouncer with direct WORKER_DATABASE_URL and APP_DIRECT_DATABASE_URL", () => {
    expect(
      validateEnv({
        ...base,
        DATABASE_PGBOUNCER: "true",
        WORKER_DATABASE_URL: DIRECT,
        APP_DIRECT_DATABASE_URL: DIRECT
      })
    ).toEqual([]);
  });

  test("fails (Issue #2102) when only the app-role jobs lack a direct connection", () => {
    const problems = validateEnv({
      ...base,
      DATABASE_PGBOUNCER: "true",
      WORKER_DATABASE_URL: DIRECT
    });

    expect(problems.some((p) => p.includes("APP_DIRECT_DATABASE_URL"))).toBe(
      true
    );
    expect(problems.join("\n")).not.toContain("pw@");
  });

  test("fails when APP_DIRECT_DATABASE_URL points at PgBouncer", () => {
    const problems = validateEnv({
      ...base,
      DATABASE_PGBOUNCER: "true",
      WORKER_DATABASE_URL: DIRECT,
      APP_DIRECT_DATABASE_URL: POOLED
    });

    expect(
      problems.some((p) => p.includes("APP_DIRECT_DATABASE_URL points at"))
    ).toBe(true);
  });

  test("without the flag APP_DIRECT_DATABASE_URL is not required", () => {
    expect(validateEnv({ ...base })).toEqual([]);
  });
});

describe("app-role jobs get a direct connection (Issue #2102)", () => {
  const APP_DIRECT = "postgres://awcms_app:pw@db.internal:5432/awcms";

  test("PgBouncer profile without APP_DIRECT_DATABASE_URL: refused (fail closed)", async () => {
    await withEnv(
      {
        DATABASE_PGBOUNCER: "true",
        DATABASE_URL: POOLED,
        WORKER_DATABASE_URL: DIRECT
      },
      () => {
        expect(
          workerPoolerViolation(
            getJobAppDatabaseClient(process.env.APP_DIRECT_DATABASE_URL)
          )
        ).toContain("APP_DIRECT_DATABASE_URL");
      }
    );
  });

  test("PgBouncer profile with a direct APP_DIRECT_DATABASE_URL: allowed, and web stays pooled", async () => {
    await withEnv(
      {
        DATABASE_PGBOUNCER: "true",
        DATABASE_URL: POOLED,
        WORKER_DATABASE_URL: DIRECT,
        APP_DIRECT_DATABASE_URL: APP_DIRECT
      },
      () => {
        const job = getJobAppDatabaseClient(
          process.env.APP_DIRECT_DATABASE_URL
        );

        expect(workerPoolerViolation(job)).toBeNull();
        expect(job).not.toBe(getDatabaseClient());
        expect(
          getJobAppDatabaseClient(process.env.APP_DIRECT_DATABASE_URL)
        ).toBe(job);
        expect(workerPoolerViolation(getDatabaseClient())).not.toBeNull();
      }
    );
  });

  test("a blank APP_DIRECT_DATABASE_URL counts as unset", async () => {
    await withEnv(
      {
        DATABASE_PGBOUNCER: "true",
        DATABASE_URL: POOLED,
        APP_DIRECT_DATABASE_URL: "   "
      },
      () => {
        expect(
          workerPoolerViolation(
            getJobAppDatabaseClient(process.env.APP_DIRECT_DATABASE_URL)
          )
        ).not.toBeNull();
      }
    );
  });

  test("APP_DIRECT_DATABASE_URL on a PgBouncer endpoint is still refused", async () => {
    await withEnv(
      {
        DATABASE_PGBOUNCER: "true",
        DATABASE_URL: POOLED,
        APP_DIRECT_DATABASE_URL: POOLED
      },
      () => {
        expect(
          workerPoolerViolation(
            getJobAppDatabaseClient(process.env.APP_DIRECT_DATABASE_URL)
          )
        ).toContain("PgBouncer endpoint");
      }
    );
  });

  test("without the flag the job client is the ordinary app client and APP_DIRECT_DATABASE_URL is ignored", async () => {
    await withEnv(
      { DATABASE_URL: DIRECT, APP_DIRECT_DATABASE_URL: APP_DIRECT },
      () => {
        expect(
          getJobAppDatabaseClient(process.env.APP_DIRECT_DATABASE_URL)
        ).toBe(getDatabaseClient());
        expect(
          workerPoolerViolation(
            getJobAppDatabaseClient(process.env.APP_DIRECT_DATABASE_URL)
          )
        ).toBeNull();
      }
    );
  });

  test("the three app-role job scripts open the job client, never the plain app client", async () => {
    for (const script of [
      "hr-commission-intents-post",
      "omnichannel-inbox-sla",
      "channel-accounts-oauth-state-sweep"
    ]) {
      const source = await Bun.file(`scripts/${script}.ts`).text();
      const code = source
        .split("\n")
        .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
        .join("\n");

      expect(code).toContain(
        "getJobAppDatabaseClient(process.env.APP_DIRECT_DATABASE_URL)"
      );
      expect(code).not.toMatch(/\bgetDatabaseClient\b/);
    }
  });
});

describe("a pooler at an address the guard does not know (Issue #1973)", () => {
  /**
   * A server that ends every connection at its first packet, on a port that
   * says nothing. `poolerUrl` answers as PgBouncer 1.26.1 does to a parameter
   * it does not track; `startingUrl` as a database that is still starting.
   * `asked` holds the parameter names that each connection sent.
   */
  async function withServer(
    run: (server: {
      poolerUrl: string;
      startingUrl: string;
      asked: string[][];
    }) => Promise<void>
  ): Promise<void> {
    const asked: string[][] = [];
    const listen = (tracked: string[]) =>
      Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
          data(socket, packet) {
            // After the length and the protocol version: name, value, name, ...
            const names = packet
              .subarray(8)
              .toString("latin1")
              .split("\0")
              .filter((text, i) => i % 2 === 0 && text !== "");
            const unknown = names.find(
              (name) => !tracked.includes(name.toLowerCase())
            );

            asked.push(names);
            const fields = Buffer.from(
              unknown
                ? `SFATAL\0C08P01\0Munsupported startup parameter: ${unknown}\0\0`
                : "SFATAL\0C57P03\0Mthe database system is starting up\0\0"
            );
            const head = Buffer.from("E\0\0\0\0");

            head.writeInt32BE(fields.length + 4, 1);
            socket.end(Buffer.concat([head, fields]));
          }
        }
      });
    // What PgBouncer lets through without `ignore_startup_parameters`.
    const known = [
      "user",
      "database",
      "client_encoding",
      "datestyle",
      "timezone",
      "standard_conforming_strings"
    ];
    const pooler = listen(known);
    const starting = listen([...known, "statement_timeout"]);
    const url = (port: number) => `postgres://u:pw@127.0.0.1:${port}/awcms`;

    try {
      await run({
        poolerUrl: url(pooler.port),
        startingUrl: url(starting.port),
        asked
      });
    } finally {
      pooler.stop(true);
      starting.stop(true);
    }
  }

  test("a job that takes a lock is refused, with and without DATABASE_PGBOUNCER", async () => {
    for (const flag of ["true", undefined])
      await withServer(async ({ poolerUrl }) => {
        await withEnv(
          {
            DATABASE_PGBOUNCER: flag,
            DATABASE_URL: POOLED,
            WORKER_DATABASE_URL: poolerUrl
          },
          async () => {
            let ran = false;
            const result = await runJob(
              {
                name: "test:pooler-elsewhere",
                description: "Must not run.",
                handler: async () => {
                  ran = true;
                }
              },
              { sql: getWorkerDatabaseClient() }
            );

            expect(ran).toBe(false);
            expect(result.status).toBe("failed");
            expect(result.retryClassification).toBe("not_retryable");
            expect(result.detail).toContain("PgBouncer transaction pooling");
          }
        );
      });
  });

  test("so are an app-role job and a job with a role of its own", async () => {
    await withServer(async ({ poolerUrl }) => {
      await withEnv(
        { DATABASE_PGBOUNCER: "true", DATABASE_URL: POOLED },
        async () => {
          for (const open of [
            getJobAppDatabaseClient,
            buildDedicatedRoleClient
          ]) {
            const sql = open(poolerUrl);

            await expect(acquireAdvisoryLock(sql, "test")).rejects.toThrow(
              WorkerPoolerModeError
            );
            await sql.close({ timeout: 0 });
          }
        }
      );
    });
  });

  test("only a pool built under DATABASE_PGBOUNCER=true opens the extra connection", async () => {
    for (const flag of ["true", undefined])
      await withEnv(
        {
          DATABASE_PGBOUNCER: flag,
          DATABASE_URL: DIRECT,
          WORKER_DATABASE_URL: DIRECT
        },
        () => {
          const probe = directProbeOf(getWorkerDatabaseClient());

          expect(probe !== undefined).toBe(flag === "true");
        }
      );
  });

  test("a connection that fails to close does not hide the refusal", async () => {
    const sql = client(DIRECT);
    const refused = {
      unsafe: () =>
        Promise.reject(
          new Error("unsupported startup parameter: statement_timeout")
        ),
      close: () => Promise.reject(new Error("close failed"))
    };

    setDirectProbe(sql, () => refused as unknown as Bun.SQL);
    await expect(assertNoPoolerAnswers(sql)).rejects.toThrow(
      WorkerPoolerModeError
    );
  });

  test("a query without a lock still goes through PgBouncer", async () => {
    await withServer(async ({ poolerUrl, asked }) => {
      await withEnv(
        {
          DATABASE_PGBOUNCER: "true",
          DATABASE_URL: poolerUrl,
          WORKER_DATABASE_URL: poolerUrl
        },
        async () => {
          for (const sql of [
            getDatabaseClient(),
            getWorkerDatabaseClient(),
            getSetupDatabaseClient()
          ])
            await expect(sql`SELECT 1`.execute()).rejects.toThrow("starting");
        }
      );
      expect(asked.flat()).not.toContain("statement_timeout");
    });
  });

  test("a database that is still starting is not taken for a pooler", async () => {
    await withServer(async ({ startingUrl }) => {
      await withEnv(
        {
          DATABASE_PGBOUNCER: "true",
          DATABASE_URL: POOLED,
          WORKER_DATABASE_URL: startingUrl
        },
        async () => {
          const error = await acquireAdvisoryLock(
            getWorkerDatabaseClient(),
            "test"
          ).catch((caught: unknown) => caught);

          expect(error).not.toBeInstanceOf(WorkerPoolerModeError);
          expect(classifyError(error)).toBe("retryable");
        }
      );
    });
  });
});
