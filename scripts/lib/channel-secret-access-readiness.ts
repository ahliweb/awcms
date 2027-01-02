/**
 * `security:readiness` pins of the two roles of Issue #2352 (ADR-0148 section 5):
 *
 *   - `awcms_channel_webhook_secret_reader` (sql/1085) owns the one function
 *     through which the web role reads a webhook signing secret;
 *   - `awcms_channel_secret_rekey` (sql/1086) is the login of the key-rotation
 *     job.
 *
 * It also pins what the web role itself may select from the table (sql/1340):
 * every column but `ciphertext`, and no table-level SELECT
 * ({@link findChannelSecretAppReadFindings}).
 *
 * The exact text is pinned here and compared by the helpers of
 * `scripts/security-readiness.ts` (`findChannelSecretAccessFindings`); the roles
 * are checked by {@link findChannelSecretRoleFindings}. The pins say the objects
 * are the reviewed ones; {@link probeChannelSecretAccess} says they do what the
 * review assumed.
 */
import { probeConnection } from "./readiness-probe-connection";
import type {
  PinnedDefinerFunction,
  PinnedPolicy,
  PinnedTrigger
} from "../security-readiness";
import { findDedicatedRoleTimeoutFindings } from "./dedicated-role-timeouts";
import { skipProbe } from "./readiness-probe-skips";

export const CHANNEL_WEBHOOK_SECRET_READER_ROLE =
  "awcms_channel_webhook_secret_reader";
export const CHANNEL_REKEY_ROLE = "awcms_channel_secret_rekey";

const STORE_TABLE = "awcms_channel_secrets";
const APP_ROLE = "awcms_app";

type ColumnGrants = Readonly<
  Record<string, Readonly<Partial<Record<string, readonly string[]>>>>
>;

/** sql/1340: the columns the web role may select. `ciphertext` is not one. */
export const CHANNEL_SECRET_APP_SELECT_COLUMNS = [
  "created_at",
  "created_by",
  "id",
  "key_id",
  "purpose",
  "rotated_at",
  "tenant_id",
  "updated_at",
  "version"
] as const;

/** sql/1085: EVERY privilege the owner of the function holds, as columns. */
export const CHANNEL_WEBHOOK_SECRET_READER_COLUMN_GRANTS = {
  awcms_channel_secrets: {
    SELECT: ["ciphertext", "id", "purpose", "tenant_id"]
  }
} as const satisfies ColumnGrants;

/** sql/1086: EVERY privilege the rekey role holds, as columns. */
export const CHANNEL_SECRET_REKEY_COLUMN_GRANTS = {
  awcms_channel_secrets: {
    SELECT: ["ciphertext", "id", "key_id", "purpose", "tenant_id", "version"],
    UPDATE: ["ciphertext", "key_id", "rotated_at", "updated_at", "version"]
  },
  awcms_audit_events: {
    INSERT: [
      "action",
      "actor_tenant_id",
      "actor_tenant_user_id",
      "attributes",
      "correlation_id",
      "delegated_grant_id",
      "message",
      "module_key",
      "resource_id",
      "resource_type",
      "severity",
      "tenant_id"
    ]
  },
  awcms_tenants: { SELECT: ["id"] }
} as const satisfies ColumnGrants;

export const CHANNEL_WEBHOOK_SECRET_FUNCTION: PinnedDefinerFunction = {
  signature: "awcms_channel_webhook_secret_ciphertext(uuid,uuid)",
  owner: CHANNEL_WEBHOOK_SECRET_READER_ROLE,
  executors: [APP_ROLE],
  body: "BEGIN IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN RAISE EXCEPTION 'awcms_channel_webhook_secret_ciphertext: the tenant is not the transaction tenant' USING ERRCODE = '42501'; END IF; RETURN ( SELECT s.ciphertext FROM awcms_channel_secrets AS s WHERE s.tenant_id = p_tenant_id AND s.id = p_secret_id AND s.purpose = 'webhook_signing_secret' ); END;"
};

const COUNTERS = [
  "total",
  "rekeyed",
  "alreadyActive",
  "undecryptable",
  "remaining"
] as const;
const COUNTER_ARRAY = `ARRAY[${COUNTERS.map((key) => `'${key}'::text`).join(", ")}]`;

