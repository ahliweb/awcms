/**
 * The accounts of ANOTHER tenant that hold nothing, for a `restrictionHolds`
 * entry with a `tenantColumn` (Issue #1397, ADR-0203): a platform operator who
 * acted on a tenant. The restriction of that person belongs to the platform
 * tenant, and row level security shows it only under that tenant's context.
 *
 * So the transaction takes that context for one SELECT and gives its own back,
 * as `tenant-admin`'s lifecycle action does for its trail. Only account ids
 * come out, and only ids the rows of this tenant already name. A failure
 * aborts the transaction (or rolls its savepoint back), which drops the setting.
 *
 * An account that is not in the result keeps its rows (fail closed).
 */
import { lockTenantRetentionShared } from "../../../lib/database/tenant-retention-lock";
import type { HighVolumeTableDescriptor } from "../../_shared/module-contract";
import { cursorBoundSql } from "../domain/cursor-boundary";
import {
  accountFreeOfRestriction,
  assertSafeIdentifier
} from "../domain/purgeable-rows";

/**
 * `tenant:account` pairs, as `purgeCandidates` takes them. Empty, and no
 * statement at all, for a descriptor without such an entry.
 *
 * `lock: true` for a pass that writes: recording a restriction takes the
 * exclusive retention lock of its tenant, so it waits until `tx` ends.
 */
export async function releasedForeignAccounts(
  tx: Bun.SQL,
  descriptor: HighVolumeTableDescriptor,
  tenantId: string,
  cutoff: Date,
  options: { lock: boolean }
): Promise<readonly string[]> {
  const released: string[] = [];

  for (const hold of descriptor.restrictionHolds ?? []) {
    if (!hold.tenantColumn) continue;

    const table = assertSafeIdentifier(descriptor.tableName, "table");
    const tenantColumn = assertSafeIdentifier(
      descriptor.tenantColumn ?? "tenant_id",
      "column"
    );
    const cursorColumn = assertSafeIdentifier(
      descriptor.cursorColumn,
      "column"
    );
    const column = assertSafeIdentifier(hold.column, "column");
    const accountTenant = assertSafeIdentifier(hold.tenantColumn, "column");
    const named = (await tx.unsafe(
      `SELECT DISTINCT r.${accountTenant} AS tenant_id, r.${column} AS account FROM ${table} AS r WHERE r.${tenantColumn} = $1 AND r.${cursorColumn} < ${cursorBoundSql(descriptor.cursorColumnType, 2)} AND r.${column} IS NOT NULL AND r.${accountTenant} IS NOT NULL`,
      [tenantId, cutoff]
    )) as { tenant_id: string; account: string }[];

    if (named.length === 0) continue;

    const byTenant = Map.groupBy(named, (row) => row.tenant_id);
    const [context] = (await tx`
      SELECT current_setting('app.current_tenant_id') AS tenant_id
    `) as { tenant_id: string }[];

    // One order for everybody, so two passes lock the same way.
    for (const other of [...byTenant.keys()].sort()) {
      if (options.lock) await lockTenantRetentionShared(tx, other);

      await tx`SELECT set_config('app.current_tenant_id', ${other}, true)`;

      const free = (await tx.unsafe(
        `SELECT u.id FROM awcms_tenant_users AS u WHERE u.tenant_id = $1 AND u.id::text = ANY (string_to_array($2, ',')) AND ${accountFreeOfRestriction("u.tenant_id", "u.id")}`,
        [
          other,
          byTenant
            .get(other)!
            .map((row) => row.account)
            .join(",")
        ]
      )) as { id: string }[];

      released.push(...free.map((row) => `${other}:${row.id}`));

      await tx`SELECT set_config('app.current_tenant_id', ${context!.tenant_id}, true)`;
    }
  }

  return released;
}
