/**
 * Business-scope assignment service (Issue #180, epic #177 Wave 2
 * authorization). Persistence + audit + segregation-of-duties (SoD) conflict
 * evaluation around `domain/business-scope-assignment.ts`'s pure rules. Ported
 * from awcms-mini
 * (`identity-access/application/business-scope-assignment-service.ts`, Issue
 * #746). "not-found/invalid-state is a discriminated union, never a thrown
 * error" — the convention the rest of this repo's application services use.
 *
 * CREATE validates the scope through `BusinessScopeHierarchyPort` (never
 * trusts `scopeType`/`scopeId` from the request alone — issue #180 security
 * model), denies self-grant (grantor === subject), bounds the assignment by what
 * the granter holds (ADR-0191 amendment 4, behind
 * `IDENTITY_ACCESS_GRANTER_BOUND_MODE`), and — since #181 — runs
 * ASSIGNMENT-TIME SoD conflict evaluation: it checks whether the requested
 * role's permission keys, at the requested scope (and its resolved
 * ancestors/descendants), conflict with the subject's OTHER active
 * assignments/RBAC grants, records an append-only decision to
 * `awcms_sod_conflict_evaluations` regardless of outcome, and denies
 * (`sod_conflict`) an un-excepted conflict. The base registry declares no SoD
 * rules, so `deps.sodRules` is empty in a pure base and this is a no-op there;
 * a domain module in `src/modules/` (or the fixture) contributes the rules —
 * ADR-0034 removed the derived-application pathway. This is the
 * assignment-time complement to `high-risk-sod-guard.ts`'s action-time
 * enforcement.
 *
 * REVOKE ends an assignment. Somebody who is confined does not end a person's
 * last live confinement, the one that ends last (ADR-0191 amendment 5, same
 * switch). Nothing here
 * changes the dates, the scope or the person of an existing assignment, and
 * `access:granter-bounds:check` fails when something starts to.
 */
import { recordAuditEvent } from "../../logging/application/audit-log";
import { recordCounter } from "../../../lib/observability/metrics-port";
import type { SoDRuleDescriptor } from "../../_shared/module-contract";
import type { BusinessScopeHierarchyPort } from "../../_shared/ports/business-scope-hierarchy-port";
import { normalizeUuidText, sameUuid } from "../../_shared/uuid-text";
import {
  validateCreateBusinessScopeAssignmentInput,
  validateRevokeBusinessScopeAssignmentInput,
  type CreateBusinessScopeAssignmentInput,
  type BusinessScopeAssignmentValidationError,
  type RevokeBusinessScopeAssignmentInput
} from "../domain/business-scope-assignment";
import {
  createSoDConflictEvaluator,
  type SoDConflictMatch
} from "../domain/sod-conflict-evaluation";
import {
  resolveRolePermissionKeys,
  resolveSoDAssignmentFacts
} from "./business-scope-facts";
import {
  assertLastConfinementKept,
  assertRolesWithinGranterBounds,
  assertScopeWithinGranterBounds,
  LastConfinementError,
  RoleNotWithinHoldingsError,
  ScopeNotWithinHoldingsError
} from "./granter-bounds";
import { endingLiftsConfinement } from "./business-scope-confinement";
import { recordSoDConflictEvaluation } from "./sod-conflict-evaluation-log";
import { findValidSoDConflictExceptionsByRuleKeys } from "./sod-exception-service";

const IDENTITY_ACCESS_MODULE_KEY = "identity_access";

