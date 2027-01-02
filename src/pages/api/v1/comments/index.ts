import type { APIRoute } from "astro";

import { isCredentialShaped } from "../../../../lib/auth/presented-credential";
import { hashSessionToken } from "../../../../lib/auth/session-token";
import { SESSION_COOKIE_NAME } from "../../../../lib/auth/ssr-session";
import { getDatabaseClient } from "../../../../lib/database/client";
import { recordCounter } from "../../../../lib/observability/metrics-port";
import {
  checkSharedRateLimit,
  rateLimitKeyForIp,
  resolveClientIp
} from "../../../../lib/security/rate-limit";
import { pacedResponse } from "../../../../lib/security/paced-response";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../lib/security/request-body-limit";
import {
  enforcePublicFormCaptcha,
  PUBLIC_FORM_NAMES
} from "../../../../lib/security/public-form-challenge";
import { fail, ok } from "../../../../modules/_shared/api-response";
import { textFieldProblem } from "../../../../modules/_shared/body-fields";
import {
  isKeysetCursorId,
  isKeysetCursorTimestamp
} from "../../../../modules/_shared/keyset-pagination";
import {
  computeRequestHash,
  findIdempotencyRecord,
  ANONYMOUS_IDEMPOTENCY_ACTOR,
  saveIdempotencyRecord
} from "../../../../modules/_shared/idempotency";
import { getRegisteredCommentableResources } from "../../../../modules/comments/presentation/commentable-resources";
import { resolveOptionalRegisteredAuthor } from "../../../../modules/comments/application/author-resolution";
import { resolvePublishedCommentableResource } from "../../../../modules/comments/application/commentable-resource-engine";
import { submitComment } from "../../../../modules/comments/application/comment-service";
import { getOrCreateThread } from "../../../../modules/comments/application/comment-thread-directory";
import {
  confirmationRateLimitKey,
  createReplySubscription
} from "../../../../modules/comments/application/reply-subscription";
import {
  refundOnRollback,
  spendConfirmationMailBudget,
  spendConfirmationSourceBudget
} from "../../../../modules/comments/application/confirmation-mail-budget";
import { withCommentsTenant } from "../../../../modules/comments/application/public-comments-tenant-resolution";
import { listApprovedComments } from "../../../../modules/comments/application/comment-service";
import { findThread } from "../../../../modules/comments/application/comment-thread-directory";
import { hashRequestSignal } from "../../../../modules/comments/domain/request-hashing";
import { verifyTimingToken } from "../../../../modules/comments/domain/timing-token";
import {
  buildSubscriptionLink,
  COMMENT_REPLY_CONFIRMATION_TEMPLATE_KEY,
  isDeliverableSubscriberAddress,
  resolveTrustedLinkOrigin
} from "../../../../modules/comments/domain/subscription-link";
import { createDirectAddressMailAdapter } from "../../../../modules/email/application/direct-address-mail-adapter";
import { fetchTenantModuleEntry } from "../../../../modules/module-management/application/tenant-module-lifecycle";

/**
 * `POST /api/v1/comments` (submit) + `GET /api/v1/comments` (list) — the PUBLIC,
 * host-resolved comment surface (ADR-0041 §5, ported from awcms-micro Issue #271). Tenant is resolved from
 * the request host (never a session/header); the commentable resource is
 * re-resolved through its owning module's declarative descriptor and must be
 * PUBLISHED & PUBLIC. Every non-resolving/disabled/short outcome returns a neutral
 * response — never leak WHY. Submit is anti-abuse-gated (honeypot, timing floor,
 * blocked terms, duplicate, per-IP rate limit) and Idempotency-Key'd.
 *
 * `subscribeToReplies` asks for a confirmation mail (Issue #2592). Whether one
 * is queued never changes the answer: a limit, a missing setting and an address
 * that is already subscribed look the same.
 */
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

/** See `lib/security/paced-response.ts`. Only for a request that subscribes. */
const SUBSCRIBE_ANSWER_STEP_MS = 500;

/**
 * What a subscription needs before the transaction opens: a deliverable
 * address, a link base the operator declared (never a request header) and room
 * in the limit of the source. `null`: no mail. The other mail limits are charged
 * when a mail is about to be queued.
 */
