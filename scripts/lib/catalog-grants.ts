/**
 * The grants a role holds in the current schema, read from the `pg_*` catalogs
 * (Issue #2421).
 *
 * `security:readiness` used `information_schema.role_table_grants` and
 * `column_privileges`. Those views show a grant only to a login that is a member
 * of the grantor or the grantee. The documented login of the command
 * (`awcms_app`) is a member of neither, so for every other role the views were
 * empty: a reviewed privilege was reported as lost, and an extra privilege was
 * not reported at all. The catalogs answer every login the same.
 *
 * The rows keep the shape and the meaning of the two views: an object with no
 * ACL carries its owner's default privileges, and a table-wide grant also shows
 * on every column.
 */

export type TableGrant = { table_name: string; privilege_type: string };

export type ColumnGrant = TableGrant & { column_name: string };

/** Table-level privileges `role` holds on the relations of the current schema. */
export async function readTableGrants(
  db: Bun.SQL,
  role: string
): Promise<TableGrant[]> {
  return (await db`
    SELECT c.relname::text AS table_name, a.privilege_type
    FROM pg_class c
    CROSS JOIN LATERAL aclexplode(
      coalesce(c.relacl, acldefault('r', c.relowner))
    ) a
    WHERE c.relnamespace = current_schema()::regnamespace
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND a.grantee = to_regrole(${role})::oid
    ORDER BY 1, 2
  `) as TableGrant[];
}

/**
 * Column privileges `role` holds in the current schema: the column grants, plus
 * every table-level grant of a privilege that exists per column.
 */
export async function readColumnGrants(
  db: Bun.SQL,
  role: string
): Promise<ColumnGrant[]> {
  return (await db`
    SELECT c.relname::text AS table_name, t.attname::text AS column_name,
           a.privilege_type
    FROM pg_class c
    JOIN pg_attribute t
      ON t.attrelid = c.oid AND t.attnum > 0 AND NOT t.attisdropped
    CROSS JOIN LATERAL aclexplode(t.attacl) a
    WHERE c.relnamespace = current_schema()::regnamespace
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND a.grantee = to_regrole(${role})::oid
    UNION
    SELECT c.relname::text, t.attname::text, a.privilege_type
    FROM pg_class c
    JOIN pg_attribute t
      ON t.attrelid = c.oid AND t.attnum > 0 AND NOT t.attisdropped
    CROSS JOIN LATERAL aclexplode(
      coalesce(c.relacl, acldefault('r', c.relowner))
    ) a
    WHERE c.relnamespace = current_schema()::regnamespace
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND a.grantee = to_regrole(${role})::oid
      AND a.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
    ORDER BY 1, 2, 3
  `) as ColumnGrant[];
}
