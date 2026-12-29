/**
 * Issue #2421 against a real PostgreSQL: `security:readiness` run as
 * `awcms_app` with `SECURITY_READINESS_PROBE_DATABASE_URL` runs every behavioural
 * probe, leaves no row behind, and prints no secret of that login.
 *
 * Gated on `DATABASE_URL` (harness section Gating).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";

import {
  PROBE_LOCK_TIMEOUT_MS,
  closeProbeConnection,
  openProbeConnection,
  probeConnection,
  probeStatementsCutShort
} from "../../scripts/lib/readiness-probe-connection";
import {
  EPHEMERAL_DATABASE_NAME,
  adminUrlForDatabase,
  appRoleActivated,
  appRoleUrlForDatabase,
  getAdminSql,
  integrationEnabled,
  setupIntegrationDatabase,
  teardownIntegrationDatabase,
  workerRoleActivated,
  workerRoleUrlForDatabase
} from "./harness";

const suite = integrationEnabled ? describe : describe.skip;

const PROBES_RAN =
  "No behavioural probe was skipped (every rolled-back probe ran, not only the pins)";
const DEDICATED_RAN =
  "Behavioural probes of the dedicated DB roles ran (not only the policy pins)";
const LOGIN_CHECK = "The probe login reaches the database under check";
const SCOPE_READER_CHECK =
  "The follow-up scope reader is a narrow definer read and still answers as the hierarchy does";

type Run = { report: string; status: Map<string, string> };

/** The real command as a production deployment's application login. */
async function runReadiness(probeUrl: string | undefined): Promise<Run> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    APP_ENV: "production",
    DATABASE_URL: appRoleUrlForDatabase(EPHEMERAL_DATABASE_NAME),
    WORKER_DATABASE_URL: workerRoleUrlForDatabase(EPHEMERAL_DATABASE_NAME),
    SECURITY_READINESS_PROBE_DATABASE_URL: probeUrl
  };
  delete env.SETUP_DATABASE_URL;
  if (probeUrl === undefined) delete env.SECURITY_READINESS_PROBE_DATABASE_URL;

  const child = Bun.spawn(["bun", "scripts/security-readiness.ts"], {
    cwd: resolve(import.meta.dir, "../.."),
    env,
    stdout: "pipe",
    stderr: "pipe"
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text()
  ]);
  await child.exited;

  return {
    report: stdout + stderr,
    status: new Map(
      [...stdout.matchAll(/^\[(PASS|FAIL)\] \(\w+\) (.+)$/gm)].map(
        (match) => [match[2]!, match[1]!] as const
      )
    )
  };
}

/** Every row count of the schema and of the role memberships. */
async function databaseState(): Promise<Record<string, number>> {
  const admin = getAdminSql();
  const tables = (await admin`
    SELECT c.relname AS name FROM pg_class c
    WHERE c.relnamespace = current_schema()::regnamespace
      AND c.relkind IN ('r', 'p')
    ORDER BY 1
  `) as { name: string }[];
  const state: Record<string, number> = {};

  for (const { name } of tables) {
    const rows = (await admin.unsafe(
      `SELECT count(*)::int AS n FROM "${name}"`
    )) as { n: number }[];
    state[name] = rows[0]!.n;
  }

  const members = (await admin`
    SELECT count(*)::int AS n FROM pg_auth_members
  `) as { n: number }[];
  state.pg_auth_members = members[0]!.n;

  return state;
}

