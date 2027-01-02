/**
 * The two public link actions of a reply subscription (Issue #2592), shared by
 * `POST /api/v1/comments/subscriptions/confirm` and `.../unsubscribe`.
 *
 * Anonymous: the token is the authority, and it is looked up only inside the
 * tenant the link names. A link has no effect on a GET; these are POST only,
 * because mail scanners fetch links.
 *
 * Neutral: a token that matches nothing, a spent one, an expired one and an
 * unknown tenant answer like success. A malformed body answers 400: that is a
 * statement about the request.
 */
import { getDatabaseClient } from "../../../lib/database/client";
import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import {
  checkSharedRateLimit,
  rateLimitKeyForIp,
  resolveClientIp
} from "../../../lib/security/rate-limit";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../lib/security/request-body-limit";
import { resolvePublicTenantByCode } from "../../../lib/tenant/public-tenant-resolver";
import { fail, ok } from "../../_shared/api-response";
import { fetchTenantModuleEntry } from "../../module-management/application/tenant-module-lifecycle";
import { COMMENTS_MODULE_KEY } from "../domain/comments-permissions";
import { parseSubscriptionActionBody } from "../domain/subscription-link";

const LIMIT = { maxAttempts: 10, windowMs: 5 * 60 * 1000 };

export type SubscriptionLinkAction = {
  /** Names the rate-limit bucket. */
  name: "confirm" | "unsubscribe";
  /** True whatever happened. */
  message: string;
  /** An unsubscribe works also when the tenant switched comments off. */
  requiresModule: boolean;
  apply: (
    tx: Bun.SQL,
    tenantId: string,
    token: string,
    correlationId: string | undefined
  ) => Promise<boolean>;
};

export async function handleSubscriptionLinkAction(
  context: {
    request: Request;
    clientAddress: string;
    locals: { correlationId?: string };
  },
  action: SubscriptionLinkAction
): Promise<Response> {
  const { request, locals } = context;
  const clientIp = resolveClientIp(request, context.clientAddress);
  const rate = await checkSharedRateLimit(
    `comments:subscription-${action.name}:${rateLimitKeyForIp(clientIp)}`,
    LIMIT
  );

  if (!rate.allowed) {
    return fail(
      429,
      "RATE_LIMITED",
      "Too many requests from this source. Try again later.",
      {},
      undefined,
      { "retry-after": String(rate.retryAfterSec) }
    );
  }

  const bodyRead = await readJsonBody(request);

  if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);

  const input = parseSubscriptionActionBody(bodyRead.value);

  if (!input) {
    return fail(
      400,
      "VALIDATION_ERROR",
      "The body takes tenantCode and token, and nothing else."
    );
  }

  const sql = getDatabaseClient();
  const tenant = await resolvePublicTenantByCode(sql, input.tenantCode);

  if (tenant) {
    await withTenantOrThrow(sql, tenant.tenantId, async (tx) => {
      if (
        action.requiresModule &&
        !(
          await fetchTenantModuleEntry(tx, tenant.tenantId, COMMENTS_MODULE_KEY)
        )?.tenantEnabled
      ) {
        return;
      }

      await action.apply(
        tx,
        tenant.tenantId,
        input.token,
        locals.correlationId
      );
    });
  }

  return ok({ message: action.message });
}
