/**
 * The daily step that empties the title of a staff task (Issue #2337, ADR-0159
 * addendum of 26 December 2026). Run by `bun run crm-follow-up:retention:purge` as
 * `awcms_worker`. It finds two kinds:
 *
 *   * an OPEN task whose lead was anonymized or no longer exists. An anonymization
 *     publishes no event, so the task learns of it here. It stays open: only a
 *     person or a stop closes it. A soft-deleted lead can be restored, so its task
 *     keeps the title;
 *   * a CLOSED task that still has its title, because a legal hold was in force when
 *     it closed. Without one the database empties the title in the statement that
 *     closes the task (`sql/1023`).
 *
 * A legal hold on any descriptor of the task record stops this step, as it stops
 * the purge.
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
    SELECT id, lead_id, status IN ('completed', 'cancelled') AS closed
    FROM awcms_crm_follow_up_tasks
    WHERE tenant_id = ${tenantId} AND source = 'staff' AND title IS NOT NULL
      AND (${after}::uuid IS NULL OR id > ${after}::uuid)
    ORDER BY id
    LIMIT ${pageSize}
  `) as { id: string; lead_id: string; closed: boolean }[];
  const last = tasks.length === pageSize ? tasks[tasks.length - 1]!.id : null;
  const gone = new Set(
    await deps.leadPort.listErasedLeadIds(tx, tenantId, [
      ...new Set(
        tasks.filter((task) => !task.closed).map((task) => task.lead_id)
      )
    ])
  );
  const ended = tasks
    .filter((task) => task.closed || gone.has(task.lead_id))
    .map((task) => task.id);

  if (ended.length === 0) return { erased: 0, held: false, last };

  // A closed task keeps its version and its time of change (`sql/1023`): a new
  // one would tell every reader that a legal hold had kept the title.
  // SKIP LOCKED: a task somebody is closing right now loses its title there.
  const erased = (await tx`
    UPDATE awcms_crm_follow_up_tasks
    SET title = NULL,
        version = version
          + (CASE WHEN status IN ('completed', 'cancelled') THEN 0 ELSE 1 END),
        updated_at = CASE WHEN status IN ('completed', 'cancelled')
          THEN updated_at ELSE now() END
    WHERE tenant_id = ${tenantId} AND id IN (
      SELECT id FROM awcms_crm_follow_up_tasks
      WHERE tenant_id = ${tenantId} AND source = 'staff' AND title IS NOT NULL
        AND id = ANY(${tx.array(ended, "uuid")})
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
        "Titles of staff follow-up tasks were emptied: the task was closed, or its lead was anonymized or no longer exists.",
      // A count only: never a title, a task or a lead.
      attributes: { erasedTitles: erased.length },
      correlationId: options.correlationId
    });
  }

  return { erased: erased.length, held: false, last };
}
