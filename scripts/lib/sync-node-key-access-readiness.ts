/**
 * `security:readiness` pins of the sync node key store (ADR-0200 section 2,
 * sql/1560): the rights of the web and worker roles on the table, the narrow
 * owner role of the reader function, the function and the guard trigger. The
 * texts are compared by the helpers of `scripts/security-readiness.ts`
 * (`findSyncNodeKeyAccessFindings`).
 */
import type {
  PinnedDefinerFunction,
  PinnedTrigger
} from "../security-readiness";

export const SYNC_NODE_KEY_TABLE = "awcms_sync_node_keys";
export const SYNC_NODE_KEY_READER_ROLE = "awcms_sync_node_key_reader";

/** sql/1560: the columns the web role may select. `ciphertext` is not one. */
export const SYNC_NODE_KEY_APP_SELECT_COLUMNS: readonly string[] = [
  "created_at",
  "created_by",
  "first_used_at",
  "id",
  "last_used_at",
  "node_id",
  "overlap_days",
  "retire_at",
  "revoke_reason",
  "revoked_at",
  "revoked_by",
  "ring_key_id",
  "slot",
  "tenant_id"
];

/** sql/1560: the columns that record use and end. */
export const SYNC_NODE_KEY_APP_UPDATE_COLUMNS: readonly string[] = [
  "ciphertext",
  "first_used_at",
  "last_used_at",
  "retire_at",
  "revoke_reason",
  "revoked_at",
  "revoked_by",
  "ring_key_id"
];

/** sql/1800: the columns a new key needs, and no other. */
export const SYNC_NODE_KEY_APP_INSERT_COLUMNS: readonly string[] = [
  "ciphertext",
  "created_by",
  "id",
  "node_id",
  "overlap_days",
  "ring_key_id",
  "slot",
  "tenant_id"
];

/** sql/1560: EVERY privilege the owner of the function holds, as columns. */
export const SYNC_NODE_KEY_READER_COLUMN_GRANTS = {
  awcms_sync_node_keys: {
    SELECT: [
      "ciphertext",
      "first_used_at",
      "id",
      "node_id",
      "overlap_days",
      "retire_at",
      "revoked_at",
      "slot",
      "tenant_id"
    ]
  },
  awcms_sync_nodes: { SELECT: ["id", "node_code", "tenant_id"] }
} as const;

export const SYNC_NODE_KEY_FUNCTION: PinnedDefinerFunction = {
  signature: "awcms_sync_node_keys_live(uuid,text)",
  owner: SYNC_NODE_KEY_READER_ROLE,
  executors: ["awcms_app"],
  returns: "set",
  body: "BEGIN IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM NULLIF(current_setting('app.current_tenant_id', true), '')::uuid THEN RAISE EXCEPTION 'awcms_sync_node_keys_live: the tenant is not the transaction tenant' USING ERRCODE = '42501'; END IF; RETURN QUERY SELECT k.id, k.node_id, k.ciphertext, k.overlap_days, k.first_used_at, k.retire_at FROM awcms_sync_node_keys AS k JOIN awcms_sync_nodes AS n ON n.tenant_id = k.tenant_id AND n.id = k.node_id WHERE k.tenant_id = p_tenant_id AND n.tenant_id = p_tenant_id AND n.node_code = p_node_code AND k.revoked_at IS NULL AND (k.retire_at IS NULL OR k.retire_at > now()) ORDER BY k.slot; END;"
};

export const SYNC_NODE_KEY_GUARD_TRIGGER: PinnedTrigger = {
  table: SYNC_NODE_KEY_TABLE,
  trigger: "awcms_sync_node_keys_guard",
  fn: "awcms_sync_node_keys_guard",
  events: "update",
  body: "BEGIN IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.node_id IS DISTINCT FROM OLD.node_id OR NEW.slot IS DISTINCT FROM OLD.slot OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.overlap_days IS DISTINCT FROM OLD.overlap_days THEN RAISE EXCEPTION 'a sync node key does not change its identity or creation' USING ERRCODE = '23514'; END IF; IF OLD.revoked_at IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN RAISE EXCEPTION 'a revoked sync node key is final' USING ERRCODE = '23514'; END IF; IF OLD.first_used_at IS NOT NULL AND NEW.first_used_at IS DISTINCT FROM OLD.first_used_at THEN RAISE EXCEPTION 'the first use of a sync node key is written once' USING ERRCODE = '23514'; END IF; IF OLD.retire_at IS NOT NULL AND (NEW.retire_at IS NULL OR NEW.retire_at > OLD.retire_at) THEN RAISE EXCEPTION 'the end of a sync node key does not move later' USING ERRCODE = '23514'; END IF; -- The re-encryption job (a later migration) logs in as its own role; the web -- role may only erase. IF ((NEW.ciphertext IS DISTINCT FROM OLD.ciphertext AND NEW.ciphertext IS NOT NULL) OR (NEW.ring_key_id IS DISTINCT FROM OLD.ring_key_id AND NEW.ring_key_id IS NOT NULL)) AND pg_has_role(current_user, 'awcms_app', 'USAGE') AND NOT EXISTS ( SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper ) THEN RAISE EXCEPTION 'the web role only erases a sync node key ciphertext' USING ERRCODE = '23514'; END IF; RETURN NEW; END;"
};

