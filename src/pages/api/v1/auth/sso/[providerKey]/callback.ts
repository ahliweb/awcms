import type { APIRoute } from "astro";

import {
  clearPrincipalLockoutForIdentity,
  lockAndCheckMfaReenrollmentForIdentity
} from "../../../../../../modules/identity-access/application/principal-store";
import { fail } from "../../../../../../modules/_shared/api-response";
import { getDatabaseClient } from "../../../../../../lib/database/client";
import {
  withTenant,
  withTenantOrThrow
} from "../../../../../../lib/database/tenant-context";
import {
  createSessionWithAssurance,
  setSessionCookies
} from "../../../../../../modules/identity-access/application/mfa-session-assurance";
import {
  persistableClientIpHash,
  summarizeUserAgent
} from "../../../../../../lib/security/client-fingerprint";
import { resolveLoginPolicyConfig } from "../../../../../../modules/identity-access/application/login-policy";
import { isSsoEnabled } from "../../../../../../lib/auth/sso-config";
import {
  clearSsoBrowserBindingCookie,
  readSsoBrowserBindingCookie
} from "../../../../../../lib/auth/sso-browser-binding";
import { REENROLLMENT_UNAVAILABLE_MESSAGE } from "../../../../../../modules/identity-access/application/mfa";
import { completeTenantSsoCallback } from "../../../../../../modules/identity-access/application/tenant-sso";
import { recordAuditEvent } from "../../../../../../modules/logging/application/audit-log";
import {
  checkSharedRateLimit,
  resolveClientIp,
  rateLimitKeyForIp
} from "../../../../../../lib/security/rate-limit";

/**
 * `GET /api/v1/auth/sso/{providerKey}/callback` (Issue #185) — the IdP's own
 * redirect target: a plain top-level browser navigation, raw JSON error
 * responses (no dedicated error page yet — accepted trade-off). The request is
 * found only with the binding cookie of the browser that started the flow, so a
 * callback URL opened in another browser is refused as an invalid state.
 * `state`/nonce/
 * PKCE/ID-token are all validated cryptographically before any claim is trusted
 * (`completeTenantSsoCallback`). MFA is always checked before session creation
 * (fail-closed). A person whose second factor a restore took away (ADR-0209)
 * gets `MFA_ENROLLMENT_REQUIRED` and an enrollment grant instead. On success mints an awcms OPAQUE session (never the ID token
 * itself) at `aal1` — an active MFA factor routes through `MFA_REQUIRED` to an
 * aal2 session instead. The post-login redirect is the server-validated
 * same-origin `returnTo` captured at `start`, defaulting to `/admin` (never a
 * client-controlled absolute URL — open-redirect safe).
 */
