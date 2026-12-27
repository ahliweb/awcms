import type { APIRoute } from "astro";

import { applyAfterCommit } from "../../../../../lib/auth/after-commit";
import { fail, ok } from "../../../../../modules/_shared/api-response";
import { textFieldProblem } from "../../../../../modules/_shared/body-fields";
import { getDatabaseClient } from "../../../../../lib/database/client";
import { withTenant } from "../../../../../lib/database/tenant-context";
import { hashSessionToken } from "../../../../../lib/auth/session-token";
import { resolveAuthInputs } from "../../../../../modules/identity-access/application/access-guard";
import { resolveClientIp } from "../../../../../lib/security/rate-limit";
import { checkAuthRateLimit } from "../../../../../lib/security/auth-rate-limit";
import {
  hashClientIp,
  summarizeUserAgent
} from "../../../../../lib/security/client-fingerprint";
import {
  resolveMfaRateLimitMax,
  resolveMfaRateLimitWindowSec
} from "../../../../../lib/auth/mfa-config";
import { resolveLoginPolicyConfig } from "../../../../../modules/identity-access/application/login-policy";
import { verifyStepUpFactor } from "../../../../../modules/identity-access/application/mfa";
import {
  resolveSessionAssurance,
  stepUpSession,
  setSessionCookies
} from "../../../../../modules/identity-access/application/mfa-session-assurance";
import { recordAuditEvent } from "../../../../../modules/logging/application/audit-log";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../lib/security/request-body-limit";

type StepUpBody = { code?: unknown; recoveryCode?: unknown };

/**
 * `POST /api/v1/auth/mfa/step-up` (Issue #184) — raises the current session to
 * `aal2` by re-verifying a second factor, so a subsequent high-risk action
 * passes the `requireStepUp` gate. If the session was `aal1`, it is rotated to
 * a fresh `aal2` token (anti-fixation) and the new token is returned + set as a
 * cookie; if already `aal2`, only the step-up freshness stamp is refreshed.
 */
export const POST: APIRoute = async ({
  request,
  cookies,
  clientAddress,
  locals
}) => {
  const { tenantId, token } = resolveAuthInputs(request, cookies);

  if (!tenantId)
    return fail(400, "TENANT_REQUIRED", "Tenant header is required.");
  if (!token) return fail(401, "AUTH_REQUIRED", "Authentication required.");

  const clientIp = resolveClientIp(request, clientAddress);
  const rateLimit = await checkAuthRateLimit({
    clientIp,
    tenantId,
    scope: "mfa-stepup",
    config: {
      maxAttempts: resolveMfaRateLimitMax(),
      windowMs: resolveMfaRateLimitWindowSec() * 1000
    }
  });

  if (!rateLimit.allowed) {
    return fail(
      429,
      "RATE_LIMITED",
      "Too many verification attempts from this source. Try again later.",
      {},
      undefined,
      { "retry-after": String(rateLimit.retryAfterSec) }
    );
  }

  const bodyRead = await readJsonBody<StepUpBody>(request);

  if (bodyRead.tooLarge) {
    return bodyTooLargeResponse(bodyRead.limitBytes);
  }

  // Malformed stays indistinguishable from absent HERE, deliberately: the
  // validation immediately below already answers 400 for both, and this route
  // is an authentication surface where two different sentences would tell a
  // caller which of its guesses was closer.
  const body = bodyRead.value;

  const fieldProblem = textFieldProblem(body, ["code", "recoveryCode"]);

  if (fieldProblem) return fail(400, "VALIDATION_ERROR", fieldProblem);

  if (!body || (body.code === undefined && body.recoveryCode === undefined)) {
    return fail(400, "VALIDATION_ERROR", "code or recoveryCode is required.");
  }

  const sql = getDatabaseClient();
  const tokenHash = hashSessionToken(token);
  const now = new Date();
  const policy = resolveLoginPolicyConfig();

  const afterCommit: Array<() => void> = [];

  const response = await withTenant(sql, tenantId, async (tx) => {
    const session = await resolveSessionAssurance(tx, tenantId, tokenHash, now);

    if (!session) {
      return fail(401, "AUTH_REQUIRED", "Session is invalid or expired.");
    }

    const verified = await verifyStepUpFactor(
      tx,
      tenantId,
      session.identityId,
      {
        code: body.code as string | undefined,
        recoveryCode: body.recoveryCode as string | undefined
      },
      process.env,
      now
    );

    if (!verified.ok) {
      const status =
        verified.code === "MFA_MISCONFIGURED"
          ? 500
          : verified.code === "MFA_LOCKED"
            ? 429
            : 400;

      await recordAuditEvent(tx, {
        tenantId,
        moduleKey: "identity_access",
        action: "mfa_step_up_failed",
        resourceType: "identity",
        resourceId: session.identityId,
        severity: "warning",
        message: `MFA step-up failed: ${verified.code}.`,
        attributes: {
          reason: verified.code,
          ipHash: hashClientIp(clientIp),
          userAgent: summarizeUserAgent(request)
        },
        correlationId: locals.correlationId
      });

      return fail(
        status,
        verified.code,
        verified.code === "MFA_NOT_ACTIVE"
          ? "No active multi-factor authentication for this account."
          : verified.code === "MFA_MISCONFIGURED"
            ? "Multi-factor authentication is misconfigured on this server."
            : verified.code === "MFA_LOCKED"
              ? "Too many failed attempts. This factor is temporarily locked."
              : "Invalid verification code."
      );
    }

    const rotation = await stepUpSession(tx, {
      tenantId,
      session,
      // The factor that was just verified, as decided by the branch that
      // matched (ADR-0168 A2) — never re-derived from the request body.
      proof: verified.proof,
      ttlMin: policy.sessionTtlMin,
      now
    });

    await recordAuditEvent(tx, {
      tenantId,
      moduleKey: "identity_access",
      action: "mfa_step_up_succeeded",
      resourceType: "identity",
      resourceId: session.identityId,
      severity: "info",
      message: rotation.rotated
        ? "Session stepped up to aal2 (rotated)."
        : "Session step-up refreshed.",
      attributes: {
        rotated: rotation.rotated,
        // The factor that was just verified (ADR-0168 A2), the value now in
        // `stepped_up_method`: `totp` or `recovery_code`, never the code.
        stepUpMethod: verified.proof.method,
        ipHash: hashClientIp(clientIp),
        userAgent: summarizeUserAgent(request)
      },
      correlationId: locals.correlationId
    });

    if (rotation.rotated) {
      afterCommit.push(() => {
        setSessionCookies(
          cookies,
          tenantId,
          rotation.token,
          policy.sessionTtlMin
        );
      });

      return ok({
        assuranceLevel: "aal2",
        rotated: true,
        token: rotation.token,
        expiresAt: rotation.expiresAt.toISOString()
      });
    }

    return ok({
      assuranceLevel: "aal2",
      rotated: false,
      expiresAt: rotation.expiresAt.toISOString()
    });
  });

  return applyAfterCommit(response, afterCommit);
};