export type BusinessScopeAssignmentRow = {
  id: string;
  tenantId: string;
  tenantUserId: string;
  roleId: string | null;
  scopeType: string;
  scopeId: string;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  isTemporary: boolean;
  reason: string | null;
  grantedByTenantUserId: string;
  approvedByTenantUserId: string | null;
  status: "active" | "expired" | "revoked";
  revokedAt: Date | null;
  revokedByTenantUserId: string | null;
  revokeReason: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type BusinessScopeAssignmentDbRow = {
  id: string;
  tenant_id: string;
  tenant_user_id: string;
  role_id: string | null;
  scope_type: string;
  scope_id: string;
  effective_from: Date;
  effective_to: Date | null;
  is_temporary: boolean;
  reason: string | null;
  granted_by_tenant_user_id: string;
  approved_by_tenant_user_id: string | null;
  status: BusinessScopeAssignmentRow["status"];
  revoked_at: Date | null;
  revoked_by_tenant_user_id: string | null;
  revoke_reason: string | null;
  created_at: Date;
  updated_at: Date;
};

function toRow(row: BusinessScopeAssignmentDbRow): BusinessScopeAssignmentRow {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    tenantUserId: row.tenant_user_id,
    roleId: row.role_id,
    scopeType: row.scope_type,
    scopeId: row.scope_id,
    effectiveFrom: row.effective_from,
    effectiveTo: row.effective_to,
    isTemporary: row.is_temporary,
    reason: row.reason,
    grantedByTenantUserId: row.granted_by_tenant_user_id,
    approvedByTenantUserId: row.approved_by_tenant_user_id,
    status: row.status,
    revokedAt: row.revoked_at,
    revokedByTenantUserId: row.revoked_by_tenant_user_id,
    revokeReason: row.revoke_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export type SoDConflictSummary = {
  ruleKey: string;
  severity: string;
  conflictingPermissionKey: string;
  indeterminate: boolean;
};

export type CreateBusinessScopeAssignmentResult =
  | { ok: true; assignment: BusinessScopeAssignmentRow }
  | {
      ok: false;
      reason: "validation";
      errors: BusinessScopeAssignmentValidationError[];
    }
  | { ok: false; reason: "tenant_user_not_found" }
  | { ok: false; reason: "role_not_found" }
  | { ok: false; reason: "scope_unresolved" }
  | { ok: false; reason: "self_grant_denied" }
  | { ok: false; reason: "role_not_within_holdings" }
  | { ok: false; reason: "scope_not_within_holdings" }
  | { ok: false; reason: "sod_conflict"; conflicts: SoDConflictSummary[] };

export async function createBusinessScopeAssignment(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  requested: CreateBusinessScopeAssignmentInput,
  deps: {
    hierarchyPort: BusinessScopeHierarchyPort;
    /**
     * The SoD rule set to evaluate on grant (Issue #181). The composition root
     * (the route) passes the composed registry's rules; a pure base passes an
     * empty array (no domain SoD rules in the base), making conflict detection
     * a no-op there.
     */
    sodRules: readonly SoDRuleDescriptor[];
  },
  now: Date,
  correlationId?: string
): Promise<CreateBusinessScopeAssignmentResult> {
  // Every comparison below, here and in the segregation-of-duties evaluation,
  // is between ids in the form the database prints.
  const input: CreateBusinessScopeAssignmentInput = {
    ...requested,
    tenantUserId: normalizeUuidText(requested.tenantUserId),
    roleId: requested.roleId && normalizeUuidText(requested.roleId),
    scopeId: normalizeUuidText(requested.scopeId)
  };
  const errors = validateCreateBusinessScopeAssignmentInput(input);
  if (errors.length > 0) {
    return { ok: false, reason: "validation", errors };
  }

  // Self-grant denial — granting yourself a business-scope assignment is
  // always denied (issue #180: "Self-grant ... is denied"): a scope assignment
  // that narrows/extends the subject's own effective access is treated as
  // high-risk by construction. Checked FIRST (issue #180 review F3), BEFORE any
  // DB read or the hierarchy-port I/O below — a pure identity guard precedes
  // external I/O, and this makes `SELF_GRANT_DENIED` reachable even in a
  // pure-base deployment (where the no-op resolver would otherwise short the
  // request to `SCOPE_UNRESOLVED` first).
  if (sameUuid(actorTenantUserId, input.tenantUserId)) {
    return { ok: false, reason: "self_grant_denied" };
  }

  // Tenant-membership + role-existence check (the same explicit
  // `WHERE tenant_id = ... AND id = ...` lookups the sibling role-assignment
  // endpoint does before granting a role). Not directly exploitable (RLS +
  // the composite tenant-scoped FKs already prevent a cross-tenant row from
  // being inserted), but a clean 404 beats a raw FK violation, and this also
  // rejects a soft-deleted role — something no FK can express.
  const tenantUserRows = (await tx`
    SELECT id FROM awcms_tenant_users
    WHERE tenant_id = ${tenantId} AND id = ${input.tenantUserId}
  `) as { id: string }[];
  if (!tenantUserRows[0]) {
    return { ok: false, reason: "tenant_user_not_found" };
  }

  if (input.roleId) {
    const roleRows = (await tx`
      SELECT id FROM awcms_roles
      WHERE tenant_id = ${tenantId} AND id = ${input.roleId} AND deleted_at IS NULL
    `) as { id: string }[];
    if (!roleRows[0]) {
      return { ok: false, reason: "role_not_found" };
    }
  }

  // "Scope derived dari request harus diverifikasi terhadap resource
  // server-side; jangan percaya scopeId dari klien sebagai fakta otorisasi"
  // (issue #180 security model) — this port call IS that verification.
  //
  // ADR-0060 changed WHO answers it, not the shape of the question: the
  // composition root now injects `tenant_admin`'s office resolver instead of a
  // NO-OP that denied every input. The reserved tenant-wide sentinel never
  // reaches here at all — `validateCreateBusinessScopeAssignmentInput` rejects
  // it as unassignable (#180 review F2), which is why this call has no
  // special case for it.
  const resolution = await deps.hierarchyPort.resolveScope(
    tx,
    tenantId,
    input.scopeType,
    input.scopeId
  );
  if (!resolution.resolved) {
    // Best-effort operational signal — `resolved: false` conflates "unknown
    // scope type", "scope id does not exist", and "scope belongs to a
    // different tenant" (the hierarchy port's own contract does not
    // distinguish these, to avoid leaking cross-tenant existence), so this
    // counter is a proxy for all three, not a precise cross-tenant-only
    // signal.
    recordCounter("business_scope_cross_tenant_denied_total");
    return { ok: false, reason: "scope_unresolved" };
  }

  // ADR-0191 amendment 4: what the granter gives is bounded by what they hold.
  // After the scope is resolved, so an unresolved one never reaches the bound,
  // and before the SoD evaluation below, which writes rows. A blank role names
  // no key to compare, but it still gives the scope. A refusal is returned as
  // an outcome from inside the transaction so its audit row COMMITs.
  const bounded = {
    tenantId,
    granterTenantUserId: actorTenantUserId,
    scope: {
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      ancestorScopes: resolution.ancestorScopes
    },
    path: "assign_business_scope" as const,
    resourceType: "tenant_user",
    resourceId: input.tenantUserId,
    ...(correlationId === undefined ? {} : { correlationId })
  };

  try {
    if (input.roleId) {
      await assertRolesWithinGranterBounds(tx, {
        ...bounded,
        roleIds: [input.roleId]
      });
    }
    await assertScopeWithinGranterBounds(tx, { ...bounded, now });
  } catch (error) {
    // tx-swallow-ok: raised by application code before any write but the audit
    // row; no database error is caught here, so the transaction is healthy.
    if (error instanceof RoleNotWithinHoldingsError) {
      return { ok: false, reason: "role_not_within_holdings" };
    }
    if (error instanceof ScopeNotWithinHoldingsError) {
      return { ok: false, reason: "scope_not_within_holdings" };
    }
    throw error;
  }

  // SoD conflict evaluation (#181), re-inserted at exactly the seam #180 left.
  // Hierarchy-aware `same_scope_only` matching reuses the resolution already
  // fetched above (no second hierarchy-port call), so a held fact at an
  // ancestor/descendant of the requested scope is treated as the SAME business
  // hierarchy, not silently exempted just because its `scopeId` differs. A
  // flat/no-op adapter resolves empty ancestor/descendant lists, so this is a
  // no-op for that scope type — exact-match-only there.
  const requestedScope = {
    scopeType: input.scopeType,
    scopeId: input.scopeId,
    relatedScopes: [
      ...resolution.ancestorScopes,
      ...resolution.descendantScopes
    ]
  };
  const conflicts: SoDConflictSummary[] = [];

  if (input.roleId) {
    // Sequential, NOT `Promise.all` over the same `tx`: one Postgres connection
    // serves one query at a time, so concurrent queries on a single
    // transaction handle HANG. Two awaits cost one extra round trip.
    const requestedPermissionKeys = await resolveRolePermissionKeys(
      tx,
      tenantId,
      input.roleId
    );
    const subjectFacts = await resolveSoDAssignmentFacts(
      tx,
      tenantId,
      input.tenantUserId,
      now,
      null,
      {
        overlapWindow: {
          effectiveFrom: input.effectiveFrom,
          effectiveTo: input.effectiveTo
        }
      }
    );

    // Phase 1 — detect. The evaluator's indexes are built ONCE here and reused
    // for every one of the role's permission keys (bounded, non-N+1); building
    // it per key would reintroduce the O(P×R×K×F×S) rescan.
    const evaluator = createSoDConflictEvaluator(
      deps.sodRules,
      requestedScope,
      subjectFacts
    );
    const detected: { permissionKey: string; match: SoDConflictMatch }[] = [];
    for (const permissionKey of requestedPermissionKeys) {
      for (const match of evaluator.detect(permissionKey)) {
        detected.push({ permissionKey, match });
      }
    }

    // Phase 2 — resolve every exception in ONE query instead of one per match.
    // Indeterminate matches never consult an exception: their rule keys are
    // excluded from the batch, not looked up and ignored.
    const exceptionsByRuleKey = await findValidSoDConflictExceptionsByRuleKeys(
      tx,
      tenantId,
      detected
        .filter((entry) => !entry.match.indeterminate)
        .map((entry) => entry.match.rule.ruleKey),
      input.tenantUserId,
      now,
      requestedScope
    );

    // Phase 3 — record. Iterates `detected` in detection order, so the
    // append-only evaluation rows and counters are emitted in the same order.
    for (const { permissionKey, match } of detected) {
      const exception = match.indeterminate
        ? null
        : (exceptionsByRuleKey.get(match.rule.ruleKey) ?? null);

      const resolvedVia = match.indeterminate
        ? "denied"
        : exception
          ? "exception"
          : "denied";

      await recordSoDConflictEvaluation(tx, tenantId, {
        ruleKey: match.rule.ruleKey,
        subjectTenantUserId: input.tenantUserId,
        triggerContext: "assignment_create",
        conflictDetected: true,
        resolvedVia,
        decisionReason: match.indeterminate
          ? `Conflict with "${match.conflictingPermissionKey}" could not be scope-resolved for a same-scope-only rule.`
          : exception
            ? `Conflict with "${match.conflictingPermissionKey}" covered by an approved exception.`
            : `Conflict with "${match.conflictingPermissionKey}" — no approved exception on file.`,
        metadata: { requestedPermissionKey: permissionKey }
      });

      recordCounter("sod_conflicts_detected_total", {
        ruleKey: match.rule.ruleKey,
        resolvedVia
      });

      if (resolvedVia === "denied") {
        conflicts.push({
          ruleKey: match.rule.ruleKey,
          severity: match.rule.severity,
          conflictingPermissionKey: match.conflictingPermissionKey,
          indeterminate: match.indeterminate
        });
      }
    }
  }

  if (conflicts.length > 0) {
    return { ok: false, reason: "sod_conflict", conflicts };
  }

  const rows = (await tx`
    INSERT INTO awcms_business_scope_assignments
      (tenant_id, tenant_user_id, role_id, scope_type, scope_id, effective_from, effective_to,
       is_temporary, reason, granted_by_tenant_user_id, status)
    VALUES (
      ${tenantId}, ${input.tenantUserId}, ${input.roleId}, ${input.scopeType}, ${input.scopeId},
      ${input.effectiveFrom}, ${input.effectiveTo}, ${input.isTemporary}, ${input.reason},
      ${actorTenantUserId}, 'active'
    )
    RETURNING id, tenant_id, tenant_user_id, role_id, scope_type, scope_id, effective_from,
      effective_to, is_temporary, reason, granted_by_tenant_user_id, approved_by_tenant_user_id,
      status, revoked_at, revoked_by_tenant_user_id, revoke_reason, created_at, updated_at
  `) as BusinessScopeAssignmentDbRow[];

  const assignment = toRow(rows[0]!);

  await tx`
    INSERT INTO awcms_business_scope_assignment_events
      (tenant_id, assignment_id, event_type, actor_tenant_user_id, reason)
    VALUES (${tenantId}, ${assignment.id}, 'granted', ${actorTenantUserId}, ${input.reason})
  `;

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId,
    moduleKey: IDENTITY_ACCESS_MODULE_KEY,
    action: "create",
    resourceType: "business_scope_assignment",
    resourceId: assignment.id,
    severity: "warning",
    message: `Business-scope assignment granted for subject to scope "${assignment.scopeType}".`,
    attributes: {
      tenantUserId: assignment.tenantUserId,
      scopeType: assignment.scopeType,
      isTemporary: assignment.isTemporary
    },
    correlationId
  });

  return { ok: true, assignment };
}

