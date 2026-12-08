/**
 * `CrmLeadScopePort` — how a CONSUMER of leads (today `crm_follow_up`) asks
 * which leads' work the calling person may reach, without owning a second copy
 * of the business-scope rules (Issue #1813, ADR-0183 section 3, ADR-0181).
 *
 * The shape is fixed HERE, in neutral ground: `crm_follow_up` imports nothing
 * from `crm_leads`' `application/` or `domain/`, and the adapter that answers
 * (`crm-leads/application/crm-lead-scope-port-adapter.ts`) is a thin seam over
 * the ONE implementation of lead confinement
 * (`crm-leads/application/lead-scope.ts`). A change to what "covered" means is
 * made once, there.
 *
 * ## One port per REQUEST and per ACTOR
 *
 * An instance is bound to the caller of one request (it is built from the
 * route's own context, or a screen's), carries that request's memo, and every
 * answer is a decision of the authorization chokepoint
 * (`authorizeInTransaction`, hierarchy port attached) under the GUARD the
 * consumer names: its OWN route key, so a scoped grant of that key counts, an
 * explicit ABAC `deny` still wins and the decision log carries the true reason.
 * This port decides nothing by itself and can turn no deny into an allow.
 *
 * ## Uniform refusal
 *
 * `targetVisible` answers the same `false` for a target that does not exist,
 * one of a tenant-wide pipeline, one with an unknown pipeline and one outside
 * the caller's scope, after the same lookup-then-decide sequence, so the
 * consumer's `404` cannot tell them apart.
 */

/** The consumer's own route guard (`module.activity.action`). */
export type CrmLeadScopeGuard = {
  moduleKey: string;
  activityCode: string;
  action: string;
};

/**
 * What a consumer knows about the thing the caller addressed: nothing (`found:
 * false`), or a row carrying its lead's pipeline id (`null` = pipeline unknown).
 */
export type CrmLeadScopeTarget =
  { found: false } | { found: true; pipelineId: string | null };

export type CrmLeadScopeRef = { type: string; id: string };

export interface CrmLeadScopePort {
  /**
   * Whether the caller is CONFINED for this guard (not tenant-wide). The answer
   * only chooses between "no restriction" and "decide the scope"; it never
   * grants anything.
   */
  confined(guard: CrmLeadScopeGuard): Promise<boolean>;

  /**
   * Whether the caller may change TENANT-WIDE configuration (a route that holds
   * no lead and carries no scope, such as a module's on/off switch): `true` for
   * a tenant-wide caller, `false` for a confined one, whom the key alone cannot
   * keep out (ADR-0080 keeps a scoped grant's keys tenant-level). A refusal is
   * routed through the chokepoint, so the decision log carries a row for it.
   */
  tenantWideOnly(guard: CrmLeadScopeGuard): Promise<boolean>;

  /**
   * The pipelines a CONFINED caller's list may filter on, or `null` for "no
   * restriction" (a tenant-wide caller). `[]` means nothing is covered: the
   * consumer must not run its query and answers an empty page. A named pipeline
   * is decided directly, so the cap never hides a named, covered pipeline.
   */
  coveredPipelineIds(
    guard: CrmLeadScopeGuard,
    requestedPipelineId?: string | null
  ): Promise<string[] | null>;

  /** The uniform decision for one stamped row (see the file header). */
  targetVisible(
    guard: CrmLeadScopeGuard,
    target: CrmLeadScopeTarget
  ): Promise<boolean>;

  /** Whether the caller may reach this LEAD (read through `crm_leads`' own tables). */
  leadVisible(guard: CrmLeadScopeGuard, leadId: string): Promise<boolean>;

  /**
   * Whether the caller may NAME this pipeline (an id of content the caller
   * submitted, such as a rule's filter). A tenant-wide caller may name any id
   * (the consumer's own validation applies); a confined one only a covered
   * pipeline.
   */
  pipelineVisible(
    guard: CrmLeadScopeGuard,
    pipelineId: string
  ): Promise<boolean>;

  /**
   * The business scope a person must cover to own work of this pipeline, or
   * `null` when none applies (unknown pipeline, tenant-wide pipeline, or
   * enforcement switched off): the eligible-staff rule of ADR-0181 section 4.
   */
  eligibilityScope(pipelineId: string): Promise<CrmLeadScopeRef | null>;
}
