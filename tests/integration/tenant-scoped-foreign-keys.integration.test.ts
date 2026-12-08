import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { TENANT_SCOPED_FOREIGN_KEY_LEDGER } from "../../scripts/lib/tenant-scoped-fk-ledger";
import {
  getAdminSql,
  integrationEnabled,
  setupIntegrationDatabase,
  teardownIntegrationDatabase
} from "./harness";

const suite = integrationEnabled ? describe : describe.skip;

/**
 * Every single-column foreign key whose child AND parent both carry
 * `tenant_id` (parent is not `awcms_tenants`). Composite keys that include
 * `tenant_id` and same-tenant triggers are the sanctioned alternatives and are
 * therefore not listed. A single-column key that has a VALIDATED composite twin
 * on the same child and parent (`(tenant_id, col) -> parent (tenant_id,
 * refcol)`, Issue #1640) is protected by the twin and is not listed either; the
 * same rule lives in `hasValidatedCompositeTwin`
 * (`scripts/lib/tenant-fk-catalogue.ts`).
 */
export const TENANT_SCOPED_SINGLE_COLUMN_FK_SQL = `
  SELECT c.conrelid::regclass::text AS child,
         a.attname AS col,
         c.confrelid::regclass::text AS parent,
         pa.attname AS refcol
  FROM pg_constraint c
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
  JOIN pg_attribute pa ON pa.attrelid = c.confrelid AND pa.attnum = c.confkey[1]
  WHERE c.contype = 'f'
    AND array_length(c.conkey, 1) = 1
    AND c.confrelid::regclass::text <> 'awcms_tenants'
    AND EXISTS (SELECT 1 FROM pg_attribute x
                WHERE x.attrelid = c.conrelid AND x.attname = 'tenant_id'
                  AND NOT x.attisdropped)
    AND EXISTS (SELECT 1 FROM pg_attribute x
                WHERE x.attrelid = c.confrelid AND x.attname = 'tenant_id'
                  AND NOT x.attisdropped)
    AND NOT EXISTS (
      SELECT 1
      FROM pg_constraint t
      JOIN pg_attribute ct ON ct.attrelid = c.conrelid AND ct.attname = 'tenant_id'
      JOIN pg_attribute pt ON pt.attrelid = c.confrelid AND pt.attname = 'tenant_id'
      WHERE t.contype = 'f'
        AND t.convalidated
        AND t.oid <> c.oid
        AND t.conrelid = c.conrelid
        AND t.confrelid = c.confrelid
        AND array_length(t.conkey, 1) = 2
        AND (   (t.conkey = ARRAY[ct.attnum, c.conkey[1]]
                 AND t.confkey = ARRAY[pt.attnum, c.confkey[1]])
             OR (t.conkey = ARRAY[c.conkey[1], ct.attnum]
                 AND t.confkey = ARRAY[c.confkey[1], pt.attnum]))
    )
  ORDER BY 1, 2
`;

suite("tenant-scoped single-column foreign key ledger", () => {
  beforeAll(async () => {
    await setupIntegrationDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationDatabase();
  });

  async function actualKeys(): Promise<string[]> {
    const rows = (await getAdminSql().unsafe(
      TENANT_SCOPED_SINGLE_COLUMN_FK_SQL
    )) as { child: string; col: string; parent: string; refcol: string }[];

    return rows.map((r) => `${r.child}.${r.col} -> ${r.parent}(${r.refcol})`);
  }

  test("no single-column foreign key between tenant-scoped tables is missing from the ledger", async () => {
    const ledger = new Set(TENANT_SCOPED_FOREIGN_KEY_LEDGER.map((e) => e.key));
    const unlisted = (await actualKeys()).filter((k) => !ledger.has(k));

    // A new key must be composite `(tenant_id, id)` or guarded by a
    // same-tenant trigger (sql/327 is the precedent). A deliberate cross-tenant
    // reference needs a ledger entry with a written reason.
    expect(unlisted).toEqual([]);
  });

  test("the ledger only shrinks: every entry still exists in the catalog", async () => {
    const actual = new Set(await actualKeys());
    const stale = TENANT_SCOPED_FOREIGN_KEY_LEDGER.map((e) => e.key).filter(
      (k) => !actual.has(k)
    );

    expect(stale).toEqual([]);
  });
});