export type RevokeBusinessScopeAssignmentResult =
  | { ok: true; assignment: BusinessScopeAssignmentRow }
  | {
      ok: false;
      reason: "validation";
      errors: BusinessScopeAssignmentValidationError[];
    }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "already_revoked" }
  | { ok: false; reason: "last_confinement" };

export async function revokeBusinessScopeAssignment(
  tx: Bun.SQL,
  tenantId: string,
  actorTenantUserId: string,
  assignmentId: string,
  input: RevokeBusinessScopeAssignmentInput,
  correlationId?: string,
  now: Date = new Date()
): Promise<RevokeBusinessScopeAssignmentResult> {
  const errors = validateRevokeBusinessScopeAssignmentInput(input);
  if (errors.length > 0) {
    return { ok: false, reason: "validation", errors };
  }

  const existingRows = (await tx`
    SELECT id::text AS id, status, scope_type,
           tenant_user_id::text AS tenant_user_id
    FROM awcms_business_scope_assignments
    WHERE tenant_id = ${tenantId} AND id = ${assignmentId}
  `) as {
    id: string;
    status: string;
    scope_type: string;
    tenant_user_id: string;
  }[];

  const existing = existingRows[0];
  if (!existing) {
    return { ok: false, reason: "not_found" };
  }
  if (existing.status !== "active") {
    return { ok: false, reason: "already_revoked" };
  }

  // ADR-0191 amendment 5. Returned as an outcome from inside the transaction, so
  // the audit row of a refusal COMMITs.
  try {
    await assertLastConfinementKept(tx, {
      tenantId,
      actorTenantUserId,
      assignment: {
        id: existing.id,
        tenantUserId: existing.tenant_user_id,
        scopeType: existing.scope_type
      },
      now,
      ...(correlationId === undefined ? {} : { correlationId })
    });
  } catch (error) {
    // tx-swallow-ok: raised by application code before any write but the audit
    // row; no database error is caught here, so the transaction is healthy.
    if (error instanceof LastConfinementError) {
      return { ok: false, reason: "last_confinement" };
    }
    throw error;
  }

  const rows = (await tx`
    UPDATE awcms_business_scope_assignments
    SET status = 'revoked', revoked_at = now(), revoked_by_tenant_user_id = ${actorTenantUserId},
        revoke_reason = ${input.revokeReason}, updated_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${assignmentId} AND status = 'active'
    RETURNING id, tenant_id, tenant_user_id, role_id, scope_type, scope_id, effective_from,
      effective_to, is_temporary, reason, granted_by_tenant_user_id, approved_by_tenant_user_id,
      status, revoked_at, revoked_by_tenant_user_id, revoke_reason, created_at, updated_at
  `) as BusinessScopeAssignmentDbRow[];

  if (!rows[0]) {
    // Lost a race against a concurrent revoke between the SELECT and UPDATE
    // above — the status-guarded UPDATE returned zero rows.
    return { ok: false, reason: "already_revoked" };
  }

  const assignment = toRow(rows[0]);

  await tx`
    INSERT INTO awcms_business_scope_assignment_events
      (tenant_id, assignment_id, event_type, actor_tenant_user_id, reason)
    VALUES (${tenantId}, ${assignment.id}, 'revoked', ${actorTenantUserId}, ${input.revokeReason})
  `;

  await recordAuditEvent(tx, {
    tenantId,
    actorTenantUserId,
    moduleKey: IDENTITY_ACCESS_MODULE_KEY,
    action: "revoke",
    resourceType: "business_scope_assignment",
    resourceId: assignment.id,
    severity: "critical",
    message: `Business-scope assignment revoked for subject at scope "${assignment.scopeType}".`,
    attributes: {
      tenantUserId: assignment.tenantUserId,
      scopeType: assignment.scopeType,
      revokeReason: input.revokeReason
    },
    correlationId
  });

  return { ok: true, assignment };
}

