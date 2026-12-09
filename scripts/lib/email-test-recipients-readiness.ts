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

import { skipProbe } from "./readiness-probe-skips";
const RUNTIME_ROLE = "awcms_app";
const TABLE = "public.awcms_email_test_recipients";

export async function probeEmailTestRecipientsGrants(
  sql: Bun.SQL
): Promise<{ ran: boolean; findings: string[] }> {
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

class ProbeRollback extends Error {}
