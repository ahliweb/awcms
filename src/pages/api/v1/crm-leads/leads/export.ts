import { fail } from "../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../modules/_shared/tenant-route";
import { authorizeInTransaction } from "../../../../../modules/identity-access/application/access-guard";
import { exportRateLimit } from "../../../../../modules/crm-leads/application/export-rate-limit";
import { listLeadsForExport } from "../../../../../modules/crm-leads/application/lead-directory";
import {
  LEAD_EXPORT_CONTENT_TYPE,
  LEAD_EXPORT_MAX_ROWS,
  leadExportCsv
} from "../../../../../modules/crm-leads/application/lead-export";
import {
  coveredPipelineIds,
  intersectCoveredPipelineIds,
  leadScopeActorFor
} from "../../../../../modules/crm-leads/application/lead-scope";
import {
  auditCrmLeads,
  mutationRefusal
} from "../../../../../modules/crm-leads/application/route-support";
import { CRM_LEADS_GUARDS } from "../../../../../modules/crm-leads/domain/crm-leads-constants";
import {
  validateExportLeadsQuery,
  type ExportLeadsQuery
} from "../../../../../modules/crm-leads/domain/crm-leads-validation";

/**
 * `GET /api/v1/crm-leads/leads/export` (Issue #1675, ADR-0153 section 4 and L9)
 * — the tenant's live leads as a CSV file. Requires `crm_leads.leads.export`
 * AND `crm_leads.leads.read`, and answers exactly the rows `GET /leads` would
 * show the caller: a caller confined to a business scope (ADR-0181) gets only
 * the leads of the pipelines they cover under BOTH keys, decided in the query
 * and never afterwards, and a confined caller never learns that another scope's
 * leads exist.
 *
 * - **Columns** are a closed set (`lead-export.ts`): ids, pipeline, stage,
 *   status, owner id, first source kind, timestamps and the MASKED contact
 *   points. No display name, note, extension value or decrypted contact.
 * - **Every cell** is formula-neutralised (`csvCellForWrite`).
 * - **At most 5,000 rows.** A file that would be longer is refused (`422
 *   EXPORT_TOO_LARGE`), never cut: narrow it with the list's filters.
 * - **Rate limited** per signed-in person (`export-rate-limit.ts`): `429` with
 *   `Retry-After`, nothing read and nothing audited.
 * - **Audited with counts only** (rows, contact points, filters), at warning.
 * - A machine credential is refused (a bulk contact list is an accountable act
 *   of a person). Import is not part of this route (Issue #1675 stays open).
 */
export const GET = defineTenantRoute<ExportLeadsQuery>({
  workClass: "reporting",
  prepare: ({ url }) => {
    const query = validateExportLeadsQuery(url.searchParams);

    return query.valid
      ? query.value
      : fail(400, "VALIDATION_ERROR", "Query is invalid.", {}, query.errors);
  },
  authorize: CRM_LEADS_GUARDS.exportLeads,
  handler: async (context) => {
    const refused = mutationRefusal(context.auth);

    if (refused) return refused;

    // The export is never wider than the screen: the caller must also be
    // allowed to READ leads, and the cover below is the intersection of both.
    const read = await authorizeInTransaction(
      context.tx,
      context.tenantId,
      context.tokenHash,
      context.now,
      CRM_LEADS_GUARDS.readLeads
    );

    if (!read.allowed) return read.denied;

    // The per-principal budget, after both keys and before the leads are read.
    const throttled = await exportRateLimit(
      context.auth.context.tenantId,
      context.auth.context.tenantUserId
    );

    if (throttled) return throttled;

    const { prepared } = context;
    const scopeActor = leadScopeActorFor(context);
    const pipelineIds = intersectCoveredPipelineIds(
      await coveredPipelineIds(
        scopeActor,
        CRM_LEADS_GUARDS.exportLeads,
        prepared.pipelineId
      ),
      await coveredPipelineIds(
        scopeActor,
        CRM_LEADS_GUARDS.readLeads,
        prepared.pipelineId
      )
    );
    const rows = await listLeadsForExport(context.tx, context.tenantId, {
      ...prepared,
      pipelineIds,
      maxRows: LEAD_EXPORT_MAX_ROWS
    });

    if (rows.length > LEAD_EXPORT_MAX_ROWS) {
      return fail(
        422,
        "EXPORT_TOO_LARGE",
        "The export would exceed the row limit; narrow it with the filters.",
        {},
        { maxRows: LEAD_EXPORT_MAX_ROWS }
      );
    }

    await auditCrmLeads(context, {
      action: "crm_leads.leads.export",
      resourceType: "crm_leads_lead",
      resourceId: null,
      severity: "warning",
      message: "Leads exported as CSV.",
      attributes: {
        rowCount: rows.length,
        contactPointCount: rows.reduce(
          (total, row) => total + row.contactPoints.length,
          0
        ),
        filterCount: [
          prepared.pipelineId !== null,
          prepared.stageCategory !== null,
          prepared.ownerTenantUserId !== null,
          prepared.unassigned,
          prepared.sourceKind !== null
        ].filter(Boolean).length
      }
    });

    return new Response(leadExportCsv(rows), {
      status: 200,
      headers: {
        "content-type": LEAD_EXPORT_CONTENT_TYPE,
        "content-disposition": 'attachment; filename="crm-leads-export.csv"',
        "cache-control": "no-store",
        "x-content-type-options": "nosniff"
      }
    });
  }
});