/**
 * Repeats a revocation after a restore (ADR-0208). Ending a person's last live
 * confinement widens their access, and the restored database may lack one that
 * was added after the backup, so that one is never ended here, whoever acts and
 * whatever the granter-bounds mode is. {@link assertLastConfinementKept} judges
 * the actor, which is why it is not asked instead.
 */
export async function replayBusinessScopeRevocation(
  tx: Bun.SQL,
  tenantId: string,
  assignmentId: string,
  actorTenantUserId: string,
  reason: string
): Promise<"revoked" | "not_found" | "not_active" | "last_confinement"> {
  const [existing] = (await tx`
    SELECT status, tenant_user_id::text AS tenant_user_id
    FROM awcms_business_scope_assignments
    WHERE tenant_id = ${tenantId} AND id = ${assignmentId}
  `) as { status: string; tenant_user_id: string }[];

  if (!existing) return "not_found";
  if (existing.status !== "active") return "not_active";
  if (
    await endingLiftsConfinement(
      tx,
      tenantId,
      existing.tenant_user_id,
      assignmentId
    )
  ) {
    return "last_confinement";
  }

  const revoked = (await tx`
    UPDATE awcms_business_scope_assignments
    SET status = 'revoked', revoked_at = now(), revoked_by_tenant_user_id = ${actorTenantUserId},
        revoke_reason = ${reason}, updated_at = now()
    WHERE tenant_id = ${tenantId} AND id = ${assignmentId} AND status = 'active'
    RETURNING id
  `) as { id: string }[];

  if (revoked.length === 0) return "not_active";

  await tx`
    INSERT INTO awcms_business_scope_assignment_events
      (tenant_id, assignment_id, event_type, actor_tenant_user_id, reason)
    VALUES (${tenantId}, ${assignmentId}, 'revoked', ${actorTenantUserId}, ${reason})
  `;

  return "revoked";
}

