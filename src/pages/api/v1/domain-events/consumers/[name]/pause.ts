import type { APIRoute } from "astro";

import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { checkRouteRateLimit } from "../../../../../../modules/_shared/route-rate-limit";
import { getDatabaseClient } from "../../../../../../lib/database/client";
import { withTenant } from "../../../../../../lib/database/tenant-context";
import { resolveAuthInputs } from "../../../../../../modules/identity-access/application/access-guard";
import { authorizeOutboxReader } from "../../../../../../modules/domain-event-runtime/application/confined-caller-guard";
import { hashSessionToken } from "../../../../../../lib/auth/session-token";
import { readJsonBody } from "../../../../../../lib/security/request-body-limit";
import {
  UnknownDomainEventConsumerError,
  listConsumerStates,
  pauseConsumer
} from "../../../../../../modules/domain-event-runtime/application/consumer-state-directory";
import { MAX_REASON_LENGTH } from "../../../../../../modules/domain-event-runtime/domain/reason-bounds";

const MANAGE_GUARD = {
  moduleKey: "domain_event_runtime",
  activityCode: "consumers",
  action: "manage" as const
};

type PauseRequestBody = { reason?: unknown };

/**
 * `POST /api/v1/domain-events/consumers/{name}/pause` — naturally
 * idempotent (setting `is_paused = true` twice has the same end state,
 * unlike `replay`'s "each call does new work" shape), so no
 * `Idempotency-Key` is required — same lighter-weight pattern
 * `enable`/`disable` (module-management) already establishes for
 * reversible, non-destructive toggles. Still explicitly audited.
 */
export const POST: APIRoute = async ({
  request,
  params,
  cookies,
  locals,
  clientAddress,
  routePattern
}) => {
  const { tenantId, token } = resolveAuthInputs(request, cookies);
  const name = params.name;

  if (!tenantId) {
    return fail(400, "TENANT_REQUIRED", "Tenant header is required.");
  }

  if (!name) {
    return fail(400, "VALIDATION_ERROR", "Consumer name is required.");
  }

  if (!token) {
    return fail(401, "AUTH_REQUIRED", "Authentication required.");
  }

  const bodyRead = await readJsonBody<PauseRequestBody>(request);

  if (bodyRead.tooLarge) {
    return fail(413, "PAYLOAD_TOO_LARGE", "Request body is too large.");
  }

  const reason =
    typeof bodyRead.value?.reason === "string"
      ? bodyRead.value.reason.trim()
      : "";

  const sql = getDatabaseClient();
  const tokenHash = hashSessionToken(token);
  const now = new Date();
  const correlationId = locals.correlationId;

  return withTenant(sql, tenantId, async (tx) => {
    // ADR-0183 section 5 (Issue #1820 L6): the outbox is a tenant-wide operator
    // surface. The permission decision and the refusal of a confined caller are
    // one step, made before anything the caller named (an id, a filter, a
    // cursor, a limit, a body) is parsed or looked at.
    const gate = await authorizeOutboxReader(
      tx,
      tenantId,
      tokenHash,
      now,
      MANAGE_GUARD
    );

    if (!gate.ok) {
      return gate.response;
    }

    const auth = gate.auth;

    // ADR-0193 step 4: after ALLOW (a refused caller never charges) and before
    // the idempotency lookup (a replay is still a request).
    const limited = await checkRouteRateLimit({
      request,
      routePattern,
      clientAddress,
      tenantId,
      auth,
      tx
    });

    if (limited) return limited;

    if (reason.length === 0 || reason.length > MAX_REASON_LENGTH) {
      return fail(
        400,
        "VALIDATION_ERROR",
        `reason is required and must be 1-${MAX_REASON_LENGTH} characters.`
      );
    }

    try {
      await pauseConsumer(
        tx,
        tenantId,
        auth.context.tenantUserId,
        name,
        reason,
        correlationId
      );
    } catch (error) {
      // tx-swallow-ok: Raised by application code on a healthy transaction (a
      // read-only precondition check; no database error is caught beneath
      // it).
      if (error instanceof UnknownDomainEventConsumerError) {
        return fail(404, "RESOURCE_NOT_FOUND", error.message);
      }

      throw error;
    }

    const consumers = await listConsumerStates(tx, tenantId);
    const consumer = consumers.find((entry) => entry.name === name);

    return ok({ consumer });
  });
};
