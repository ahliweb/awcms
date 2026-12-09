/**
 * `security:readiness` pin of the follow-up scope reader (Issue #1877, ADR-0183
 * section 2, `sql/768`): the one SECURITY DEFINER function that lets the
 * dispatcher (`awcms_worker`, no session) ask whether a notice's recipient still
 * covers the business scope of the task's pipeline.
 *
 * The function is only as narrow as its owner, its search path and its EXECUTE
 * list, so those are pinned EXACTLY (a `LIKE` over a grant or a definition would
 * pass a widened one), and its BEHAVIOUR is probed in a transaction that is
 * always rolled back (a pin of text passes a function whose body was loosened):
 *
 *   - the function exists, is SECURITY DEFINER and STABLE, has `search_path`
 *     exactly `public, pg_temp`, is owned by `awcms_crm_follow_up_scope_reader`,
 *     and only that owner and `awcms_worker` hold EXECUTE (never PUBLIC);
 *   - the owner is NOLOGIN, memberless, not a superuser and does not bypass RLS;
 *   - the owner holds a column SELECT of exactly the columns the body reads on
 *     exactly three tables, and no other privilege on any relation;
 *   - behaviour (superuser connection only, otherwise skipped, like the other
 *     role probes): tenant-wide person covered; confined person covers a pipeline
 *     of the office they hold and of an office under it, not of a sibling, a
 *     parent, a tenant-wide pipeline, an unknown pipeline, a deleted or inactive
 *     office or an office in a cycle; an assignment that has not started or has
 *     ended covers nothing; a tenant argument that differs from the session's
 *     context is refused (42501).
 *
 * Returns the findings (empty when clean).
 */
export const SCOPE_READER_ROLE = "awcms_crm_follow_up_scope_reader";
export const SCOPE_READER_FUNCTION =
  "awcms_crm_follow_up_recipient_covers_pipeline(uuid, uuid, uuid, timestamptz)";

/** The exact column set the owner may read, per table (sorted). */
export const SCOPE_READER_COLUMNS: Readonly<Record<string, string>> = {
  awcms_business_scope_assignments:
    "effective_from,effective_to,scope_id,scope_type,status,tenant_id,tenant_user_id",
  awcms_crm_pipelines: "id,scope_id,scope_type,tenant_id",
  awcms_offices: "deleted_at,id,parent_office_id,status,tenant_id"
};

class Rollback extends Error {}

export async function pinCrmFollowUpScopeReader(
  sql: Bun.SQL
): Promise<string[]> {
  const findings: string[] = [];
  const role = (await sql`
    SELECT r.rolcanlogin, r.rolsuper, r.rolbypassrls,
           (SELECT count(*)::int FROM pg_auth_members m WHERE m.roleid = r.oid) AS members
    FROM pg_roles r WHERE r.rolname = ${SCOPE_READER_ROLE}
  `) as {
    rolcanlogin: boolean;
    rolsuper: boolean;
    rolbypassrls: boolean;
    members: number;
  }[];

  if (!role[0]) {
    findings.push(`${SCOPE_READER_ROLE} does not exist`);
  } else {
    if (role[0].rolcanlogin) findings.push(`${SCOPE_READER_ROLE} can LOG IN`);
    if (role[0].rolsuper) findings.push(`${SCOPE_READER_ROLE} is a superuser`);
    if (role[0].rolbypassrls) {
      findings.push(`${SCOPE_READER_ROLE} bypasses RLS`);
    }
    if (role[0].members > 0) {
      findings.push(`${SCOPE_READER_ROLE} has members`);
    }

    for (const [table, expected] of Object.entries(SCOPE_READER_COLUMNS)) {
      const columns = (await sql`
        SELECT a.attname
        FROM pg_attribute a
        WHERE a.attrelid = ${table}::regclass AND a.attnum > 0
          AND NOT a.attisdropped
          AND has_column_privilege(${SCOPE_READER_ROLE}, a.attrelid, a.attnum, 'SELECT')
        ORDER BY a.attname
      `) as { attname: string }[];

      if (columns.map((c) => c.attname).join() !== expected) {
        findings.push(
          `${SCOPE_READER_ROLE} can SELECT [${columns.map((c) => c.attname).join(", ")}] of ${table}, not exactly (${expected.split(",").join(", ")})`
        );
      }
    }

    const others = (await sql`
      SELECT c.relname,
             has_table_privilege(${SCOPE_READER_ROLE}, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS table_level,
             has_any_column_privilege(${SCOPE_READER_ROLE}, c.oid, 'INSERT,UPDATE,REFERENCES') AS write_column,
             has_any_column_privilege(${SCOPE_READER_ROLE}, c.oid, 'SELECT') AS any_select
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm')
    `) as {
      relname: string;
      table_level: boolean;
      write_column: boolean;
      any_select: boolean;
    }[];
    const stray = others
      .filter(
        (row) =>
          row.table_level ||
          row.write_column ||
          (row.any_select && !(row.relname in SCOPE_READER_COLUMNS))
      )
      .map((row) => row.relname);

    if (stray.length > 0) {
      findings.push(
        `${SCOPE_READER_ROLE} holds a privilege on [${stray.join(", ")}] beyond the three column SELECTs`
      );
    }
  }

  const fn = (await sql`
    SELECT p.prosecdef AS definer, p.provolatile::text AS volatility,
           p.proowner::regrole::text AS owner, p.proconfig AS config,
           ARRAY(
             SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC'
                         ELSE x.grantee::regrole::text END
             FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
             WHERE x.privilege_type = 'EXECUTE' ORDER BY 1) AS executors
    FROM pg_proc p
    WHERE p.oid = to_regprocedure(${SCOPE_READER_FUNCTION})
  `) as {
    definer: boolean;
    volatility: string;
    owner: string;
    config: string[] | null;
    executors: string[];
  }[];

  if (!fn[0]) {
    findings.push(`${SCOPE_READER_FUNCTION} is missing`);

    return findings;
  }

  if (!fn[0].definer) {
    findings.push(`${SCOPE_READER_FUNCTION} is not SECURITY DEFINER`);
  }
  if (fn[0].volatility !== "s") {
    findings.push(`${SCOPE_READER_FUNCTION} is not STABLE`);
  }
  if (fn[0].owner !== SCOPE_READER_ROLE) {
    findings.push(
      `${SCOPE_READER_FUNCTION} is owned by ${fn[0].owner}, not ${SCOPE_READER_ROLE}`
    );
  }
  if (
    !fn[0].config ||
    fn[0].config.length !== 1 ||
    fn[0].config[0] !== "search_path=public, pg_temp"
  ) {
    findings.push(
      `${SCOPE_READER_FUNCTION} search_path is not exactly "public, pg_temp"`
    );
  }
  if (fn[0].executors.join() !== `${SCOPE_READER_ROLE},awcms_worker`) {
    findings.push(
      `EXECUTE of ${SCOPE_READER_FUNCTION} is held by [${fn[0].executors.join(", ")}], not exactly its owner and awcms_worker`
    );
  }

  findings.push(...(await probeScopeReaderBehaviour(sql)));

  return findings;
}

