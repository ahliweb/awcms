/**
 * The daily step that empties the title of a LIVE staff task whose lead was
 * anonymized or no longer exists (Issue #2337, ADR-0159 addendum of 26 December
 * 2026). Run by `bun run crm-follow-up:retention:purge` as `awcms_worker`.
 *
 * A closed task needs nothing here: the database empties its title in the
 * statement that closes it (`sql/1023`). An anonymization publishes no event, so
 * a live task learns of it at the next run. A soft-deleted lead can be restored
 * and keeps its title until then.
 *
 * A legal hold on any descriptor of the task record stops this step, as it stops
 * the purge. The task stays open: only a person or a stop closes it.
 *
 * Which leads are gone is answered by `crm_leads` through its port; this module
 * reads no table of it.
 */
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import type { CrmLeadPort } from "../../_shared/ports/crm-lead-port";
import type { LegalHoldGuardPort } from "../../_shared/ports/legal-hold-guard-port";
import { recordAuditEvent } from "../../logging/application/audit-log";
import { CRM_FOLLOW_UP_MODULE_KEY } from "../domain/crm-follow-up-constants";
import { CRM_FOLLOW_UP_LIFECYCLE_KEYS } from "../domain/crm-follow-up-lifecycle";

/** Tasks looked at per transaction. */
export const STAFF_TITLE_PAGE_SIZE = 200;

export type StaffTitleErasureDeps = {
  leadPort: Pick<CrmLeadPort, "listErasedLeadIds">;
  legalHoldGuard: LegalHoldGuardPort;
};

export type StaffTitleErasureResult = {
  erased: number;
  /** A legal hold stopped the step; what an earlier page emptied stays counted. */
  held: boolean;
};

export async function eraseStaffTaskTitles(
  sql: Bun.SQL,
  tenantId: string,
  deps: StaffTitleErasureDeps,
  options: { pageSize?: number; correlationId?: string } = {}
): Promise<StaffTitleErasureResult> {
  const pageSize = Math.max(
    1,
    Math.min(options.pageSize ?? STAFF_TITLE_PAGE_SIZE, STAFF_TITLE_PAGE_SIZE)
  );
  let after: string | null = null;
  let total = 0;

  for (;;) {
    const page = await withTenantOrThrow(
      sql,
      tenantId,
      (tx) => erasePage(tx, tenantId, deps, after, pageSize, options),
      { workClass: "maintenance" }
    );

    total += page.erased;

    if (page.held) return { erased: total, held: true };
    if (page.last === null) return { erased: total, held: false };

    after = page.last;
  }
}

async function erasePage(
  tx: Bun.SQL,
  tenantId: string,
  deps: StaffTitleErasureDeps,
  after: string | null,
  pageSize: number,
  options: { correlationId?: string }
): Promise<{ erased: number; held: boolean; last: string | null }> {
  for (const key of CRM_FOLLOW_UP_LIFECYCLE_KEYS) {
    if (await deps.legalHoldGuard.isDescriptorHeld(tx, tenantId, key)) {
      return { erased: 0, held: true, last: null };
    }
  }

  const tasks = (await tx`
    SELECT id, lead_id FROM awcms_crm_follow_up_tasks
    WHERE tenant_id = ${tenantId} AND source = 'staff' AND title IS NOT NULL
      AND (${after}::uuid IS NULL OR id > ${after}::uuid)
    ORDER BY id
    LIMIT ${pageSize}
  `) as { id: string; lead_id: string }[];
  const last = tasks.length === pageSize ? tasks[tasks.length - 1]!.id : null;
  const gone = await deps.leadPort.listErasedLeadIds(tx, tenantId, [
    ...new Set(tasks.map((task) => task.lead_id))
  ]);

  if (gone.length === 0) return { erased: 0, held: false, last };

  // SKIP LOCKED: a task somebody is closing right now loses its title there.
  const erased = (await tx`
    UPDATE awcms_crm_follow_up_tasks
    SET title = NULL, version = version + 1, updated_at = now()
    WHERE tenant_id = ${tenantId} AND id IN (
      SELECT id FROM awcms_crm_follow_up_tasks
      WHERE tenant_id = ${tenantId} AND source = 'staff' AND title IS NOT NULL
        AND id = ANY(${tx.array(
          tasks.map((task) => task.id),
          "uuid"
        )})
        AND lead_id = ANY(${tx.array(gone, "uuid")})
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id
  `) as { id: string }[];

  if (erased.length > 0) {
    await recordAuditEvent(tx, {
      tenantId,
      moduleKey: CRM_FOLLOW_UP_MODULE_KEY,
      action: "crm_follow_up.task.titles_erased",
      resourceType: "crm_follow_up_task",
      severity: "warning",
      message:
        "Titles of open staff follow-up tasks were emptied: their leads were anonymized or no longer exist.",
      // A count only: never a title, a task or a lead.
      attributes: { erasedTitles: erased.length },
      correlationId: options.correlationId
    });
  }

  return { erased: erased.length, held: false, last };
}