/** The RESTRICTIVE policies that name either role; no other policy may. */
export const CHANNEL_SECRET_ACCESS_POLICIES: readonly PinnedPolicy[] = [
  {
    table: STORE_TABLE,
    policy: "awcms_channel_secrets_webhook_secret_reader_purpose",
    role: CHANNEL_WEBHOOK_SECRET_READER_ROLE,
    command: "r",
    expression: "(purpose = 'webhook_signing_secret'::text)"
  },
  {
    table: "awcms_audit_events",
    policy: "awcms_audit_events_channel_secret_rekey_insert",
    role: CHANNEL_REKEY_ROLE,
    command: "a",
    expression: "",
    withCheck: `((module_key = 'channel_accounts'::text) AND (action = 'secrets_rekey'::text) AND (resource_type = 'channel_secrets'::text) AND (resource_id IS NULL) AND (severity = 'info'::text) AND (message = 'Channel secret rekey of a tenant run.'::text) AND (actor_tenant_user_id IS NULL) AND (actor_tenant_id IS NULL) AND (delegated_grant_id IS NULL) AND ((correlation_id IS NULL) OR (correlation_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text)) AND (jsonb_typeof(attributes) = 'object'::text) AND ((attributes - ${COUNTER_ARRAY}) = '{}'::jsonb) AND (attributes ?& ${COUNTER_ARRAY})${COUNTERS.map((key) => ` AND (jsonb_typeof((attributes -> '${key}'::text)) = 'number'::text)`).join("")}${COUNTERS.map((key) => ` AND ((attributes ->> '${key}'::text) ~ '^(0|[1-9][0-9]{0,8})$'::text)`).join("")})`
  }
];

/**
 * The guards on an UPDATE of a stored credential: sql/320 keeps the tenant, the
 * purpose and the id for every role (a purpose that could change would undo every
 * policy that reads it), sql/1086 bounds what the rekey role writes.
 */