export type ListBusinessScopeAssignmentsFilter = {
  status?: BusinessScopeAssignmentRow["status"];
  tenantUserId?: string;
  scopeType?: string;
};

/** `LIMIT 200`, newest first — a bounded management list, not a keyset feed. */
export async function listBusinessScopeAssignments(
  tx: Bun.SQL,
  tenantId: string,
  filter: ListBusinessScopeAssignmentsFilter = {}
): Promise<BusinessScopeAssignmentRow[]> {
  const rows = (await tx`
    SELECT id, tenant_id, tenant_user_id, role_id, scope_type, scope_id, effective_from,
      effective_to, is_temporary, reason, granted_by_tenant_user_id, approved_by_tenant_user_id,
      status, revoked_at, revoked_by_tenant_user_id, revoke_reason, created_at, updated_at
    FROM awcms_business_scope_assignments
    WHERE tenant_id = ${tenantId}
      AND (${filter.status ?? null}::text IS NULL OR status = ${filter.status ?? null})
      AND (${filter.tenantUserId ?? null}::uuid IS NULL OR tenant_user_id = ${filter.tenantUserId ?? null})
      AND (${filter.scopeType ?? null}::text IS NULL OR scope_type = ${filter.scopeType ?? null})
    ORDER BY created_at DESC
    LIMIT 200
  `) as BusinessScopeAssignmentDbRow[];

  return rows.map(toRow);
}
