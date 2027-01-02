import type { APIRoute } from "astro";

import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { checkRouteRateLimit } from "../../../../../../modules/_shared/route-rate-limit";
import { getDatabaseClient } from "../../../../../../lib/database/client";
import { withTenant } from "../../../../../../lib/database/tenant-context";
import { resolveAuthInputs } from "../../../../../../modules/identity-access/application/access-guard";
import { authorizeOutboxReader } from "../../../../../../modules/domain-event-runtime/application/confined-caller-guard";
import { hashSessionToken } from "../../../../../../lib/auth/session-token";
import {
  UnknownDomainEventConsumerError,
  listConsumerStates,
  resumeConsumer
} from "../../../../../../modules/domain-event-runtime/application/consumer-state-directory";

const MANAGE_GUARD = {
  moduleKey: "domain_event_runtime",
  activityCode: "consumers",
  action: "manage" as const
};

/** `POST /api/v1/domain-events/consumers/{name}/resume` — naturally idempotent (same reasoning as `.../pause`), no `Idempotency-Key` required. Still explicitly audited. */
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

    try {
      await resumeConsumer(
        tx,
        tenantId,
        auth.context.tenantUserId,
        name,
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
