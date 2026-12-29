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
 *     exactly nine tables (the pipeline catalogue, the office tree, the
 *     assignments and the six that say whether a person holds the key), and no
 *     other privilege on any relation;
 *   - behaviour (superuser connection only, otherwise SKIPPED and so absent from
 *     a readiness run on the usual production `awcms_app` connection, like the
 *     other role probes; the integration test and `tests/security-readiness-
 *     crm-follow-up-scope-reader.test.ts` run it on a superuser): a person with
 *     no confining assignment is covered only through a tenant-scope grant of
 *     `crm_follow_up.tasks.read` (direct or through a group; not through a scoped
 *     grant, not through a soft-deleted role); a confined person must hold the key
 *     and covers a pipeline of the office they hold and of an office under it,
 *     not of a sibling, a parent, a tenant-wide pipeline, an unknown pipeline, a
 *     deleted or inactive office, an office in a cycle (including a cycle that
 *     only the ANCESTORS of the office are in); an assignment that has not started,
 *     has ended or was revoked covers nothing; a tenant argument that differs from
 *     the session's context is refused (42501).
 *
 * Returns the findings (empty when clean).
 */
import { probeConnection } from "./readiness-probe-connection";
import { skipProbe } from "./readiness-probe-skips";

export const SCOPE_READER_ROLE = "awcms_crm_follow_up_scope_reader";
export const SCOPE_READER_FUNCTION =
  "awcms_crm_follow_up_recipient_coverage(uuid, uuid, uuid, timestamptz)";

