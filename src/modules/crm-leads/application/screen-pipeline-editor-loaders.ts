/**
 * What the pipeline editor screens read, as functions (Issue #1670, ADR-0153
 * section 3, ADR-0181).
 *
 * The editor is a form over two endpoints that already exist and are
 * unchanged: `POST /pipelines` (a pipeline with its first revision) and
 * `POST /pipelines/{id}/revisions` (a new immutable revision). This module only
 * answers "what may THIS viewer start from the screen", with the same
 * chokepoint the routes use, so a screen is never more generous than the
 * endpoint behind its control:
 *
 *   - Revising a pipeline follows the pipeline's business scope: a viewer
 *     confined to one office is offered the revision of a pipeline they cover
 *     and gets exactly the not-found state of an unknown id for any other
 *     (the route answers the same `404 Pipeline`).
 *   - Creating a pipeline is offered to a TENANT-WIDE viewer only. The form
 *     states no business scope, so a pipeline made from it is a tenant-wide
 *     one, which a confined viewer could neither see nor revise afterwards;
 *     the endpoint would accept it, the screen deliberately does not offer it
 *     (fail closed, the stricter of the two).
 *
 * Authorization of the entry itself stays with `loadAdminScreen`
 * (`pipelines.configure`); these run only after it allowed the page.
 */
import {
  CRM_LEADS_GUARDS,
  isCrmLeadsEnabled
} from "../domain/crm-leads-constants";
import { leadScopeActorFor, pipelineVisible } from "./lead-scope";
import {
  fetchPipeline,
  fetchRevision,
  type PipelineView,
  type RevisionView
} from "./pipeline-directory";
import {
  screenCoveredPipelineIds,
  type CrmLeadsScreenContext
} from "./screen-loaders";

type Sql = Bun.SQL;

/** Which pipelines the viewer may open the revision editor of; `null` means every one (tenant-wide). */
export type PipelineEditorAccess = {
  canCreate: boolean;
  revisableIds: readonly string[] | null;
};

export async function loadPipelineEditorAccess(
  context: CrmLeadsScreenContext
): Promise<PipelineEditorAccess> {
  const covered = await screenCoveredPipelineIds(
    context,
    CRM_LEADS_GUARDS.configurePipelines
  );

  return { canCreate: covered === null, revisableIds: covered };
}

export function mayRevise(
  access: PipelineEditorAccess,
  pipelineId: string
): boolean {
  return (
    access.revisableIds === null || access.revisableIds.includes(pipelineId)
  );
}

/** One revision of the catalogue, for the "view a past revision" read of the settings screen. */
export async function loadRevisionView(
  tx: Sql,
  tenantId: string,
  pipelineId: string,
  revisionNumber: number
): Promise<RevisionView | null> {
  return fetchRevision(tx, tenantId, pipelineId, revisionNumber);
}

// ---- /admin/crm-leads/settings/pipelines/new ------------------------------

export type PipelineCreateData = {
  /** `false` when the deployment switch is off: nothing to configure. */
  enabled: boolean;
  /** A confined viewer is not offered the form (see the module docblock). */
  allowed: boolean;
};

export async function loadPipelineCreate(input: {
  context: CrmLeadsScreenContext;
}): Promise<PipelineCreateData> {
  if (!isCrmLeadsEnabled()) return { enabled: false, allowed: false };

  const access = await loadPipelineEditorAccess(input.context);

  return { enabled: true, allowed: access.canCreate };
}

// ---- /admin/crm-leads/settings/pipelines/{id}/revision --------------------

export type PipelineRevisionData =
  | { enabled: false }
  | { enabled: true; found: false }
  | {
      enabled: true;
      found: true;
      pipeline: PipelineView & { currentRevision: RevisionView };
    };

export async function loadPipelineRevision(input: {
  context: CrmLeadsScreenContext;
  pipelineId: string;
}): Promise<PipelineRevisionData> {
  const { tx, tenantId } = input.context;

  if (!isCrmLeadsEnabled()) return { enabled: false };

  // Decided BEFORE the pipeline is read, with the very answer an unknown id
  // gets, like the route does (ADR-0181 HIGH-1 of #1814).
  if (
    !(await pipelineVisible(
      leadScopeActorFor(input.context),
      CRM_LEADS_GUARDS.configurePipelines,
      input.pipelineId
    ))
  ) {
    return { enabled: true, found: false };
  }

  const pipeline = await fetchPipeline(tx, tenantId, input.pipelineId);

  if (!pipeline) return { enabled: true, found: false };

  return { enabled: true, found: true, pipeline };
}
