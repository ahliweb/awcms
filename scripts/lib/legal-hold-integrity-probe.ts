/**
 * The behavioural probe of the legal-hold integrity guard (Issue #1918,
 * `sql/710`), used by `scripts/security-readiness.ts`.
 *
 * The exact pins (the trigger's body, its shape, its function attributes, the
 * exact trigger set of the table and the `awcms_app` grant matrix) say the guard
 * is the reviewed one. This probe says it DOES what the review assumed, whatever
 * the text says: in ONE transaction that is always rolled back it seeds a
 * throwaway tenant, assumes `awcms_app` (the role the guard restrains) and tries,
 * each in its own savepoint:
 *
 *   - a legitimate hold, an `updated_at` touch and a proper release (must be
 *     ALLOWED: a guard that refuses everything is no guard, and the release is
 *     the one thing the application really does);
 *   - to DELETE a hold, as `awcms_app` (must be refused with 42501: the
 *     privilege is revoked) and as the connection role itself (must be refused
 *     with 55000: the BEFORE DELETE trigger binds every role);
 *   - to INSERT a hold born `released`, or carrying a release stamp (must be
 *     refused with 55000);
 *   - to move `descriptor_key`, `starts_at`, `ends_at`, `scope_description`,
 *     `authority_reference` or `tenant_id` of an ACTIVE hold, and to release it
 *     while ALSO moving any of them (must be refused with 55000);
 *   - to release with a `released_at` the writer chose, past or future, and to
 *     INSERT with a back-dated `created_at` (must be ALLOWED but the value must
 *     be IGNORED: the database clock, strictly later than the transaction's
 *     `now()`, is stamped instead);
 *   - to revive a released hold, and to rewrite any column of one (must be
 *     refused).
 *
 * Returns `null` when this connection cannot seed a throwaway tenant and assume
 * `awcms_app` (the usual production `DATABASE_URL`), recorded through
 * `skipProbe` so `checkBehaviouralProbesRan` names it.
 */

import { probeConnection } from "./readiness-probe-connection";
import { skipProbe } from "./readiness-probe-skips";

const TABLE = "awcms_data_lifecycle_legal_holds";
const APP_ROLE = "awcms_app";

class ProbeRollback extends Error {}

