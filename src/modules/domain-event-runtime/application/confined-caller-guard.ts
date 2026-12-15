/**
 * The refusal of a business-scope-CONFINED caller on the outbox read surface
 * (Issue #1820 L6, ADR-0183 section 5, Owner decision 4).
 *
 * `GET /api/v1/domain-events/events`, `.../events/{id}`, the deliveries listing
 * and `.../deliveries/{id}` show every module's events with their aggregate ids
 * (lead, pipeline, stage, owner), across brands. The leak is generic (any
 * module's event carries aggregate ids) and most event types name no pipeline
 * at all, so confining each event by a scope projection is not possible. These
 * routes are therefore a TENANT-WIDE OPERATOR SURFACE: after the route's own
 * `domain_event_runtime.*` check, a confined caller is refused with
 * `403 SCOPE_CONFINED` and a decision-log row; a tenant-wide holder is
 * unchanged. The redaction and the payload projections are untouched.
 *
 * ## Why a 403 is not an oracle here
 *
 * The answer is decided BEFORE anything the caller named is looked at (an id, a
 * filter, a cursor, a `limit`, a search term): the same `403` answers a
 * malformed cursor, a missing id and an existing id, so no input of the
 * request can change what a confined caller learns. It comes AFTER the
 * authorization decision, so a caller who lacks the key still hears the
 * ordinary `ACCESS_DENIED` and learns nothing about confinement.
 *
 * ## Who is confined
 *
 * The definition of `crm_leads` (ADR-0181 section 2, `audienceFor`): TENANT-WIDE
 * needs BOTH no active, non-tenant business-scope assignment that has not ended
 * (including one that has not started yet, fail-closed) AND the route's own key
 * held through a TENANT-WIDE grant (ADR-0080 keeps a scoped grant's keys
 * tenant-level at the chokepoint, so a person whose only grant is confined to
 * one office would otherwise read every brand's events). Anyone else is
 * confined.
 *
 * ## The rollback switch
 *
 * `CRM_LEADS_SCOPE_ENFORCED=false` makes every caller tenant-wide again
 * (fail-open): ADR-0183 Owner decision 3 allows no second switch, so "leads are
 * confined" keeps ONE definition and one thing to turn back on, and this guard
 * goes with it. This module may not import `crm_leads`, so the one-line rule
 * (`isCrmLeadsScopeEnforced`: default ON, only the exact string `false` turns it
 * off) is restated here, and `tests/domain-events-scope-confined.test.ts` pins
 * that the two agree. OFF is reported by `security:readiness`.
 */
import { fail } from "../../_shared/api-response";
import { holdsTenantWidePermissionKey } from "../../identity-access/application/auth-context";
import { queryCallerScopeConfined } from "../../identity-access/application/business-scope-confinement";
import {
  authorizeInTransaction,
  type AuthorizeResult
} from "../../identity-access/application/access-guard";
import type { AccessRequest } from "../../identity-access/domain/access-control";
import { officeScopeHierarchyPortAdapter } from "../../tenant-admin/application/office-scope-hierarchy-port-adapter";

/** The error code of the refusal; also in the OpenAPI of the four routes. */
export const SCOPE_CONFINED_ERROR_CODE = "SCOPE_CONFINED";

/** The resource type the refusal's decision-log row carries. */
export const DOMAIN_EVENT_RESOURCE_TYPE = "domain_event";

/**
 * Whether the confinement is enforced: default ON, only the exact string
 * `false` turns it off (the rule of `isCrmLeadsScopeEnforced`, restated; see the
 * file header).
 */
export function isDomainEventScopeConfinementEnforced(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.CRM_LEADS_SCOPE_ENFORCED !== "false";
}

type AllowedAuth = Extract<AuthorizeResult, { allowed: true }>;

/**
 * `null` to go on for a tenant-wide caller (or with the switch OFF), else the
 * `403 SCOPE_CONFINED` for a confined one, after a decision-log row naming the
 * refusal: the chokepoint is asked whether the caller holds the route's key for
 * the TENANT scope, which a confined caller does not, so the log carries the
 * true reason (`business_scope_unresolved`) while the caller sees none of it.
 * The refusal does not depend on that answer.
 *
 * `guard` is the route's own guard (the key the caller was just allowed on);
 * `authorizeOptions` are the options the route passed to its own decision, so
 * the second question is asked the same way.
 */
export async function refuseConfinedCaller(
  tx: Bun.SQL,
  tenantId: string,
  tokenHash: string,
  now: Date,
  auth: AllowedAuth,
  guard: Pick<AccessRequest, "moduleKey" | "activityCode" | "action">,
  authorizeOptions?: Parameters<typeof authorizeInTransaction>[5]
): Promise<Response | null> {
  if (!isDomainEventScopeConfinementEnforced()) return null;

  const tenantUserId = auth.context.tenantUserId;
  const confined =
    (await queryCallerScopeConfined(tx, tenantId, tenantUserId, now)) ||
    !(await holdsTenantWidePermissionKey(
      tx,
      tenantId,
      tenantUserId,
      `${guard.moduleKey}.${guard.activityCode}.${guard.action}`
    ));

  if (!confined) return null;

  await authorizeInTransaction(
    tx,
    tenantId,
    tokenHash,
    now,
    {
      moduleKey: guard.moduleKey,
      activityCode: guard.activityCode,
      action: guard.action,
      resourceType: DOMAIN_EVENT_RESOURCE_TYPE,
      resourceAttributes: {
        requiredScopeType: "tenant",
        requiredScopeId: tenantId,
        requiredScopeRelations: ["exact", "descendant"]
      }
    },
    { ...authorizeOptions, hierarchyPort: officeScopeHierarchyPortAdapter }
  );

  return fail(
    403,
    SCOPE_CONFINED_ERROR_CODE,
    "This view is available to tenant-wide holders of the permission only."
  );
}

/**
 * Whether the caller of a screen is confined (the admin page asks the same
 * question the routes do, so a screen is never more generous than its endpoint).
 * No decision-log row of its own: the page's entry decision already wrote one.
 */
export async function isConfinedOutboxReader(
  tx: Bun.SQL,
  tenantId: string,
  tenantUserId: string,
  now: Date,
  permissionKey: string
): Promise<boolean> {
  if (!isDomainEventScopeConfinementEnforced()) return false;

  return (
    (await queryCallerScopeConfined(tx, tenantId, tenantUserId, now)) ||
    !(await holdsTenantWidePermissionKey(
      tx,
      tenantId,
      tenantUserId,
      permissionKey
    ))
  );
}