async function resolveSubscriber(
  rawAddress: string,
  clientIp: string
): Promise<{
  address: string;
  mailboxKey: string;
  linkOrigin: string;
} | null> {
  const address = rawAddress.trim().toLowerCase();
  const linkOrigin = resolveTrustedLinkOrigin();
  const mailboxKey = confirmationRateLimitKey(address);

  if (!linkOrigin || !mailboxKey || !isDeliverableSubscriberAddress(address)) {
    return null;
  }

  if (!(await spendConfirmationSourceBudget(clientIp))) return null;

  return { address, mailboxKey, linkOrigin };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const GET: APIRoute = async ({ request, url, clientAddress }) => {
  const clientIp = resolveClientIp(request, clientAddress);
  const rate = await checkSharedRateLimit(
    `comments:list:${rateLimitKeyForIp(clientIp)}`,
    {
      maxAttempts: 120,
      windowMs: 60 * 1000
    }
  );
  if (!rate.allowed) {
    return fail(429, "RATE_LIMITED", "Too many requests.", {}, undefined, {
      "retry-after": String(rate.retryAfterSec)
    });
  }

  const resourceType = url.searchParams.get("resourceType") ?? "";
  const resourceId = url.searchParams.get("resourceId") ?? "";
  const locale = url.searchParams.get("locale") ?? "";
  // Full-precision cursor pair — see `listApprovedComments` on why the
  // timestamp travels as text rather than as a Date.
  const cursorCreatedAt = url.searchParams.get("cursor");
  const cursorId = url.searchParams.get("cursorId");

  // Shape checks BEFORE the tenant transaction opens: these values are bound to
  // uuid / timestamptz columns, and a malformed one would otherwise surface as a
  // PostgreSQL 22P02 / 22007 inside the transaction and leave as a 500.
  if (
    !isKeysetCursorId(resourceId) ||
    (cursorCreatedAt !== null && !isKeysetCursorTimestamp(cursorCreatedAt)) ||
    (cursorId !== null && !isKeysetCursorId(cursorId))
  ) {
    return fail(400, "VALIDATION_ERROR", "Invalid query parameter.");
  }

  const sql = getDatabaseClient();

  const result = await withCommentsTenant(sql, request, async (tx, tenant) => {
    const effectiveLocale = locale || tenant.defaultLocale;
    const resolved = await resolvePublishedCommentableResource(
      tx,
      tenant.tenantId,
      {
        resourceType,
        resourceId,
        locale: effectiveLocale,
        tenantCode: tenant.tenantCode
      },
      getRegisteredCommentableResources()
    );
    if (!resolved) return { items: [], nextCursor: null };

    const thread = await findThread(tx, tenant.tenantId, {
      resourceType: resolved.resourceType,
      resourceId: resolved.resourceId,
      locale: resolved.locale
    });
    if (!thread) return { items: [], nextCursor: null };

    return listApprovedComments(tx, tenant.tenantId, thread.id, {
      limit: 50,
      beforeCreatedAt: cursorCreatedAt,
      beforeId: cursorId
    });
  });

  // Neutral empty payload for every unresolved/disabled case.
  return ok(result ?? { items: [], nextCursor: null });
};

export const POST: APIRoute = async ({
  request,
  cookies,
  clientAddress,
  locals
}) => {
  const clientIp = resolveClientIp(request, clientAddress);
  const rate = await checkSharedRateLimit(
    `comments:submit:${rateLimitKeyForIp(clientIp)}`,
    {
      maxAttempts: 20,
      windowMs: RATE_LIMIT_WINDOW_MS
    }
  );
  if (!rate.allowed) {
    recordCounter("comments_abuse_blocks_total", { reason: "rate_limited" });
    return fail(
      429,
      "RATE_LIMITED",
      "Too many comments from this source.",
      {},
      undefined,
      {
        "retry-after": String(rate.retryAfterSec)
      }
    );
  }

  const idempotencyKey = request.headers.get("idempotency-key");
  if (!idempotencyKey) {
    return fail(
      400,
      "IDEMPOTENCY_REQUIRED",
      "Idempotency-Key header is required."
    );
  }

  const bodyRead = await readJsonBody(request);
  if (bodyRead.tooLarge) return bodyTooLargeResponse(bodyRead.limitBytes);
  const body = bodyRead.value;
  if (!isRecord(body)) {
    return fail(400, "VALIDATION_ERROR", "Body must be a JSON object.");
  }

  // Issue #1353: the human-presence challenge, when a provider is enabled (off
  // by default). After the per-IP limiter (still the primary control) and before
  // any database work; the tenant is resolved from the HOST inside the
  // transaction below, so the form is bound by name only (`tenantId: null`).
  const challengeRefusal = await enforcePublicFormCaptcha(
    request,
    PUBLIC_FORM_NAMES.commentSubmit,
    body,
    { clientIp, tenantId: null }
  );
  if (challengeRefusal) {
    return challengeRefusal;
  }

  // Same reasoning as the list route: refuse a malformed id before any
  // database work instead of letting PostgreSQL's 22P02 become a 500.
  if (
    typeof body.resourceId !== "string" ||
    !isKeysetCursorId(body.resourceId) ||
    (typeof body.parentId === "string" &&
      body.parentId !== "" &&
      !isKeysetCursorId(body.parentId))
  ) {
    return fail(400, "VALIDATION_ERROR", "Invalid resource or parent id.");
  }

  const fieldProblem = textFieldProblem(
    body,
    ["body", "resourceType", "locale"],
    ["parentId", "authorDisplayName", "authorEmail", "timingToken"]
  );
  if (fieldProblem) return fail(400, "VALIDATION_ERROR", fieldProblem);
  if (
    body.subscribeToReplies !== undefined &&
    typeof body.subscribeToReplies !== "boolean"
  ) {
    return fail(
      400,
      "VALIDATION_ERROR",
      "subscribeToReplies must be a boolean."
    );
  }

  const sql = getDatabaseClient();
  const now = new Date();
  const sessionToken = cookies.get(SESSION_COOKIE_NAME)?.value ?? null;
  const tokenHash =
    sessionToken && isCredentialShaped(sessionToken)
      ? hashSessionToken(sessionToken)
      : null;
  const userAgent = request.headers.get("user-agent");
  const correlationId = locals.correlationId;
  const subscribes =
    body.subscribeToReplies === true &&
    typeof body.authorEmail === "string" &&
    body.authorEmail !== "";
  const subscriber = subscribes
    ? await resolveSubscriber(body.authorEmail as string, clientIp)
    : null;

  const submitInTenant = () =>
    refundOnRollback((keepMailCharge) =>
      withCommentsTenant(sql, request, async (tx, tenant, settings) => {
        const effectiveLocale =
          typeof body.locale === "string" && body.locale
            ? body.locale
            : tenant.defaultLocale;
        const resolved = await resolvePublishedCommentableResource(
          tx,
          tenant.tenantId,
          {
            resourceType:
              typeof body.resourceType === "string" ? body.resourceType : "",
            resourceId:
              typeof body.resourceId === "string" ? body.resourceId : "",
            locale: effectiveLocale,
            tenantCode: tenant.tenantCode
          },
          getRegisteredCommentableResources()
        );
        if (!resolved) return { kind: "neutral" as const };

        const requestHash = computeRequestHash({
          r: resolved.resourceType,
          i: resolved.resourceId,
          l: resolved.locale,
          b: typeof body.body === "string" ? body.body : "",
          p: typeof body.parentId === "string" ? body.parentId : null
        });
        const existing = await findIdempotencyRecord(
          tx,
          tenant.tenantId,
          "comments_submit",
          idempotencyKey,
          ANONYMOUS_IDEMPOTENCY_ACTOR
        );
        if (existing) {
          if (existing.requestHash !== requestHash) {
            return { kind: "conflict" as const };
          }
          return {
            kind: "replay" as const,
            status: existing.responseStatus,
            bodyJson: existing.responseBody
          };
        }

        const thread = await getOrCreateThread(
          tx,
          tenant.tenantId,
          resolved,
          settings
        );
        const author = await resolveOptionalRegisteredAuthor(
          tx,
          tenant.tenantId,
          tokenHash,
          now
        );

        const timing = verifyTimingToken(body.timingToken, now.getTime());
        const submit = await submitComment(
          tx,
          tenant.tenantId,
          resolved,
          thread,
          settings,
          {
            body: typeof body.body === "string" ? body.body : "",
            parentId: typeof body.parentId === "string" ? body.parentId : null,
            authorKind: author.authorKind,
            authorUserId: author.authorUserId,
            authorDisplayName:
              typeof body.authorDisplayName === "string"
                ? body.authorDisplayName.slice(0, 120)
                : null,
            authorEmail:
              typeof body.authorEmail === "string" ? body.authorEmail : null,
            honeypot: body.website,
            elapsedMs: timing.valid ? timing.elapsedMs : null,
            ipHash: hashRequestSignal(tenant.tenantId, clientIp),
            userAgentHash: hashRequestSignal(tenant.tenantId, userAgent)
          },
          { correlationId }
        );

        recordCounter("comments_submissions_total", {
          outcome: submit.accepted ? "accepted" : "rejected",
          policyMode: thread.policyMode
        });
        if (!submit.accepted) {
          if (
            submit.reason === "honeypot" ||
            submit.reason === "too_fast" ||
            submit.reason === "blocked_term" ||
            submit.reason === "duplicate"
          ) {
            recordCounter("comments_abuse_blocks_total", {
              reason: submit.reason
            });
          }
          return { kind: "rejected" as const };
        }

        // Opt-in reply subscription: double opt-in, mail through the queue.
        if (
          settings.notifyOnReply &&
          subscriber &&
          (await fetchTenantModuleEntry(tx, tenant.tenantId, "email"))
            ?.tenantEnabled
        ) {
          const linkFor = (action: "confirm" | "unsubscribe", token: string) =>
            buildSubscriptionLink(
              subscriber.linkOrigin,
              action,
              tenant.tenantCode,
              token
            );

          const mailer = createDirectAddressMailAdapter();

          await createReplySubscription(
            tx,
            tenant.tenantId,
            {
              threadId: thread.id,
              commentId: null,
              normalizedEmail: subscriber.address
            },
            {
              cancel: (messageId) =>
                mailer.cancelQueuedDirectAddressMail(tx, {
                  tenantId: tenant.tenantId,
                  templateKey: COMMENT_REPLY_CONFIRMATION_TEMPLATE_KEY,
                  messageId
                }),
              queue: async (mail) => {
                const refund = await spendConfirmationMailBudget(
                  tenant.tenantId,
                  subscriber.mailboxKey
                );

                if (!refund) return null;
                keepMailCharge(refund);

                const queued = await mailer.enqueueDirectAddressMail(tx, {
                  tenantId: tenant.tenantId,
                  templateKey: COMMENT_REPLY_CONFIRMATION_TEMPLATE_KEY,
                  recipientAddress: mail.toAddress,
                  // No comment text and no author name: a stranger typed the
                  // address.
                  variables: {
                    confirmUrl: linkFor("confirm", mail.confirmToken),
                    unsubscribeUrl: linkFor(
                      "unsubscribe",
                      mail.unsubscribeToken
                    ),
                    siteName: tenant.tenantName
                  },
                  locale: resolved.locale,
                  correlationId
                });

                if (queued.enqueued) return queued.messageId;
                await refund();

                return null;
              }
            }
          );
        }

        // Oracle-free accept: a held-for-moderation (not publicly visible) comment
        // returns the SAME neutral body as an anti-abuse block / unresolved
        // resource, so a caller cannot distinguish accepted-pending from rejected
        // (no blocked_term / honeypot / timing evasion oracle). Only a
        // publicly-visible (approved) comment reveals its id + status.
        const successBody: {
          success: true;
          data: Record<string, unknown>;
          meta: Record<string, unknown>;
        } = submit.publiclyVisible
          ? {
              success: true,
              data: {
                status: submit.status,
                publiclyVisible: true,
                commentId: submit.commentId
              },
              meta: {}
            }
          : { success: true, data: { status: "received" }, meta: {} };
        await saveIdempotencyRecord(
          tx,
          tenant.tenantId,
          "comments_submit",
          idempotencyKey,
          ANONYMOUS_IDEMPOTENCY_ACTOR,
          requestHash,
          200,
          successBody
        );
        return { kind: "accepted" as const, bodyJson: successBody };
      })
    );

  // Paced outside the transaction, so that the time to answer does not say
  // whether a mail was queued.
  const outcome = subscribes
    ? await pacedResponse(SUBSCRIBE_ANSWER_STEP_MS, submitInTenant)
    : await submitInTenant();

  // Unresolved host/resource/disabled OR held-for-moderation → neutral response.
  // A rejected submission also returns the SAME neutral shape so an anti-abuse
  // block is indistinguishable from an accepted-but-pending one (no oracle).
  if (
    outcome === null ||
    (isRecord(outcome) &&
      (outcome.kind === "neutral" || outcome.kind === "rejected"))
  ) {
    return ok({ status: "received" });
  }
  if (isRecord(outcome) && outcome.kind === "conflict") {
    return fail(
      409,
      "IDEMPOTENCY_CONFLICT",
      "Idempotency-Key was already used with a different request."
    );
  }
  const finalBody =
    isRecord(outcome) && "bodyJson" in outcome
      ? outcome.bodyJson
      : { status: "received" };
  return new Response(JSON.stringify(finalBody), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
};
