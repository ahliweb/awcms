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
 * The same guard covers the replay and `consumers/{name}/pause` and `/resume`: they
 * have the same tenant-wide effect (one brand's operator would act for every
 * brand), and the pause answer carries every brand's counts. `GET /consumers`
 * (counts only, by design) is not guarded.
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

/** What `authorizeOutboxReader` answers: the allowed context, or the response to return. */
export type OutboxReaderDecision =
  { ok: true; auth: AllowedAuth } | { ok: false; response: Response };

/**
 * The permission decision of an outbox route AND its confinement refusal, in
 * one place, so every route (and every future one) asks both questions in the
 * same order (Issue #1820 L6 review).
 *
 * Order, which is what the uniformity argument rests on:
 *
 * 1. The route's own decision. A caller who lacks the key hears the ordinary
 *    refusal and nothing about confinement.
 * 2. A CONFINED caller who holds the key is asked the chokepoint whether they
 *    hold it for the TENANT scope, which they do not: that decision logs a deny
 *    naming the true reason (`business_scope_unresolved`, resource type
 *    `domain_event`), and the caller is answered `403 SCOPE_CONFINED`. Nothing
 *    the request named has been parsed or read by then, so no id, filter,
 *    cursor, limit or body can change what a confined caller learns (no
 *    400-versus-403 and no 404-versus-403 difference either).
 * 3. A tenant-wide caller goes on, unchanged.
 *
 * The decision log of a confined refusal holds the allow row of the route's own
 * key (the ordinary decision of step 1) and then the deny of step 2.
 *
 * `guard` is the route's own guard; `authorizeOptions` the options it passed to
 * its own decision, so the second question is asked the same way.
 */
export async function authorizeOutboxReader(
  tx: Bun.SQL,
  tenantId: string,
  tokenHash: string,
  now: Date,
  guard: Pick<AccessRequest, "moduleKey" | "activityCode" | "action">,
  authorizeOptions?: Parameters<typeof authorizeInTransaction>[5]
): Promise<OutboxReaderDecision> {
  const auth = await authorizeInTransaction(
    tx,
    tenantId,
    tokenHash,
    now,
    guard,
    authorizeOptions
  );

  if (!auth.allowed) {
    return { ok: false, response: auth.denied };
  }

  if (!isDomainEventScopeConfinementEnforced()) {
    return { ok: true, auth };
  }

  const tenantUserId = auth.context.tenantUserId;
  const confined =
    (await queryCallerScopeConfined(tx, tenantId, tenantUserId, now)) ||
    !(await holdsTenantWidePermissionKey(
      tx,
      tenantId,
      tenantUserId,
      `${guard.moduleKey}.${guard.activityCode}.${guard.action}`
    ));

  if (!confined) {
    return { ok: true, auth };
  }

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

  return {
    ok: false,
    response: fail(
      403,
      SCOPE_CONFINED_ERROR_CODE,
      "This view is available to tenant-wide holders of the permission only."
    )
  };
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