export const GET: APIRoute = async ({
  cookies,
  url,
  params,
  locals,
  request,
  clientAddress
}) => {
  if (!isSsoEnabled()) {
    return fail(
      403,
      "SSO_DISABLED",
      "Tenant OIDC SSO is not enabled for this deployment."
    );
  }

  const providerKey = params.providerKey;

  if (!providerKey) {
    return fail(400, "VALIDATION_ERROR", "providerKey is required.");
  }

  if (url.searchParams.get("error")) {
    return fail(
      401,
      "SSO_OAUTH_STATE_INVALID",
      "SSO sign-in was cancelled or denied."
    );
  }

  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");

  if (!state) {
    return fail(
      400,
      "SSO_OAUTH_STATE_INVALID",
      "Missing or invalid state parameter."
    );
  }

  // ADR-0066 — the callback is reachable without a session, and each hit costs a
  // provider round trip plus a database read. Bounded by source, generously:
  // a real user completes this once.
  const rate = await checkSharedRateLimit(
    `sso-callback:${rateLimitKeyForIp(resolveClientIp(request, clientAddress))}`,
    { maxAttempts: 30, windowMs: 60_000 }
  );

  if (!rate.allowed) {
    return fail(429, "RATE_LIMITED", "Too many requests. Try again shortly.");
  }

  const sql = getDatabaseClient();
  const now = new Date();

  // The binding cookie is single-use: read it, then clear it whatever the
  // outcome, so a second callback in this browser cannot reuse it.
  const browserBinding = readSsoBrowserBindingCookie(cookies);
  clearSsoBrowserBindingCookie(cookies, providerKey);

  const result = await completeTenantSsoCallback(
    sql,
    providerKey,
    state,
    code,
    process.env,
    now,
    browserBinding
  );

  if (result.outcome === "error") {
    const status =
      result.code === "SSO_PROVIDER_UNAVAILABLE"
        ? 502
        : result.code === "SSO_ALREADY_LINKED"
          ? 409
          : result.code === "ACCESS_DENIED" ||
              result.code === "SSO_PROVIDER_DISABLED" ||
              result.code === "MFA_DISABLED"
            ? 403
            : 401;

    return fail(
      status,
      result.code,
      result.code === "MFA_DISABLED"
        ? REENROLLMENT_UNAVAILABLE_MESSAGE
        : "SSO sign-in could not be completed. Please try again."
    );
  }

  if (result.outcome === "mfa_enrollment_required") {
    await withTenantOrThrow(sql, result.tenantId, (tx) =>
      recordAuditEvent(tx, {
        tenantId: result.tenantId,
        moduleKey: "identity_access",
        action: "mfa_enrollment_required",
        resourceType: "identity",
        resourceId: result.identityId,
        severity: "warning",
        message:
          "SSO sign-in verified; a new second factor is required after a restore before a session is issued.",
        attributes: {
          method: "sso",
          providerKey,
          reason: "restored_second_factor"
        },
        correlationId: locals.correlationId
      })
    );

    return fail(
      401,
      "MFA_ENROLLMENT_REQUIRED",
      "Multi-factor authentication enrollment is required before sign-in can complete.",
      {},
      {
        mfaEnrollmentToken: result.enrollmentToken,
        expiresAt: result.enrollmentExpiresAt.toISOString()
      }
    );
  }

  if (result.outcome === "mfa_required") {
    // `withTenantOrThrow` — a discarded `503` here would drop a security audit
    // record and still answer as though it had been written. Any OTHER failure
    // of this same write already propagates; a pool refusal now behaves the
    // same way instead of being the one failure that passes silently.
    await withTenantOrThrow(sql, result.tenantId, (tx) =>
      recordAuditEvent(tx, {
        tenantId: result.tenantId,
        moduleKey: "identity_access",
        action: "mfa_challenge_issued",
        resourceType: "identity",
        resourceId: result.identityId,
        severity: "info",
        message: "SSO sign-in verified; MFA challenge issued.",
        attributes: { method: "sso", providerKey },
        correlationId: locals.correlationId
      })
    );

    return fail(
      401,
      "MFA_REQUIRED",
      "Multi-factor authentication is required to complete sign-in.",
      {},
      {
        mfaChallengeToken: result.challengeToken,
        expiresAt: result.challengeExpiresAt.toISOString()
      }
    );
  }

  if (result.outcome === "linked") {
    await withTenantOrThrow(sql, result.tenantId, (tx) =>
      recordAuditEvent(tx, {
        tenantId: result.tenantId,
        moduleKey: "identity_access",
        action: "sso_account_linked",
        resourceType: "identity",
        resourceId: result.identityId,
        severity: "warning",
        message: `SSO account linked (provider: ${providerKey}).`,
        attributes: { providerKey },
        correlationId: locals.correlationId
      })
    );

    return new Response(null, {
      status: 302,
      headers: { Location: "/admin" }
    });
  }

  const policy = resolveLoginPolicyConfig();

  const mintResult = await withTenant(sql, result.tenantId, async (tx) => {
    // ADR-0209 — judged again where the session is written: the callback was
    // judged in an earlier transaction, and a replay may have run since.
    if (await lockAndCheckMfaReenrollmentForIdentity(tx, result.identityId)) {
      return null;
    }

    await tx`
      UPDATE awcms_identities
      SET last_login_at = ${now}
      WHERE id = ${result.identityId}
    `;

    // ADR-0086 — the LIVE lockout is global now, so proving identity through the
    // IdP has to clear it. Without this a person locked out by password attempts
    // would sign in via SSO successfully and stay locked at the password path,
    // with the lever that used to release them no longer deciding anything.
    await clearPrincipalLockoutForIdentity(tx, result.identityId);

    const created = await createSessionWithAssurance(tx, {
      tenantId: result.tenantId,
      identityId: result.identityId,
      assurance: { level: "aal1" },
      ttlMin: policy.sessionTtlMin,
      now,
      issue: {
        originAuth: "sso",
        clientIpHash: persistableClientIpHash(
          resolveClientIp(request, clientAddress)
        ),
        userAgentSummary: summarizeUserAgent(request) ?? null
      }
    });

    if (result.provisioned) {
      await recordAuditEvent(tx, {
        tenantId: result.tenantId,
        moduleKey: "identity_access",
        action: "sso_identity_provisioned",
        resourceType: "identity",
        resourceId: result.identityId,
        severity: "warning",
        message: `SSO JIT-provisioned a new identity at minimum privilege (provider: ${providerKey}).`,
        attributes: { providerKey },
        correlationId: locals.correlationId
      });
    }

    await recordAuditEvent(tx, {
      tenantId: result.tenantId,
      moduleKey: "identity_access",
      action: "sso_login_succeeded",
      resourceType: "identity",
      resourceId: result.identityId,
      severity: "info",
      message: `SSO sign-in succeeded; session created (provider: ${providerKey}).`,
      attributes: { method: "sso", providerKey },
      correlationId: locals.correlationId
    });

    return created;
  });

  if (mintResult instanceof Response) {
    return mintResult;
  }

  // The next sign-in attempt is answered with the enrollment grant.
  if (mintResult === null) {
    return fail(
      403,
      "ACCESS_DENIED",
      "SSO sign-in could not be completed. Please try again."
    );
  }

  setSessionCookies(
    cookies,
    result.tenantId,
    mintResult.token,
    policy.sessionTtlMin
  );

  return new Response(null, {
    status: 302,
    headers: { Location: result.redirectAfter ?? "/admin" }
  });
};