/**
 * The EFFECTIVE rights of the web and worker roles on the store: a grant to
 * `PUBLIC` or through a membership counts, so this asks `has_*_privilege`.
 */
export async function findSyncNodeKeyRightFindings(
  db: Bun.SQL
): Promise<string[]> {
  const rows = (await db`
    SELECT r.rolname::text AS role_name, a.attname::text AS column_name,
           has_column_privilege(r.oid, a.attrelid, a.attnum, 'SELECT') AS sel,
           has_column_privilege(r.oid, a.attrelid, a.attnum, 'INSERT') AS ins,
           has_column_privilege(r.oid, a.attrelid, a.attnum, 'UPDATE') AS upd,
           has_table_privilege(r.oid, a.attrelid, 'SELECT') AS whole_select,
           has_table_privilege(r.oid, a.attrelid, 'UPDATE') AS whole_update,
           has_table_privilege(r.oid, a.attrelid, 'INSERT') AS whole_insert,
           has_table_privilege(r.oid, a.attrelid, 'DELETE') AS del,
           has_table_privilege(r.oid, a.attrelid, 'TRUNCATE') AS trunc
    FROM pg_roles r
    JOIN pg_attribute a ON a.attrelid = to_regclass(${SYNC_NODE_KEY_TABLE})
      AND a.attnum > 0 AND NOT a.attisdropped
    WHERE r.rolname IN ('awcms_app', 'awcms_worker')
    ORDER BY 1, 2
  `) as {
    role_name: string;
    column_name: string;
    sel: boolean;
    ins: boolean;
    upd: boolean;
    whole_select: boolean;
    whole_update: boolean;
    whole_insert: boolean;
    del: boolean;
    trunc: boolean;
  }[];
  const app = rows.filter((row) => row.role_name === "awcms_app");

  if (app.length === 0) {
    return [`role awcms_app or table ${SYNC_NODE_KEY_TABLE} is missing`];
  }

  const findings: string[] = [];
  const registration = (await db`
    SELECT pg_get_expr(d.adbin, d.adrelid) AS expression
    FROM pg_attribute a
    JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = to_regclass('awcms_sync_nodes')
      AND a.attname = 'registration'
  `) as { expression: string }[];

  if (registration[0]?.expression !== "'self'::text") {
    findings.push(
      "awcms_sync_nodes.registration does not default to 'self', so a registered node could be activated without its own key (sql/1800)"
    );
  }

  if (app[0]!.whole_select || app[0]!.whole_update || app[0]!.whole_insert) {
    findings.push(
      `awcms_app holds SELECT, INSERT or UPDATE on ${SYNC_NODE_KEY_TABLE} at table level`
    );
  }
  if (app[0]!.del || app[0]!.trunc) {
    findings.push(
      `awcms_app can DELETE or TRUNCATE ${SYNC_NODE_KEY_TABLE} (sql/1560)`
    );
  }

  for (const row of app) {
    const column = row.column_name;
    const expected = [
      ["SELECT", row.sel, SYNC_NODE_KEY_APP_SELECT_COLUMNS.includes(column)],
      ["UPDATE", row.upd, SYNC_NODE_KEY_APP_UPDATE_COLUMNS.includes(column)],
      ["INSERT", row.ins, SYNC_NODE_KEY_APP_INSERT_COLUMNS.includes(column)]
    ] as const;

    for (const [privilege, held, reviewed] of expected) {
      if (held !== reviewed) {
        findings.push(
          `awcms_app ${held ? "holds an unreviewed" : "lost the"} ${privilege} on ${SYNC_NODE_KEY_TABLE}.${column} (sql/1560, sql/1800)`
        );
      }
    }
  }

  if (
    rows.some(
      (row) =>
        row.role_name === "awcms_worker" &&
        (row.sel || row.ins || row.upd || row.del || row.trunc)
    )
  ) {
    findings.push(
      `awcms_worker holds a privilege on ${SYNC_NODE_KEY_TABLE}; it may hold none (sql/1560)`
    );
  }

  return findings;
}