/**
 * The behavioural probe, in a transaction that is ALWAYS rolled back. Skipped
 * when the connection cannot write fixtures past RLS and foreign keys (it needs
 * `session_replication_role`, a superuser right): the pin above is the part that
 * runs everywhere.
 */
export async function probeScopeReaderBehaviour(
  sql: Bun.SQL
): Promise<string[]> {
  const who = (await sql`
    SELECT rolsuper FROM pg_roles WHERE rolname = current_user
  `) as { rolsuper: boolean }[];

  if (!who[0]?.rolsuper) return [];

  const findings: string[] = [];
  const expect = (label: string, actual: unknown, wanted: unknown): void => {
    if (actual !== wanted) {
      findings.push(
        `${SCOPE_READER_FUNCTION}: ${label} answered ${String(actual)}, not ${String(wanted)}`
      );
    }
  };

  try {
    await sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;

      const id = () => crypto.randomUUID();
      const tenant = id();
      const hq = id();
      const branch = id();
      const sibling = id();
      const cycleA = id();
      const cycleB = id();
      const dead = id();
      const inactive = id();
      const person = (): string => id();
      const holder = person();
      const parentHolder = person();
      const siblingHolder = person();
      const wide = person();
      const future = person();
      const ended = person();
      const cycleHolder = person();
      const grantor = person();
      const now = new Date();
      const past = new Date(now.getTime() - 3_600_000);
      const later = new Date(now.getTime() + 3_600_000);

      await tx`INSERT INTO awcms_tenants (id, tenant_code, tenant_name) VALUES (${tenant}, ${`probe-${tenant.slice(0, 8)}`}, 'scope reader probe')`;

      const office = async (
        officeId: string,
        parent: string | null,
        extra: { status?: string; deleted?: boolean } = {}
      ) => {
        await tx`
          INSERT INTO awcms_offices (id, tenant_id, office_code, office_name, parent_office_id, status, deleted_at)
          VALUES (${officeId}, ${tenant}, ${`o-${officeId.slice(0, 8)}`}, 'probe', ${parent},
                  ${extra.status ?? "active"}, ${extra.deleted ? now : null})
        `;
      };

      await office(hq, null);
      await office(branch, hq);
      await office(sibling, hq);
      await office(dead, hq, { deleted: true });
      await office(inactive, hq, { status: "inactive" });
      await office(cycleA, null);
      await office(cycleB, cycleA);
      await tx`UPDATE awcms_offices SET parent_office_id = ${cycleB} WHERE id = ${cycleA}`;

      const assign = async (
        user: string,
        scopeType: string,
        scope: string,
        from: Date,
        to: Date | null
      ) => {
        await tx`
          INSERT INTO awcms_business_scope_assignments
            (tenant_id, tenant_user_id, scope_type, scope_id, effective_from,
             effective_to, granted_by_tenant_user_id, status)
          VALUES (${tenant}, ${user}, ${scopeType}, ${scope}, ${from}, ${to}, ${grantor}, 'active')
        `;
      };

      await assign(holder, "office", branch, past, null);
      await assign(parentHolder, "office", hq, past, null);
      await assign(siblingHolder, "office", sibling, past, null);
      await assign(wide, "tenant", tenant, past, null);
      // Holds an office INSIDE the cycle: covered if the chain were trusted, so
      // only the refusal of a cycle can make the answer false.
      await assign(cycleHolder, "office", cycleA, past, null);
      await assign(future, "office", branch, later, null);
      await assign(
        ended,
        "office",
        branch,
        new Date(past.getTime() - 3_600_000),
        past
      );
      // The same person is still confined by ANOTHER live assignment (a sibling
      // office): the ended one must not cover the branch any more.
      await assign(ended, "office", sibling, past, null);
      // A person whose ONLY assignment ended is no longer confined (the
      // confinement rule of ADR-0181): tenant-wide as far as this layer goes.
      const endedOnly = person();

      await assign(
        endedOnly,
        "office",
        branch,
        new Date(past.getTime() - 3_600_000),
        past
      );

      const pipeline = async (
        scopeType: string | null,
        scope: string | null
      ): Promise<string> => {
        const pipelineId = id();

        await tx`
          INSERT INTO awcms_crm_pipelines (id, tenant_id, code, name, scope_type, scope_id)
          VALUES (${pipelineId}, ${tenant}, ${`p-${pipelineId.slice(0, 8)}`}, 'probe', ${scopeType}, ${scope})
        `;

        return pipelineId;
      };

      const pBranch = await pipeline("office", branch);
      const pHq = await pipeline("office", hq);
      const pWide = await pipeline(null, null);
      const pOther = await pipeline("region", id());
      const pDead = await pipeline("office", dead);
      const pInactive = await pipeline("office", inactive);
      const pCycle = await pipeline("office", cycleB);

      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      const covers = async (
        pipelineId: string | null,
        user: string,
        at: Date = now
      ): Promise<boolean> =>
        (
          (await tx`
          SELECT awcms_crm_follow_up_recipient_covers_pipeline(
            ${tenant}::uuid, ${pipelineId}::uuid, ${user}::uuid, ${at}::timestamptz) AS covered
        `) as { covered: boolean }[]
        )[0]!.covered;

      expect(
        "a person with no assignment (tenant-wide)",
        await covers(pBranch, id()),
        true
      );
      expect(
        "a tenant-wide assignment holder on a scoped pipeline",
        await covers(pBranch, wide),
        true
      );
      expect(
        "the holder of the pipeline's own office",
        await covers(pBranch, holder),
        true
      );
      expect(
        "the holder of an ANCESTOR office",
        await covers(pBranch, parentHolder),
        true
      );
      expect(
        "a holder of a SIBLING office",
        await covers(pBranch, siblingHolder),
        false
      );
      expect(
        "a holder of a CHILD office on the parent's pipeline",
        await covers(pHq, holder),
        false
      );
      expect(
        "a confined person on a TENANT-WIDE pipeline",
        await covers(pWide, holder),
        false
      );
      expect(
        "a confined person on an UNKNOWN pipeline",
        await covers(null, holder),
        false
      );
      expect(
        "a confined person on a scope of another type",
        await covers(pOther, holder),
        false
      );
      expect(
        "an assignment that has not STARTED",
        await covers(pBranch, future),
        false
      );
      expect(
        "an assignment that has ENDED, the person still confined elsewhere",
        await covers(pBranch, ended),
        false
      );
      expect(
        "a person whose only assignment has ENDED (no longer confined)",
        await covers(pBranch, endedOnly),
        true
      );
      expect(
        "an assignment of a person who holds the parent, on a DELETED office",
        await covers(pDead, parentHolder),
        false
      );
      expect(
        "an assignment on an INACTIVE office",
        await covers(pInactive, parentHolder),
        false
      );
      expect("an office in a CYCLE", await covers(pCycle, parentHolder), false);
      expect(
        "an office in a CYCLE whose holder holds a member of it",
        await covers(pCycle, cycleHolder),
        false
      );

      let refused = "";

      try {
        await tx.savepoint(async (sp) => {
          await sp`
            SELECT awcms_crm_follow_up_recipient_covers_pipeline(
              ${id()}::uuid, ${pBranch}::uuid, ${holder}::uuid, ${now}::timestamptz)
          `;
        });
      } catch (error) {
        refused = String((error as { errno?: unknown }).errno ?? "");
      }

      expect(
        "a tenant argument that differs from the session context raises SQLSTATE",
        refused,
        "42501"
      );

      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) {
      findings.push(
        `${SCOPE_READER_FUNCTION}: the behavioural probe could not run (${error instanceof Error ? error.constructor.name : typeof error})`
      );
    }
  }

  return findings;
}
