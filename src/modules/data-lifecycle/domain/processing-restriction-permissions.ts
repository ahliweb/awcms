/**
 * The permission keys of the restriction of processing (Issue #2403, ADR-0203
 * section 4). Seeded by `sql/1234`, declared in `module.ts`, enforced by the
 * routes.
 */
export const PROCESSING_RESTRICTION_PERMISSIONS = {
  read: "data_lifecycle.processing_restriction.read",
  /** Record a request. It restricts nothing by itself. */
  create: "data_lifecycle.processing_restriction.create",
  /** Apply, refuse or close a request, and record that the person was told. */
  approve: "data_lifecycle.processing_restriction.approve",
  /** Lift a restriction. */
  release: "data_lifecycle.processing_restriction.release"
} as const;

/**
 * The same keys as guards of `defineTenantRoute`, written out because
 * `access:permissions:enforcement:check` reads them from the source.
 */
export const PROCESSING_RESTRICTION_GUARDS = {
  read: {
    moduleKey: "data_lifecycle",
    activityCode: "processing_restriction",
    action: "read"
  },
  create: {
    moduleKey: "data_lifecycle",
    activityCode: "processing_restriction",
    action: "create"
  },
  approve: {
    moduleKey: "data_lifecycle",
    activityCode: "processing_restriction",
    action: "approve"
  },
  release: {
    moduleKey: "data_lifecycle",
    activityCode: "processing_restriction",
    action: "release"
  }
} as const;