suite("security:readiness with a probe login (Issue #2421)", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  test("every probe runs, nothing is left behind and no secret is printed", async () => {
    if (!appRoleActivated || !workerRoleActivated) return;

    const probeUrl = adminUrlForDatabase(EPHEMERAL_DATABASE_NAME);
    const before = await databaseState();
    const withProbe = await runReadiness(probeUrl);

    expect(await databaseState()).toEqual(before);
    expect(withProbe.report).toContain("Behavioural probes skipped: none.");
    expect(withProbe.status.get(PROBES_RAN)).toBe("PASS");
    expect(withProbe.status.get(DEDICATED_RAN)).toBe("PASS");
    expect(withProbe.status.get(LOGIN_CHECK)).toBe("PASS");
    // The application login is still what every other check looks at.
    expect(
      withProbe.status.get("App DB connection role does not bypass RLS")
    ).toBe("PASS");
    expect(withProbe.report).not.toContain(probeUrl);

    const without = await runReadiness(undefined);

    expect(without.status.has(LOGIN_CHECK)).toBe(false);
    expect(without.status.get(PROBES_RAN)).toBe("FAIL");
    expect(without.report).toContain("GO-LIVE DIBLOKIR");
    // Apart from the probe checks, the login changes no result.
    const differences = [...without.status].filter(
      ([name, status]) =>
        name !== PROBES_RAN &&
        name !== DEDICATED_RAN &&
        withProbe.status.get(name) !== status
    );
    expect(differences).toEqual([]);
  }, 300_000);

  test("a wrong password fails the run, skips the probes and prints no secret", async () => {
    if (!appRoleActivated || !workerRoleActivated) return;

    const url = new URL(adminUrlForDatabase(EPHEMERAL_DATABASE_NAME));
    const wrong = ["wrong", "fixture", "value"].join("-");
    url.password = wrong;

    const run = await runReadiness(url.toString());

    expect(run.status.get(LOGIN_CHECK)).toBe("FAIL");
    expect(run.status.get(PROBES_RAN)).toBe("FAIL");
    expect(run.report).not.toContain(wrong);
    expect(run.report).not.toContain(url.toString());
  }, 180_000);

  test("a login of another database is refused", async () => {
    if (!appRoleActivated || !workerRoleActivated) return;

    const run = await runReadiness(adminUrlForDatabase("postgres"));

    expect(run.status.get(LOGIN_CHECK)).toBe("FAIL");
    expect(run.status.get(PROBES_RAN)).toBe("FAIL");
  }, 180_000);

  test("a wrong reader function fails the run that has a probe login", async () => {
    if (!appRoleActivated || !workerRoleActivated) return;

    const admin = getAdminSql();
    const readers = [
      {
        check:
          "The consent-state reader is a narrow definer read of the consent ledger",
        fn: "awcms_telegram_engagement_contact_opted_out(uuid,uuid,text)",
        body: "BEGIN RETURN false; END"
      },
      {
        check: SCOPE_READER_CHECK,
        fn: "awcms_crm_follow_up_recipient_coverage(uuid,uuid,uuid,timestamptz)",
        body: "BEGIN RETURN 'wrong'; END"
      }
    ];
    const originals: string[] = [];

    try {
      for (const { fn, body } of readers) {
        const rows = (await admin.unsafe(
          `SELECT pg_get_functiondef('${fn}'::regprocedure) AS def`
        )) as { def: string }[];
        const original = rows[0]!.def;

        originals.push(original);
        // Same attributes, owner and grants: only the behavior is wrong.
        await admin.unsafe(
          original.replace(
            /AS \$function\$[\s\S]*\$function\$/,
            () => `AS $function$ ${body} $function$`
          )
        );
      }

      const run = await runReadiness(
        adminUrlForDatabase(EPHEMERAL_DATABASE_NAME)
      );

      for (const { check } of readers) {
        expect(run.status.get(check)).toBe("FAIL");
      }
      expect(run.report).toContain("Behavioural probes skipped: none.");
    } finally {
      for (const original of originals) await admin.unsafe(original);
    }
  }, 180_000);

  test(
    "a probe statement cut short by a lock is recorded, even when the probe swallows it",
    async () => {
      const admin = getAdminSql();
      const env = {
        SECURITY_READINESS_PROBE_DATABASE_URL: adminUrlForDatabase(
          EPHEMERAL_DATABASE_NAME
        )
      };
      const login = await openProbeConnection(() => admin, env);

      try {
        expect(login?.usable).toBe(true);
        expect(probeStatementsCutShort()).toEqual([]);

        const probe = probeConnection(admin);

        await admin.begin(async (holder) => {
          await holder`LOCK TABLE awcms_tenants IN EXCLUSIVE MODE`;

          await probe.begin(async (tx) => {
            try {
              await tx.savepoint(async (sp) => {
                await sp.unsafe(
                  "LOCK TABLE awcms_tenants IN ROW EXCLUSIVE MODE"
                );
              });
            } catch {
              // What a probe does with an expected refusal.
            }
          });
        });

        expect(probeStatementsCutShort()).toEqual(["55P03"]);
      } finally {
        await closeProbeConnection();
      }
    },
    PROBE_LOCK_TIMEOUT_MS + 30_000
  );

  test("an unprivileged probe login leaves the probes skipped", async () => {
    if (!appRoleActivated || !workerRoleActivated) return;

    const run = await runReadiness(
      workerRoleUrlForDatabase(EPHEMERAL_DATABASE_NAME)
    );

    expect(run.status.get(PROBES_RAN)).toBe("FAIL");
    expect(run.report).toContain("GO-LIVE DIBLOKIR");
  }, 180_000);
});
