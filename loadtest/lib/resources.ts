/**
 * System-under-test sampling (Issue #1283 step 3): CPU of the application and
 * database containers and the number of database connections, for a run
 * against the ephemeral environment of this machine. It reads Docker, so it
 * sees nothing on a generator machine that does not host the environment. A
 * figure that cannot be read is reported as unknown, never as zero.
 */

export type ResourceUsage = {
  /** Number of sampling rounds taken after the load started. */
  samples: number;
  /** Docker CPU percentages: 100 is one whole core, so 200 is two cores. */
  appCpuAvgPct: number | null;
  appCpuPeakPct: number | null;
  dbCpuAvgPct: number | null;
  dbCpuPeakPct: number | null;
  /** Highest count of connections to the run database, the probe excluded. */
  dbConnectionsPeak: number | null;
};

export type ResourceSample = {
  appCpuPct: number | null;
  dbCpuPct: number | null;
  dbConnections: number | null;
};

/** Compose names for project `awcms-lt-<run id>` (see ephemeral/docker-compose.yml). */
export function containerNames(runId: string): { app: string; db: string } {
  return { app: `awcms-lt-${runId}-app-1`, db: `awcms-lt-${runId}-db-1` };
}

/**
 * Parses the lines of `docker stats --no-stream --format "{{.Name}} {{.CPUPerc}}"`.
 * A container that is missing or has an unreadable figure stays null.
 */
export function parseDockerCpu(
  output: string,
  names: { app: string; db: string }
): { app: number | null; db: number | null } {
  const byName = new Map<string, number>();
  for (const line of output.split("\n")) {
    const [name, cpu] = line.trim().split(/\s+/);
    const m = /^(\d+(?:\.\d+)?)%$/.exec(cpu ?? "");
    if (name && m) byName.set(name, Number(m[1]));
  }
  return {
    app: byName.get(names.app) ?? null,
    db: byName.get(names.db) ?? null
  };
}

export function parseCount(output: string): number | null {
  const t = output.trim();
  return /^\d+$/.test(t) ? Number(t) : null;
}

export function summarizeResources(samples: ResourceSample[]): ResourceUsage {
  const known = (pick: (s: ResourceSample) => number | null) =>
    samples.map(pick).filter((v): v is number => v !== null);
  const avg = (v: number[]) =>
    v.length === 0 ? null : v.reduce((a, b) => a + b, 0) / v.length;
  const peak = (v: number[]) => (v.length === 0 ? null : Math.max(...v));
  const app = known((s) => s.appCpuPct);
  const db = known((s) => s.dbCpuPct);
  return {
    samples: samples.length,
    appCpuAvgPct: avg(app),
    appCpuPeakPct: peak(app),
    dbCpuAvgPct: avg(db),
    dbCpuPeakPct: peak(db),
    dbConnectionsPeak: peak(known((s) => s.dbConnections))
  };
}

async function output(cmd: string[]): Promise<string> {
  try {
    const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
    const text = await new Response(p.stdout).text();
    return (await p.exited) === 0 ? text : "";
  } catch {
    return "";
  }
}

async function takeSample(runId: string): Promise<ResourceSample> {
  const names = containerNames(runId);
  const [stats, connections] = await Promise.all([
    output([
      "docker",
      "stats",
      "--no-stream",
      "--format",
      "{{.Name}} {{.CPUPerc}}",
      names.app,
      names.db
    ]),
    // Local socket inside the run's own database container: no credential.
    output([
      "docker",
      "exec",
      names.db,
      "psql",
      "-U",
      "lt_admin",
      "-d",
      `awcms_lt_${runId.replaceAll("-", "_")}`,
      "-tAc",
      "select count(*) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()"
    ])
  ]);
  const cpu = parseDockerCpu(stats, names);
  return {
    appCpuPct: cpu.app,
    dbCpuPct: cpu.db,
    dbConnections: parseCount(connections)
  };
}

/**
 * Samples every `intervalMs` from `notBeforeMs` (the start of the load, so the
 * idle wait before it does not lower the averages) until `stop()`.
 */
export function startResourceSampler(
  runId: string,
  notBeforeMs: number,
  intervalMs = 5000
): { stop: () => Promise<ResourceUsage> } {
  const samples: ResourceSample[] = [];
  let stopped = false;
  let wake: () => void = () => {};
  const pause = (ms: number) =>
    new Promise<void>((res) => {
      const timer = setTimeout(res, ms);
      wake = () => {
        clearTimeout(timer);
        res();
      };
    });
  const loop = (async () => {
    await pause(Math.max(0, notBeforeMs - Date.now()));
    while (!stopped) {
      const sample = await takeSample(runId);
      // A round that finishes after the generators exited measures idle time.
      if (!stopped) samples.push(sample);
      if (!stopped) await pause(intervalMs);
    }
  })();
  return {
    async stop() {
      stopped = true;
      wake();
      await loop;
      return summarizeResources(samples);
    }
  };
}