export const CHANNEL_SECRET_GUARD_TRIGGERS: readonly PinnedTrigger[] = [
  {
    table: STORE_TABLE,
    trigger: "awcms_channel_secrets_immutability_guard",
    fn: "awcms_channel_secrets_immutability_guard",
    events: "update",
    body: "BEGIN IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.purpose IS DISTINCT FROM OLD.purpose OR NEW.id IS DISTINCT FROM OLD.id THEN RAISE EXCEPTION 'a channel secret tenant, purpose and id are immutable' USING ERRCODE = '23514'; END IF; IF NEW.version < OLD.version THEN RAISE EXCEPTION 'a channel secret version only moves forward' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  },
  {
    table: STORE_TABLE,
    trigger: "awcms_channel_secrets_rekey_guard",
    fn: "awcms_channel_secrets_rekey_guard",
    events: "update",
    body: "BEGIN IF current_user <> 'awcms_channel_secret_rekey' THEN RETURN NEW; END IF; IF NEW.key_id IS NOT DISTINCT FROM OLD.key_id OR NEW.key_id IS DISTINCT FROM split_part(NEW.ciphertext, ':', 2) OR NEW.version IS DISTINCT FROM OLD.version + 1 THEN RAISE EXCEPTION 'the rekey role only moves a channel secret to another key' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
  }
];

export type NarrowRoleRule = {
  role: string;
  grants: ColumnGrants;
  /** `regprocedure` texts the role may own; it may own no relation. */
  ownedFunctions: readonly string[];
  /** The rekey role logs in once an operator activates it; the owner never does. */
  mayLogIn: boolean;
  /**
   * The tables whose rows the role deletes. DELETE has no column form, so it is
   * the one table-level privilege a rule may name; it is required, not allowed.
   */
  tableDeletes?: readonly string[];
};

const ROLE_RULES: readonly NarrowRoleRule[] = [
  {
    role: CHANNEL_WEBHOOK_SECRET_READER_ROLE,
    grants: CHANNEL_WEBHOOK_SECRET_READER_COLUMN_GRANTS,
    ownedFunctions: [CHANNEL_WEBHOOK_SECRET_FUNCTION.signature],
    mayLogIn: false
  },
  {
    role: CHANNEL_REKEY_ROLE,
    grants: CHANNEL_SECRET_REKEY_COLUMN_GRANTS,
    ownedFunctions: [],
    mayLogIn: true
  }
];

/** Attributes, exact privileges, ownership and named policies of ONE narrow role, against the catalog. */
export async function findNarrowRoleFindings(
  db: Bun.SQL,
  rule: NarrowRoleRule
): Promise<string[]> {
  const { role } = rule;
  const findings: string[] = [];
  const attributes = (await db`
    SELECT r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb,
           r.rolreplication, r.rolcanlogin,
           (SELECT count(*)::int FROM pg_auth_members m
            WHERE m.roleid = r.oid OR m.member = r.oid) AS memberships
    FROM pg_roles r WHERE r.rolname = ${role}
  `) as Record<string, boolean | number>[];
  const row = attributes[0];

  if (!row) return [`role ${role} is missing`];

  for (const flag of [
    "rolsuper",
    "rolbypassrls",
    "rolcreaterole",
    "rolcreatedb",
    "rolreplication"
  ]) {
    if (row[flag]) findings.push(`role ${role} has ${flag}`);
  }

  if (row.rolcanlogin && !rule.mayLogIn) {
    findings.push(`role ${role} can log in; it only owns a function`);
  }
  if (Number(row.memberships) > 0) {
    findings.push(
      `role ${role} has role memberships (${row.memberships}); it must have no member and belong to no role`
    );
  }

  // From the catalog, not `information_schema`: that shows a grant only to a
  // member of the role that gave or holds it, and the readiness run is
  // documented with the web login, which is a member of neither.
  const tableLevel = (await db`
    SELECT c.relname AS table_name, a.privilege_type
    FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
    WHERE a.grantee = to_regrole(${role})::oid
      AND c.relnamespace = current_schema()::regnamespace
    ORDER BY 1, 2
  `) as { table_name: string; privilege_type: string }[];

  const deletes = new Set(rule.tableDeletes ?? []);

  for (const table of deletes) {
    if (
      !tableLevel.some(
        (grant) =>
          grant.table_name === table && grant.privilege_type === "DELETE"
      )
    ) {
      findings.push(`${role} lost the reviewed privilege DELETE on ${table}`);
    }
  }

  for (const grant of tableLevel) {
    if (grant.privilege_type === "DELETE" && deletes.has(grant.table_name)) {
      continue;
    }
    findings.push(
      `${role} holds ${grant.privilege_type} on ${grant.table_name} at table level; it may hold only the reviewed column privileges`
    );
  }

  const held = new Set(
    (
      (await db`
        SELECT a.privilege_type || ' ' || c.relname || '.' || t.attname AS held
        FROM pg_class c
        JOIN pg_attribute t ON t.attrelid = c.oid AND NOT t.attisdropped
        CROSS JOIN LATERAL aclexplode(t.attacl) a
        WHERE a.grantee = to_regrole(${role})::oid
          AND c.relnamespace = current_schema()::regnamespace
      `) as { held: string }[]
    ).map((entry) => entry.held)
  );
  const reviewed = new Set(
    Object.entries(rule.grants).flatMap(([table, privileges]) =>
      Object.entries(privileges).flatMap(([privilege, columns]) =>
        (columns ?? []).map((column) => `${privilege} ${table}.${column}`)
      )
    )
  );

  for (const grant of held) {
    if (!reviewed.has(grant)) {
      findings.push(
        `${role} holds ${grant}, which is not a reviewed privilege`
      );
    }
  }
  for (const grant of reviewed) {
    if (!held.has(grant)) {
      findings.push(`${role} lost the reviewed privilege ${grant}`);
    }
  }

  const owned = (await db`
    SELECT 'function ' || p.oid::regprocedure::text AS what
    FROM pg_proc p WHERE p.proowner = to_regrole(${role})::oid
    UNION ALL
    SELECT 'relation ' || c.oid::regclass::text
    FROM pg_class c WHERE c.relowner = to_regrole(${role})::oid
  `) as { what: string }[];

  for (const { what } of owned) {
    if (!rule.ownedFunctions.some((name) => what === `function ${name}`)) {
      findings.push(`${role} owns ${what}, which is not reviewed`);
    }
  }

  const policies = new Set(
    CHANNEL_SECRET_ACCESS_POLICIES.filter((pin) => pin.role === role).map(
      (pin) => pin.policy
    )
  );
  const named = (await db`
    SELECT c.relname AS table_name, p.polname AS policy
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
    WHERE to_regrole(${role})::oid = ANY (p.polroles)
  `) as { table_name: string; policy: string }[];

  for (const policy of named) {
    if (!policies.has(policy.policy)) {
      findings.push(
        `${policy.table_name} policy ${policy.policy} names ${role} and is not reviewed`
      );
    }
  }

  return findings;
}

/**
 * The EFFECTIVE read right of the web role on the store (sql/1340): a grant to
 * `PUBLIC` or through a membership counts, so this asks `has_*_privilege`.
 * `has_column_privilege` is true under a table-wide grant as well.
 */
export async function findChannelSecretAppReadFindings(
  db: Bun.SQL
): Promise<string[]> {
  const rows = (await db`
    SELECT a.attname::text AS column_name,
           has_column_privilege(r.oid, a.attrelid, a.attnum, 'SELECT') AS held,
           has_table_privilege(r.oid, a.attrelid, 'SELECT') AS whole_table
    FROM pg_roles r
    JOIN pg_attribute a ON a.attrelid = to_regclass(${STORE_TABLE})
      AND a.attnum > 0 AND NOT a.attisdropped
    WHERE r.rolname = ${APP_ROLE}
    ORDER BY 1
  `) as { column_name: string; held: boolean; whole_table: boolean }[];

  if (rows.length === 0) {
    return [`role ${APP_ROLE} or table ${STORE_TABLE} is missing`];
  }

  const findings: string[] = [];
  const reviewed: readonly string[] = CHANNEL_SECRET_APP_SELECT_COLUMNS;

  if (rows[0]!.whole_table) {
    findings.push(
      `${APP_ROLE} holds SELECT on ${STORE_TABLE} at table level (sql/1340)`
    );
  }
  for (const { column_name: column, held } of rows) {
    if (held && !reviewed.includes(column)) {
      findings.push(
        `${APP_ROLE} can select ${STORE_TABLE}.${column}, which is not a reviewed column (sql/1340)`
      );
    }
    if (!held && reviewed.includes(column)) {
      findings.push(
        `${APP_ROLE} lost SELECT on ${STORE_TABLE}.${column} (sql/1340)`
      );
    }
  }

  return findings;
}

/** Attributes, exact privileges, ownership and policies of both roles, and the session bounds of the one that logs in. */
export async function findChannelSecretRoleFindings(
  db: Bun.SQL
): Promise<string[]> {
  const findings: string[] = [];

  for (const rule of ROLE_RULES) {
    findings.push(...(await findNarrowRoleFindings(db, rule)));
  }

  findings.push(
    ...(await findDedicatedRoleTimeoutFindings(db, CHANNEL_REKEY_ROLE))
  );

  return findings;
}

class ProbeRollback extends Error {}

export type ChannelSecretProbeResult = { ran: boolean; findings: string[] };

/**
 * Inside ONE transaction that is always rolled back: two throwaway tenants with
 * one webhook secret each and one access token, then the web role and the rekey
 * role assumed with `SET LOCAL ROLE`. A connection that cannot assume them skips
 * it, and the pins still apply.
 */
export async function probeChannelSecretAccess(
  sql: Bun.SQL
): Promise<ChannelSecretProbeResult> {
  sql = probeConnection(sql);

  const can = (await sql`
    SELECT rolsuper AS can FROM pg_roles WHERE rolname = current_user
  `) as { can: boolean }[];

  if (!can[0]?.can) {
    return skipProbe("probeChannelSecretAccess", { ran: false, findings: [] });
  }

  const findings: string[] = [];

  try {
    await sql.begin(async (tx) => {
      const enter = (tenantId: string) =>
        tx`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
      const store = async (tenantId: string, purpose: string) => {
        await enter(tenantId);

        const rows = (await tx`
          INSERT INTO awcms_channel_secrets
            (tenant_id, purpose, ciphertext, key_id)
          VALUES (${tenantId}, ${purpose}, 'v2:k1:AA:AA:AA', 'k1')
          RETURNING id
        `) as { id: string }[];

        return rows[0]!.id;
      };
      /** The SQLSTATE of a refusal, or `null` when the statement went through. */
      const refusal = async (
        run: (sp: Bun.SQL) => Promise<unknown>
      ): Promise<string | null> => {
        try {
          await tx.savepoint(async (sp) => {
            await run(sp);
          });

          return null;
        } catch (error) {
          return String((error as { errno?: unknown }).errno ?? "unknown");
        }
      };
      const owner = crypto.randomUUID();
      const other = crypto.randomUUID();

      for (const tenantId of [owner, other]) {
        const code = `secret-${tenantId.slice(0, 8)}`;

        await tx`
          INSERT INTO awcms_tenants (id, tenant_code, tenant_name)
          VALUES (${tenantId}, ${code}, ${code})
        `;
      }

      const foreign = await store(other, "webhook_signing_secret");
      const secret = await store(owner, "webhook_signing_secret");
      const token = await store(owner, "provider_access_token");

      await tx.unsafe(`SET LOCAL ROLE ${APP_ROLE}`);

      const answers = async (
        tenantId: string,
        secretId: string
      ): Promise<string> => {
        let answer: string | null = null;
        const refused = await refusal(async (sp) => {
          const rows = (await sp`
            SELECT awcms_channel_webhook_secret_ciphertext(
              ${tenantId}::uuid, ${secretId}::uuid) IS NOT NULL AS found
          `) as { found: boolean }[];

          answer = rows[0]!.found ? "value" : "null";
        });

        return refused ?? answer ?? "nothing";
      };

      if ((await answers(owner, secret)) !== "value") {
        findings.push(
          `${APP_ROLE} cannot read a webhook secret of its own tenant (sql/1085)`
        );
      }
      if ((await answers(owner, token)) !== "null") {
        findings.push(
          `the webhook secret function does not answer NULL for an access token (sql/1085)`
        );
      }
      if ((await answers(owner, foreign)) !== "null") {
        findings.push(
          `the webhook secret function does not answer NULL for another tenant's row (sql/1085)`
        );
      }
      if ((await answers(other, foreign)) !== "42501") {
        findings.push(
          `the webhook secret function does not refuse a tenant that is not the transaction tenant (sql/1085)`
        );
      }

      const direct = await refusal(
        (sp) => sp`
          SELECT ciphertext FROM awcms_channel_secrets WHERE id = ${secret}
        `
      );

      if (direct !== "42501") {
        findings.push(
          `${APP_ROLE} can select a ciphertext from the table (sql/1340)`
        );
      }

      const relabelled = await refusal(
        (sp) => sp`
          UPDATE awcms_channel_secrets SET purpose = 'webhook_signing_secret'
          WHERE id = ${token}
        `
      );

      if (relabelled !== "23514") {
        findings.push(
          `the purpose of a stored credential can be changed (sql/320), which undoes every policy that reads it`
        );
      }

      await tx.unsafe(`SET LOCAL ROLE ${CHANNEL_REKEY_ROLE}`);

      const move = (ciphertext: string, keyId: string) =>
        refusal(
          (sp) => sp`
            UPDATE awcms_channel_secrets
            SET ciphertext = ${ciphertext}, key_id = ${keyId},
                version = version + 1
            WHERE id = ${token}
          `
        );

      if ((await move("v2:k1:BB:BB:BB", "k1")) !== "23514") {
        findings.push(
          `${CHANNEL_REKEY_ROLE} can replace a value without moving it to another key (sql/1086)`
        );
      }
      if ((await move("v2:k2:BB:BB:BB", "k2")) !== null) {
        findings.push(
          `${CHANNEL_REKEY_ROLE} cannot move a value to another key (sql/1086)`
        );
      }

      throw new ProbeRollback();
    });
  } catch (error) {
    if (!(error instanceof ProbeRollback)) throw error;
  }

  return { ran: true, findings };
}
