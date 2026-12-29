/**
 * The behavioural half of the pin on `awcms_email_test_recipients` (Issue #1627,
 * `sql/490`). The exact privilege set (SELECT, INSERT, DELETE for `awcms_app`)
 * is pinned by `checkRuntimeRoleGrants`; this proves what that set and the FORCE
 * RLS policy actually allow, in a rolled-back transaction as the REAL runtime
 * role, so a widened grant or policy (an UPDATE grant, a dropped WITH CHECK,
 * `USING (true)`) turns it red instead of leaving a pin that still reads fine.
 *
 * It needs a connection that can seed two tenants and assume the role (a
 * superuser, or a member of the role); otherwise it does not run (`ran: false`)
 * and the exact pins are the only guard. The caller says so in its evidence.
 */

import { probeConnection } from "./readiness-probe-connection";
import { skipProbe } from "./readiness-probe-skips";
const RUNTIME_ROLE = "awcms_app";
const WORKER_ROLE = "awcms_worker";
const TABLE = "public.awcms_email_test_recipients";

export async function probeEmailTestRecipientsGrants(
  sql: Bun.SQL
): Promise<{ ran: boolean; findings: string[] }> {
  sql = probeConnection(sql);

  const can = (await sql`
    SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${RUNTIME_ROLE}) AS present,
           (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS super
  `) as { present: boolean; super: boolean }[];

  // An absent role is "nothing to probe"; a present role this connection cannot
  // probe is a skip, and the register says so (Issue #1837).
  if (!can[0]?.present) return { ran: false, findings: [] };

  if (!can[0].super) {
    return skipProbe("probeEmailTestRecipientsGrants", {
      ran: false,
      findings: []
    });
  }

  const findings: string[] = [];

  try {
    await sql.begin(async (tx) => {
      const mine = crypto.randomUUID();
      const other = crypto.randomUUID();

      for (const id of [mine, other]) {
        const code = `rdy-${id.slice(0, 8)}`;

        await tx`
          INSERT INTO public.awcms_tenants (id, tenant_code, tenant_name)
          VALUES (${id}, ${code}, ${code})
        `;
      }

      const asApp = async <T>(
        tenant: string | null,
        work: (sp: Bun.TransactionSQL) => Promise<T>
      ): Promise<T> =>
        tx.savepoint(async (sp) => {
          if (tenant !== null) {
            await sp`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;
          }

          await sp.unsafe(`SET LOCAL ROLE ${RUNTIME_ROLE}`);

          const result = await work(sp);

          await sp.unsafe("RESET ROLE");

          return result;
        });
      /** What the statement does, as a code: a count, or the SQLSTATE it was refused with. */
      const attempt = async (
        tenant: string | null,
        run: (sp: Bun.TransactionSQL) => Promise<unknown[]>
      ): Promise<string> => {
        try {
          return `rows:${(await asApp(tenant, run)).length}`;
        } catch (error) {
          return `error:${String((error as { errno?: unknown }).errno ?? "unknown")}`;
        }
      };
      const expectThat = (label: string, got: string, want: string): void => {
        if (got !== want) {
          findings.push(`${label}: expected ${want}, got ${got}`);
        }
      };
      // `RETURNING` is optional on purpose: with it, the SELECT side of the
      // policy would also refuse a forged row and hide a missing WITH CHECK.
      const insertFor =
        (
          tenant: string,
          hash: string,
          returning: boolean
        ): ((sp: Bun.TransactionSQL) => Promise<unknown[]>) =>
        (sp) =>
          sp.unsafe(
            `INSERT INTO ${TABLE} (tenant_id, recipient_hash, recipient_masked)
             VALUES ($1, $2, 'p***@probe.example')${returning ? " RETURNING id" : ""}`,
            [tenant, hash]
          ) as Promise<unknown[]>;

      expectThat(
        "an INSERT for the transaction tenant",
        await attempt(mine, insertFor(mine, "probe-mine", true)),
        "rows:1"
      );
      await tx`SELECT set_config('app.current_tenant_id', ${other}, true)`;
      // Seeded by the (superuser) probe itself, to have a foreign row to aim at.
      await tx`
        INSERT INTO public.awcms_email_test_recipients
          (tenant_id, recipient_hash, recipient_masked)
        VALUES (${other}, 'probe-other', 'p***@other.example')
      `;
      await tx`SELECT set_config('app.current_tenant_id', ${mine}, true)`;

      expectThat(
        "an INSERT naming ANOTHER tenant",
        await attempt(mine, insertFor(other, "probe-forged", false)),
        "error:42501"
      );
      expectThat(
        "a SELECT under the transaction tenant sees only its own row",
        await attempt(mine, (sp) =>
          sp.unsafe(
            `SELECT 1 FROM ${TABLE} WHERE recipient_hash IN ('probe-mine', 'probe-other')`
          )
        ),
        "rows:1"
      );
      expectThat(
        "an UPDATE (no grant)",
        await attempt(mine, (sp) =>
          sp.unsafe(
            `UPDATE ${TABLE} SET recipient_hash = 'probe-moved' RETURNING id`
          )
        ),
        "error:42501"
      );
      expectThat(
        "a DELETE aimed at another tenant's row",
        await attempt(mine, (sp) =>
          sp.unsafe(
            `DELETE FROM ${TABLE} WHERE recipient_hash = 'probe-other' RETURNING id`
          )
        ),
        "rows:0"
      );
      expectThat(
        "a DELETE of the transaction tenant's own row",
        await attempt(mine, (sp) =>
          sp.unsafe(
            `DELETE FROM ${TABLE} WHERE recipient_hash = 'probe-mine' RETURNING id`
          )
        ),
        "rows:1"
      );

      // Always roll back: nothing of the probe survives.
      throw new ProbeRollback();
    });
  } catch (error) {
    if (!(error instanceof ProbeRollback)) {
      findings.push(
        `the probe could not run: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  return { ran: true, findings };
}

/**
 * The behavioural half of the retention pins on `awcms_email_test_recipients`
 * (Issue #1829, `sql/735`). In ONE transaction that is always rolled back: seed
 * a throwaway tenant with allowlist rows of several ages and another tenant's
 * old row, `SET LOCAL ROLE awcms_worker` and try to delete each in its own
 * savepoint. Exactly the rows past the 30-day DATABASE floor may go (31 and 200
 * days); never one of 10 or 29 days, never another tenant's. The worker is also
 * refused an INSERT and an UPDATE (it holds neither), and a row inserted with a
 * FUTURE `created_at` is stored no later than the database clock.
 *
 * It needs a connection that can seed and assume the role (a superuser, or a
 * member of the role); otherwise it does not run (`ran: false`) and the exact
 * policy/trigger pins are the only guard. The caller says so in its evidence.
 */
export async function probeEmailTestRecipientsRetentionFloor(
  sql: Bun.SQL
): Promise<{ ran: boolean; findings: string[] }> {
  sql = probeConnection(sql);

  const can = (await sql`
    SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${WORKER_ROLE}) AS present,
           (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS super
  `) as { present: boolean; super: boolean }[];

  // An unprovisioned worker role is "nothing to probe"; a present role this
  // connection cannot probe is a skip, and the register says so (Issue #1837).
  if (!can[0]?.present) return { ran: false, findings: [] };

  if (!can[0].super) {
    return skipProbe("probeEmailTestRecipientsRetentionFloor", {
      ran: false,
      findings: []
    });
  }

  const findings: string[] = [];

  try {
    await sql.begin(async (tx) => {
      const mine = crypto.randomUUID();
      const other = crypto.randomUUID();

      for (const id of [mine, other]) {
        const code = `rdy-${id.slice(0, 8)}`;

        await tx`
          INSERT INTO public.awcms_tenants (id, tenant_code, tenant_name)
          VALUES (${id}, ${code}, ${code})
        `;
      }

      const seed = async (
        tenant: string,
        label: string,
        ageDays: number
      ): Promise<string> => {
        const rows = (await tx.unsafe(
          `INSERT INTO ${TABLE} (tenant_id, recipient_hash, recipient_masked, created_at)
           VALUES ($1, $2, 'p***@probe.example', now() - make_interval(days => $3))
           RETURNING id`,
          [tenant, label, ageDays]
        )) as { id: string }[];

        return rows[0]!.id;
      };
      const asWorker = async <T>(
        work: (sp: Bun.TransactionSQL) => Promise<T>
      ): Promise<T> =>
        tx.savepoint(async (sp) => {
          await sp`SELECT set_config('app.current_tenant_id', ${mine}, true)`;
          await sp.unsafe(`SET LOCAL ROLE ${WORKER_ROLE}`);

          const result = await work(sp);

          await sp.unsafe("RESET ROLE");

          return result;
        });
      const attempt = async (
        run: (sp: Bun.TransactionSQL) => Promise<unknown[]>
      ): Promise<string> => {
        try {
          return `rows:${(await asWorker(run)).length}`;
        } catch (error) {
          return `error:${String((error as { errno?: unknown }).errno ?? "unknown")}`;
        }
      };
      const expectThat = (label: string, got: string, want: string): void => {
        if (got !== want) {
          findings.push(`${label}: expected ${want}, got ${got}`);
        }
      };

      const ids = {
        d10: await seed(mine, "probe-d10", 10),
        d29: await seed(mine, "probe-d29", 29),
        d31: await seed(mine, "probe-d31", 31),
        d200: await seed(mine, "probe-d200", 200),
        foreign: await seed(other, "probe-foreign", 200)
      };
      const del = (id: string) => (sp: Bun.TransactionSQL) =>
        sp.unsafe(`DELETE FROM ${TABLE} WHERE id = $1 RETURNING id`, [
          id
        ]) as Promise<unknown[]>;

      // The refusal is silent for the policy (rows:0) and an error 23514 for the
      // trigger when the policy is gone; both are a refusal, so a finding is a
      // DELETE that went through.
      for (const [label, id] of [
        ["a 10-day row", ids.d10],
        ["a 29-day row", ids.d29],
        ["another tenant's 200-day row", ids.foreign]
      ] as const) {
        const got = await attempt(del(id));

        if (got === "rows:1") {
          findings.push(`the worker deleted ${label}`);
        }
      }
      expectThat(
        "the worker deleting a 31-day row (past the floor)",
        await attempt(del(ids.d31)),
        "rows:1"
      );
      expectThat(
        "the worker deleting a 200-day row (past the floor)",
        await attempt(del(ids.d200)),
        "rows:1"
      );
      expectThat(
        "an INSERT by the worker (no grant)",
        await attempt(
          (sp) =>
            sp.unsafe(
              `INSERT INTO ${TABLE} (tenant_id, recipient_hash, recipient_masked)
               VALUES ($1, 'probe-worker-insert', 'p***@probe.example') RETURNING id`,
              [mine]
            ) as Promise<unknown[]>
        ),
        "error:42501"
      );
      expectThat(
        "an UPDATE by the worker (no grant)",
        await attempt(
          (sp) =>
            sp.unsafe(
              `UPDATE ${TABLE} SET created_at = now() - interval '999 days' RETURNING id`
            ) as Promise<unknown[]>
        ),
        "error:42501"
      );

      // TRUNCATE is not subject to row-level security or to a row trigger: a
      // worker that held it would empty every tenant's rows and every floor at
      // once (audit M-1 of #1909). The probe must see it refused, whatever the
      // grant matrix says.
      expectThat(
        "a TRUNCATE by the worker (no grant)",
        await attempt(
          (sp) =>
            sp.unsafe(`TRUNCATE ${TABLE}`) as unknown as Promise<unknown[]>
        ),
        "error:42501"
      );

      // A MEMBER of the worker role is held to the floor too (audit LOW-1 of
      // #1909): the trigger and the policy both ask about the role's
      // privileges, not its literal name. A throwaway NOLOGIN member, created
      // and dropped with the rollback.
      const member = `rdy_member_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;

      await tx.unsafe(`CREATE ROLE ${member} NOLOGIN`);
      await tx.unsafe(`GRANT ${WORKER_ROLE} TO ${member}`);

      const memberAttempt = async (id: string): Promise<string> => {
        try {
          const rows = (await tx.savepoint(async (sp) => {
            await sp`SELECT set_config('app.current_tenant_id', ${mine}, true)`;
            await sp.unsafe(`SET LOCAL ROLE ${member}`);

            const result = (await sp.unsafe(
              `DELETE FROM ${TABLE} WHERE id = $1 RETURNING id`,
              [id]
            )) as unknown[];

            await sp.unsafe("RESET ROLE");

            return result;
          })) as unknown[];

          return `rows:${rows.length}`;
        } catch (error) {
          return `error:${String((error as { errno?: unknown }).errno ?? "unknown")}`;
        }
      };

      for (const [label, id] of [
        ["a 10-day row", ids.d10],
        ["a 29-day row", ids.d29]
      ] as const) {
        if ((await memberAttempt(id)) === "rows:1") {
          findings.push(`a member of the worker role deleted ${label}`);
        }
      }

      // A future created_at is clamped to the database clock (the retention
      // clock is never ahead of it).
      const future = (await tx.unsafe(
        `INSERT INTO ${TABLE} (tenant_id, recipient_hash, recipient_masked, created_at)
         VALUES ($1, 'probe-future', 'p***@probe.example', now() + interval '400 days')
         RETURNING created_at <= now() AS clamped`,
        [mine]
      )) as { clamped: boolean }[];

      if (future[0]?.clamped !== true) {
        findings.push("a future created_at was stored as given (not clamped)");
      }

      // Always roll back: nothing of the probe survives.
      throw new ProbeRollback();
    });
  } catch (error) {
    if (!(error instanceof ProbeRollback)) {
      findings.push(
        `the retention probe could not run: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  return { ran: true, findings };
}

class ProbeRollback extends Error {}