export async function probeLegalHoldIntegrity(
  sql: Bun.SQL
): Promise<string[] | null> {
  sql = probeConnection(sql);

  const can = (await sql`
    SELECT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
           AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${APP_ROLE}) AS can
  `) as { can: boolean }[];

  if (!can[0]?.can) return skipProbe("probeLegalHoldIntegrity", null);

  const findings: string[] = [];
  const nested = (sql as { savepoint?: unknown }).savepoint !== undefined;
  const scope = (
    work: (tx: Bun.TransactionSQL) => Promise<void>
  ): Promise<unknown> =>
    nested ? (sql as Bun.TransactionSQL).savepoint(work) : sql.begin(work);

  try {
    await scope(async (tx) => {
      const tenant = crypto.randomUUID();
      const other = crypto.randomUUID();
      const actor = crypto.randomUUID();

      await tx`
        INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
        VALUES (${tenant}, ${`lh-${tenant.slice(0, 8)}`}, 'probe'),
               (${other}, ${`lh-${other.slice(0, 8)}`}, 'probe')
      `;
      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;
      await tx.unsafe(`SET LOCAL ROLE ${APP_ROLE}`);

      const hold = async (): Promise<string> => {
        const rows = (await tx`
          INSERT INTO awcms_data_lifecycle_legal_holds
            (tenant_id, descriptor_key, scope_description, reason,
             authority_reference, requested_by, ends_at)
          VALUES (${tenant}, 'identity_access.sessions', 'probe scope',
                  'probe hold for the readiness check', 'probe-1', ${actor},
                  now() + interval '30 days')
          RETURNING id
        `) as { id: string }[];

        return rows[0]!.id;
      };

      /** The statement must be refused, with the SQLSTATE the guard promises. */
      const refuses = async (
        label: string,
        sqlstate: string,
        statement: (db: Bun.SQL) => Promise<unknown>
      ): Promise<void> => {
        let code: string | undefined;
        let threw = false;

        try {
          await tx.savepoint(async (savepoint) => {
            await statement(savepoint);
          });
        } catch (error) {
          // tx-swallow-ok: savepoint — the privilege or the guard refusing the
          // statement rolls back to the savepoint only; the probe records the
          // SQLSTATE and the enclosing transaction is rolled back regardless.
          threw = true;
          const failure = error as { errno?: string; code?: string };

          code = failure.errno ?? failure.code;
        }

        if (!threw) findings.push(`${label}: was allowed`);
        else if (code !== sqlstate) {
          findings.push(
            `${label}: refused with ${code ?? "an unknown error"}, not ${sqlstate}`
          );
        }
      };
      /** A positive control: a guard that refuses everything is no guard. */
      const allows = async (
        label: string,
        statement: (db: Bun.SQL) => Promise<unknown>
      ): Promise<void> => {
        try {
          await tx.savepoint(async (savepoint) => {
            await statement(savepoint);
          });
        } catch {
          // tx-swallow-ok: savepoint — a refused control is recorded, and the
          // enclosing transaction is rolled back regardless.
          findings.push(`${label}: was refused`);
        }
      };

      const active = await hold();
      const toRelease = await hold();
      const released = await hold();
      const forgedPast = await hold();
      const forgedFuture = await hold();
      const release = (db: Bun.SQL, id: string, releasedAt = "now()") =>
        db.unsafe(
          `UPDATE ${TABLE} SET status = 'released', released_by = $2,
             released_at = ${releasedAt}, release_reason = 'probe release',
             updated_at = now() WHERE id = $1`,
          [id, actor]
        );

      await allows("releasing a hold as awcms_app", (db) =>
        release(db, released)
      );
      await allows(
        "touching updated_at of an active hold",
        (db) => db`UPDATE awcms_data_lifecycle_legal_holds
                   SET updated_at = now() WHERE id = ${active}`
      );

      await refuses(
        "deleting an active hold",
        "42501",
        (db) => db`DELETE FROM awcms_data_lifecycle_legal_holds
                   WHERE id = ${active}`
      );
      await refuses(
        "deleting a released hold",
        "42501",
        (db) => db`DELETE FROM awcms_data_lifecycle_legal_holds
                   WHERE id = ${released}`
      );

      for (const [column, value] of [
        ["descriptor_key", `'identity_access.users'`],
        ["starts_at", `now() - interval '5 days'`],
        ["ends_at", `now() + interval '1 day'`],
        ["scope_description", `'rewritten scope'`],
        ["reason", `'rewritten reason'`],
        ["authority_reference", `'rewritten-ref'`],
        ["requested_by", `gen_random_uuid()`],
        ["tenant_id", `'${other}'::uuid`]
      ] as const) {
        await refuses(`moving ${column} of an active hold`, "55000", (db) =>
          db.unsafe(`UPDATE ${TABLE} SET ${column} = ${value} WHERE id = $1`, [
            active
          ])
        );
      }

      await refuses(
        "releasing a hold while also moving its descriptor_key",
        "55000",
        (db) =>
          db.unsafe(
            `UPDATE ${TABLE} SET status = 'released', released_by = $2,
               released_at = now(), release_reason = 'probe release',
               descriptor_key = 'identity_access.users' WHERE id = $1`,
            [toRelease, actor]
          )
      );
      await allows("releasing a hold with a past released_at", (db) =>
        release(db, forgedPast, "now() - interval '40 days'")
      );
      await allows("releasing a hold with a future released_at", (db) =>
        release(db, forgedFuture, "now() + interval '40 days'")
      );
      await refuses("releasing a hold with no release_by", "55000", (db) =>
        db.unsafe(
          `UPDATE ${TABLE} SET status = 'released', released_by = NULL,
               released_at = now(), release_reason = 'probe release'
             WHERE id = $1`,
          [toRelease]
        )
      );

      await refuses(
        "reviving a released hold",
        "55000",
        (db) =>
          db`UPDATE awcms_data_lifecycle_legal_holds
             SET status = 'active', released_by = NULL, released_at = NULL,
                 release_reason = NULL WHERE id = ${released}`
      );
      await refuses(
        "rewriting the release reason of a released hold",
        "55000",
        (db) =>
          db`UPDATE awcms_data_lifecycle_legal_holds
             SET release_reason = 'rewritten' WHERE id = ${released}`
      );
      await refuses(
        "moving the descriptor_key of a released hold",
        "55000",
        (db) =>
          db`UPDATE awcms_data_lifecycle_legal_holds
             SET descriptor_key = NULL WHERE id = ${released}`
      );
      await refuses(
        "touching updated_at of a released hold",
        "55000",
        (db) =>
          db`UPDATE awcms_data_lifecycle_legal_holds
             SET updated_at = now() WHERE id = ${released}`
      );

      const insertHold = (stamp: string, values: string) =>
        `INSERT INTO ${TABLE}
           (tenant_id, descriptor_key, scope_description, reason,
            authority_reference, requested_by${stamp})
         VALUES ($1, 'identity_access.sessions', 'probe scope',
                 'probe hold for the readiness check', 'probe-1', $2${values})
         RETURNING id`;

      await refuses("a hold born released", "55000", (db) =>
        db.unsafe(
          insertHold(
            ", status, released_by, released_at, release_reason",
            ", 'released', gen_random_uuid(), now(), 'x'"
          ),
          [tenant, actor]
        )
      );
      await refuses("a hold born with a release reason", "55000", (db) =>
        db.unsafe(insertHold(", release_reason", ", 'x'"), [tenant, actor])
      );
      await refuses("a hold born with a releaser", "55000", (db) =>
        db.unsafe(insertHold(", released_by", ", gen_random_uuid()"), [
          tenant,
          actor
        ])
      );

      let backdated = "";

      await allows(
        "a hold inserted with a back-dated created_at",
        async (db) => {
          const rows = (await db.unsafe(
            insertHold(
              ", created_at, updated_at",
              ", now() - interval '400 days', now() - interval '400 days'"
            ),
            [tenant, actor]
          )) as { id: string }[];

          backdated = rows[0]!.id;
        }
      );

      // The release and creation times are the database clock, whatever the
      // writer sent: strictly later than this transaction's own `now()`.
      const stamps = (await tx`
        SELECT id, released_at > now() AS released_on_clock,
               created_at > now() AS created_on_clock
        FROM awcms_data_lifecycle_legal_holds
        WHERE id IN (${forgedPast}, ${forgedFuture}, ${released}, ${backdated})
      `) as {
        id: string;
        released_on_clock: boolean | null;
        created_on_clock: boolean;
      }[];

      if (stamps.length !== 4) {
        findings.push("the stamped holds could not be read back");
      }
      for (const row of stamps) {
        if (row.id !== backdated && row.released_on_clock !== true) {
          findings.push(
            "a release was not stamped with the database clock (the writer's released_at was kept)"
          );
        }
        if (row.created_on_clock !== true) {
          findings.push(
            "created_at was not stamped with the database clock (the writer's value was kept)"
          );
        }
      }

      // The connection role itself (owner or superuser) cannot delete either.
      await tx.unsafe("RESET ROLE");
      await refuses(
        "deleting a hold as the connection role",
        "55000",
        (db) => db`DELETE FROM awcms_data_lifecycle_legal_holds
                   WHERE id = ${active}`
      );
      await tx.unsafe(`SET LOCAL ROLE ${APP_ROLE}`);

      // After every refusal the three holds are still there, unchanged in
      // scope, and the one the control released is released.
      const left = (await tx`
        SELECT id, descriptor_key, status FROM awcms_data_lifecycle_legal_holds
        WHERE tenant_id = ${tenant}
      `) as { id: string; descriptor_key: string | null; status: string }[];
      const byId = new Map(left.map((row) => [row.id, row]));

      for (const id of [active, toRelease, released]) {
        if (byId.get(id)?.descriptor_key !== "identity_access.sessions") {
          findings.push(
            "a hold lost or changed its descriptor_key during the probe"
          );
        }
      }
      if (byId.get(active)?.status !== "active") {
        findings.push("the active hold did not stay active");
      }
      if (byId.get(released)?.status !== "released") {
        findings.push("the released hold did not stay released");
      }

      throw new ProbeRollback();
    });
  } catch (error) {
    if (!(error instanceof ProbeRollback)) {
      findings.push(
        `the behavioural probe could not run: ${error instanceof Error ? error.message : "unknown error"}`
      );
    }
  }

  return findings;
}
