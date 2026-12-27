import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import { sameUuid } from "../../../../../../modules/_shared/uuid-text";
import { requireStepUp } from "../../../../../../modules/identity-access/application/mfa-session-assurance";
import { adminResetMfa } from "../../../../../../modules/identity-access/application/mfa";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../lib/security/request-body-limit";
import { recordAuditEvent } from "../../../../../../modules/logging/application/audit-log";

const RESET_GUARD = {
  moduleKey: "identity_access",
  activityCode: "mfa_admin",
  action: "reset" as const
};

type AdminResetBody = { identityId?: unknown; reason?: unknown };

/**
 * `POST /api/v1/auth/mfa/admin/reset` (Issue #184) — administrative MFA reset.
 * Gated on the dedicated `identity_access.mfa_admin.reset` permission
 * (default-deny), demands a mandatory `reason`, audits at `critical`, and
 * refuses self-reset: an admin cannot clear their OWN factor through this
 * privileged path (that would be a factor bypass) — they must use self-service
 * `disable` behind their own already-MFA'd session.
 *
 * Since ADR-0087 the factor belongs to the HUMAN, so this reset removes the
 * authenticator the same person uses in every tenant they belong to. No new
 * permission gates that widening — the ADR's argument is that an operator who may
 * take away a colleague's second factor may take away *the* second factor, and
 * the same step-up + reason + `critical` audit already stand in front of it. What
 * the widening does add is the `crossTenantReach` attribute below.
 *
 * ADR-0193 step 4: a `sensitive_write` on `defineTenantRoute` (it removes a
 * second factor), so the default per-principal limit applies with the strict
 * class budget. The body is parsed in `prepare`, outside the transaction; a
 * malformed one reads as `null` and is answered `400` only after the
 * permission check, as before. The read is now bounded (`readJsonBody`), where
 * the old `request.json()` buffered a body of any size; an oversize body is
 * answered `413` after the permission check.
 */
export const POST = defineTenantRoute<AdminResetBody | null>({
  workClass: "interactive",
  rateLimit: { class: "sensitive_write" },
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody<AdminResetBody>(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    return bodyRead.malformed ? null : (bodyRead.value ?? null);
  },
  authorize: RESET_GUARD,
  handler: async ({ tx, tenantId, tokenHash, auth, prepared, locals }) => {
    const body = prepared;

    if (
      !body ||
      typeof body.identityId !== "string" ||
      typeof body.reason !== "string" ||
      body.reason.trim().length === 0
    ) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "identityId and a non-empty reason are required."
      );
    }

    const targetIdentityId = body.identityId;
    const reason = body.reason.trim();

    // Step-up gate (Issue #184 F3): even a permission-holding admin must have a
    // FRESH second-factor proof to reset another user's MFA.
    const checkedAt = new Date();
    // A fresh clock, not the factory's request-start `now`: the step-up
    // freshness and the session expiry are judged when they are checked, after
    // the body read, as before the migration (ADR-0193 step 4 audit L-1).
    const stepUp = await requireStepUp(tx, tenantId, tokenHash, checkedAt);
    if (!stepUp.ok) return stepUp.denied;

    if (sameUuid(auth.context.identityId, targetIdentityId)) {
      return fail(
        403,
        "MFA_SELF_RESET_FORBIDDEN",
        "You cannot administratively reset your own MFA; use self-service disable instead."
      );
    }

    const result = await adminResetMfa(
      tx,
      tenantId,
      targetIdentityId,
      checkedAt
    );

    if (!result.ok) {
      return fail(404, result.code, "Target identity not found.");
    }

    await recordAuditEvent(tx, {
      tenantId,
      actorTenantUserId: auth.context.tenantUserId,
      moduleKey: "identity_access",
      action: "mfa_admin_reset",
      resourceType: "identity",
      resourceId: targetIdentityId,
      severity: "critical",
      message: result.crossTenantReach
        ? "MFA administratively reset for another user; the factor is the human's own, so this reset also removed it wherever else they use it."
        : "MFA administratively reset for another user.",
      // `crossTenantReach` is the whole ADR-0087 disclosure and must not be
      // dropped: it is what turns "the only tenant action that leaves its
      // tenant" from a side effect into a recorded decision. It says THAT the
      // reset reached outside, never WHERE — the list of a person's other
      // tenants is a membership oracle the ADR refuses to build.
      attributes: {
        reason,
        hadFactor: result.hadFactor,
        crossTenantReach: result.crossTenantReach
      },
      correlationId: locals.correlationId
    });

    return ok({ reset: true, hadFactor: result.hadFactor });
  }
});