/** The exact column set the owner may read, per table (sorted). */
export const SCOPE_READER_COLUMNS: Readonly<Record<string, string>> = {
  awcms_business_scope_assignments:
    "effective_from,effective_to,scope_id,scope_type,status,tenant_id,tenant_user_id",
  awcms_crm_pipelines: "id,scope_id,scope_type,tenant_id",
  awcms_offices: "deleted_at,id,parent_office_id,status,tenant_id",
  awcms_access_policies:
    "effective_from,effective_to,role_id,scope_type,status,subject_type,tenant_id,tenant_user_id,user_group_id",
  awcms_user_groups: "deleted_at,id,tenant_id",
  awcms_user_group_members: "tenant_id,tenant_user_id,user_group_id",
  awcms_roles: "deleted_at,id,tenant_id",
  awcms_role_permissions: "permission_id,role_id,tenant_id",
  awcms_permissions: "action,activity_code,id,module_key"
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
        `${SCOPE_READER_ROLE} holds a privilege on [${stray.join(", ")}] beyond the column SELECTs`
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
  sql = probeConnection(sql);

  const who = (await sql`
    SELECT rolsuper FROM pg_roles WHERE rolname = current_user
  `) as { rolsuper: boolean }[];

  if (!who[0]?.rolsuper) return skipProbe("probeScopeReaderBehaviour", []);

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

      const permission = (await tx`
        SELECT id FROM awcms_permissions
        WHERE module_key = 'crm_follow_up' AND activity_code = 'tasks' AND action = 'read'
      `) as { id: string }[];

      const updatePermission = (await tx`
        SELECT id FROM awcms_permissions
        WHERE module_key = 'crm_follow_up' AND activity_code = 'tasks' AND action = 'update'
      `) as { id: string }[];

      const rulesRead = (await tx`
        SELECT id FROM awcms_permissions
        WHERE module_key = 'crm_follow_up' AND activity_code = 'rules' AND action = 'read'
      `) as { id: string }[];

      if (!permission[0] || !updatePermission[0] || !rulesRead[0]) {
        throw new Error(
          "the permissions crm_follow_up.tasks.read and .update are not seeded"
        );
      }

      const id = () => crypto.randomUUID();
      const tenant = id();
      const hq = id();
      const branch = id();
      const sibling = id();
      const cycleA = id();
      const cycleB = id();
      const tailX = id();
      const tailA = id();
      const tailB = id();
      const dead = id();
      const inactive = id();
      const grantor = id();
      const now = new Date();
      const past = new Date(now.getTime() - 3_600_000);
      const later = new Date(now.getTime() + 3_600_000);
      const person = (): string => id();

      await tx`INSERT INTO awcms_tenants (id, tenant_code, tenant_name) VALUES (${tenant}, ${`probe-${tenant.slice(0, 8)}`}, 'scope reader probe')`;

      // The key: a live role and a deleted one, both carrying it.
      const liveRole = id();
      const deletedRole = id();

      for (const [roleId, deleted] of [
        [liveRole, false],
        [deletedRole, true]
      ] as const) {
        await tx`
          INSERT INTO awcms_roles (id, tenant_id, role_code, role_name, deleted_at)
          VALUES (${roleId}, ${tenant}, ${`r-${roleId.slice(0, 8)}`}, 'probe', ${deleted ? now : null})
        `;
        await tx`
          INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
          VALUES (${tenant}, ${roleId}, ${permission[0]!.id})
        `;
      }

      // A live role that carries ONLY crm_follow_up.tasks.update, not the key.
      const updateRole = id();

      await tx`
        INSERT INTO awcms_roles (id, tenant_id, role_code, role_name)
        VALUES (${updateRole}, ${tenant}, ${`r-${updateRole.slice(0, 8)}`}, 'probe')
      `;
      await tx`
        INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
        VALUES (${tenant}, ${updateRole}, ${updatePermission[0]!.id})
      `;

      // And one that carries ONLY crm_follow_up.rules.read (the same module and
      // action as the key, another activity).
      const rulesRole = id();

      await tx`
        INSERT INTO awcms_roles (id, tenant_id, role_code, role_name)
        VALUES (${rulesRole}, ${tenant}, ${`r-${rulesRole.slice(0, 8)}`}, 'probe')
      `;
      await tx`
        INSERT INTO awcms_role_permissions (tenant_id, role_id, permission_id)
        VALUES (${tenant}, ${rulesRole}, ${rulesRead[0]!.id})
      `;

      const policy = async (
        user: string | null,
        role: string,
        scopeType: string,
        scope: string,
        group: string | null = null,
        status = "active",
        window: { from?: Date; to?: Date | null } = {}
      ) => {
        await tx`
          INSERT INTO awcms_access_policies
            (tenant_id, subject_type, tenant_user_id, user_group_id, role_id,
             scope_type, scope_id, granted_by_tenant_user_id, status, effective_from,
             effective_to, revoked_at, revoked_by_tenant_user_id, revoke_reason)
          VALUES (${tenant}, ${group ? "user_group" : "tenant_user"}, ${user}, ${group}, ${role},
                  ${scopeType}, ${scope}, ${grantor}, ${status}, ${window.from ?? past},
                  ${window.to ?? null}, ${status === "revoked" ? now : null}, ${status === "revoked" ? grantor : null},
                  ${status === "revoked" ? "probe" : null})
        `;
      };
      const wideKey = (user: string) =>
        policy(user, liveRole, "tenant", tenant);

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
      // A cycle ONLY in the ancestors of the office: X -> A, A <-> B, with X
      // itself in no cycle, so its own subtree is well formed.
      await office(tailA, null);
      await office(tailB, tailA);
      await tx`UPDATE awcms_offices SET parent_office_id = ${tailB} WHERE id = ${tailA}`;
      await office(tailX, tailA);

      const assign = async (
        user: string,
        scope: string,
        from: Date,
        to: Date | null,
        status = "active"
      ) => {
        await tx`
          INSERT INTO awcms_business_scope_assignments
            (tenant_id, tenant_user_id, scope_type, scope_id, effective_from,
             effective_to, granted_by_tenant_user_id, status, revoked_at,
             revoked_by_tenant_user_id, revoke_reason)
          VALUES (${tenant}, ${user}, 'office', ${scope}, ${from}, ${to}, ${grantor}, ${status},
                  ${status === "revoked" ? now : null}, ${status === "revoked" ? grantor : null},
                  ${status === "revoked" ? "probe" : null})
        `;
      };

      const holder = person();
      const parentHolder = person();
      const siblingHolder = person();
      const future = person();
      const ended = person();
      const endedOnly = person();
      const revoked = person();
      const cycleHolder = person();
      const tailHolder = person();
      const noKey = person();
      const wide = person();
      const scopedOnly = person();
      const viaGroup = person();
      const viaDeletedRole = person();

      // Confined people all hold the key (tenant-wide), except `noKey`.
      for (const user of [
        holder,
        parentHolder,
        siblingHolder,
        future,
        ended,
        endedOnly,
        revoked,
        cycleHolder,
        tailHolder,
        wide
      ]) {
        await wideKey(user);
      }

      await assign(holder, branch, past, null);
      await assign(parentHolder, hq, past, null);
      await assign(siblingHolder, sibling, past, null);
      await assign(future, branch, later, null);
      await assign(ended, branch, new Date(past.getTime() - 3_600_000), past);
      // Still confined by ANOTHER live assignment: the ended one covers nothing.
      await assign(ended, sibling, past, null);
      // Only assignment ended: no longer confined (ADR-0181), key held wide.
      await assign(
        endedOnly,
        branch,
        new Date(past.getTime() - 3_600_000),
        past
      );
      // REVOKED with no end date: `status` is what ends it. Still confined by a
      // live assignment elsewhere.
      await assign(revoked, branch, past, null, "revoked");
      await assign(revoked, sibling, past, null);
      await assign(cycleHolder, cycleA, past, null);
      await assign(tailHolder, tailA, past, null);
      // Assigned and covering, but holds no key at all.
      await assign(noKey, branch, past, null);
      // A tenant-scope assignment never confines.
      await tx`
        INSERT INTO awcms_business_scope_assignments
          (tenant_id, tenant_user_id, scope_type, scope_id, effective_from,
           granted_by_tenant_user_id, status)
        VALUES (${tenant}, ${wide}, 'tenant', ${tenant}, ${past}, ${grantor}, 'active')
      `;
      // The key only through a SCOPED grant, no confining assignment.
      await policy(scopedOnly, liveRole, "office", branch);
      // The key tenant-wide through a GROUP, and through a deleted role.
      const group = id();

      await tx`INSERT INTO awcms_user_groups (id, tenant_id, group_code, group_name) VALUES (${group}, ${tenant}, ${`g-${group.slice(0, 8)}`}, 'probe')`;
      await tx`INSERT INTO awcms_user_group_members (tenant_id, user_group_id, tenant_user_id, added_by_tenant_user_id) VALUES (${tenant}, ${group}, ${viaGroup}, ${grantor})`;
      await policy(null, liveRole, "tenant", tenant, group);
      await policy(viaDeletedRole, deletedRole, "tenant", tenant);

      // The key through a grant that is NOT in force, for every branch of the
      // grants-in-force join, and through roles that do not carry it.
      const defective: [string, string][] = [];
      const hourAgo = new Date(now.getTime() - 3_600_000);
      const twoHoursAgo = new Date(now.getTime() - 7_200_000);

      for (const branchKind of ["direct", "group"] as const) {
        for (const variant of [
          "revoked",
          "expired",
          "not yet started"
        ] as const) {
          const user = person();
          const window =
            variant === "expired"
              ? { from: twoHoursAgo, to: hourAgo }
              : variant === "not yet started"
                ? { from: later }
                : {};
          const status = variant === "revoked" ? "revoked" : "active";

          if (branchKind === "direct") {
            await policy(
              user,
              liveRole,
              "tenant",
              tenant,
              null,
              status,
              window
            );
          } else {
            const g = id();

            await tx`INSERT INTO awcms_user_groups (id, tenant_id, group_code, group_name) VALUES (${g}, ${tenant}, ${`g-${g.slice(0, 8)}`}, 'probe')`;
            await tx`INSERT INTO awcms_user_group_members (tenant_id, user_group_id, tenant_user_id, added_by_tenant_user_id) VALUES (${tenant}, ${g}, ${user}, ${grantor})`;
            await policy(null, liveRole, "tenant", tenant, g, status, window);
          }

          defective.push([`a ${variant} ${branchKind} grant of the key`, user]);
        }
      }

      const inDeletedGroup = person();
      const deletedGroup = id();

      await tx`INSERT INTO awcms_user_groups (id, tenant_id, group_code, group_name, deleted_at) VALUES (${deletedGroup}, ${tenant}, ${`g-${deletedGroup.slice(0, 8)}`}, 'probe', ${now})`;
      await tx`INSERT INTO awcms_user_group_members (tenant_id, user_group_id, tenant_user_id, added_by_tenant_user_id) VALUES (${tenant}, ${deletedGroup}, ${inDeletedGroup}, ${grantor})`;
      await policy(null, liveRole, "tenant", tenant, deletedGroup);
      defective.push(["a grant through a DELETED group", inDeletedGroup]);

      const rulesOnly = person();

      await policy(rulesOnly, rulesRole, "tenant", tenant);
      defective.push([
        "a tenant-wide role that carries only rules.read",
        rulesOnly
      ]);

      const updateOnly = person();

      await policy(updateOnly, updateRole, "tenant", tenant);
      defective.push([
        "a tenant-wide role that carries only tasks.update",
        updateOnly
      ]);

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
      const pTail = await pipeline("office", tailX);

      await tx`SELECT set_config('app.current_tenant_id', ${tenant}, true)`;

      const answer = async (
        pipelineId: string | null,
        user: string
      ): Promise<string> =>
        (
          (await tx`
          SELECT awcms_crm_follow_up_recipient_coverage(
            ${tenant}::uuid, ${pipelineId}::uuid, ${user}::uuid, ${now}::timestamptz) AS coverage
        `) as { coverage: string }[]
        )[0]!.coverage;
      const covers = async (
        pipelineId: string | null,
        user: string
      ): Promise<boolean> => (await answer(pipelineId, user)) === "covered";

      expect(
        "a person with no assignment and NO key",
        await covers(pBranch, id()),
        false
      );
      expect(
        "a person with no confining assignment who holds the key tenant-wide",
        await covers(pBranch, wide),
        true
      );
      expect(
        "the same person on a TENANT-WIDE pipeline",
        await covers(pWide, wide),
        true
      );
      expect(
        "a person with no confining assignment who holds the key only through a SCOPED grant",
        await covers(pBranch, scopedOnly),
        false
      );
      expect(
        "a person who holds the key tenant-wide through a GROUP",
        await covers(pBranch, viaGroup),
        true
      );
      expect(
        "a person whose only tenant-wide grant is through a DELETED role",
        await covers(pBranch, viaDeletedRole),
        false
      );
      expect(
        "a confined holder of the office who holds NO key",
        await covers(pBranch, noKey),
        false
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
        "a person whose only assignment has ENDED (no longer confined, key held wide)",
        await covers(pBranch, endedOnly),
        true
      );
      expect(
        "an assignment that was REVOKED (no end date), the person still confined elsewhere",
        await covers(pBranch, revoked),
        false
      );
      expect(
        "a holder of the parent on a DELETED office",
        await covers(pDead, parentHolder),
        false
      );
      expect(
        "a holder of the parent on an INACTIVE office",
        await covers(pInactive, parentHolder),
        false
      );
      expect("an office in a CYCLE", await covers(pCycle, parentHolder), false);
      expect(
        "an office in a CYCLE whose holder holds a member of it",
        await covers(pCycle, cycleHolder),
        false
      );
      expect(
        "an office whose ANCESTORS are in a cycle, held by a member of that cycle",
        await covers(pTail, tailHolder),
        false
      );

      for (const [label, user] of defective) {
        expect(
          `${label} (no confining assignment)`,
          await answer(pBranch, user),
          "permission_missing"
        );
      }

      expect(
        "the reason for a person who holds no key",
        await answer(pBranch, noKey),
        "permission_missing"
      );
      expect(
        "the reason for a person who holds the key but not the scope",
        await answer(pBranch, siblingHolder),
        "scope_lost"
      );

      let refused = "";

      try {
        await tx.savepoint(async (sp) => {
          await sp`
            SELECT awcms_crm_follow_up_recipient_coverage(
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
        `${SCOPE_READER_FUNCTION}: the behavioural probe could not run (${error instanceof Error ? error.message.slice(0, 120) : typeof error})`
      );
    }
  }

  return findings;
}
