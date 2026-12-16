/**
 * Comment domain events (ADR-0041, ported from awcms-micro Issue #271).
 *
 * `appendCommentEvent` — publish a domain event through the transactional
 * outbox (`appendDomainEvent`, same-commit, ADR-0006: no provider call here).
 * The event payload carries only opaque references (comment id, thread id,
 * resource type/url, subscriber-notify hint counts) — NEVER a recipient
 * address. The email dispatcher (a documented follow-up consumer) resolves the
 * address from the encrypted column at send time, OUTSIDE any DB transaction.
 *
 * The reply SUBSCRIPTION writer lives in `reply-subscription.ts`, which reads the
 * secret `COMMENTS_EMAIL_HASH_KEYS` ring and is imported by the subscribe route
 * only; keeping it out of this file keeps the ring out of every job's import
 * graph (this file is reached through `comment-service.ts`).
 */
import { appendDomainEvent } from "../../domain-event-runtime/application/append-domain-event";
import {
  COMMENTS_AGGREGATE_TYPE,
  COMMENTS_EVENT_VERSION
} from "../domain/comment-events";

const COMMENTS_PRODUCER_MODULE = "comments";

export type CommentEventInput = {
  eventType: string;
  commentId: string;
  threadId: string;
  parentCommentId: string | null;
  resourceType: string;
  resourceUrl: string;
  status: string;
  correlationId?: string | null;
  actorTenantUserId?: string | null;
};

/**
 * Publish a comment domain event through the transactional outbox. The payload is
 * deliberately minimal + address-free.
 */
export async function appendCommentEvent(
  tx: Bun.SQL,
  tenantId: string,
  input: CommentEventInput
): Promise<void> {
  await appendDomainEvent(tx, tenantId, {
    eventType: input.eventType,
    eventVersion: COMMENTS_EVENT_VERSION,
    aggregateType: COMMENTS_AGGREGATE_TYPE,
    aggregateId: input.commentId,
    producerModule: COMMENTS_PRODUCER_MODULE,
    correlationId: input.correlationId ?? null,
    actorTenantUserId: input.actorTenantUserId ?? null,
    payload: {
      commentId: input.commentId,
      threadId: input.threadId,
      parentCommentId: input.parentCommentId,
      resourceType: input.resourceType,
      resourceUrl: input.resourceUrl,
      status: input.status
    }
  });
}
