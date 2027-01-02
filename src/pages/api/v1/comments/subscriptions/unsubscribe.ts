import type { APIRoute } from "astro";

import { handleSubscriptionLinkAction } from "../../../../../modules/comments/application/reply-subscription-link-route";
import { endReplySubscription } from "../../../../../modules/comments/application/reply-subscription";
import { createDirectAddressMailAdapter } from "../../../../../modules/email/application/direct-address-mail-adapter";

/**
 * `POST /api/v1/comments/subscriptions/unsubscribe` (Issue #2592) — anonymous.
 * Ends the subscription of the token, removes its address and cancels the
 * confirmation mails that still wait for it.
 */
export const POST: APIRoute = (context) =>
  handleSubscriptionLinkAction(context, {
    name: "unsubscribe",
    message: "If that link was valid, no more mail goes out for it.",
    requiresModule: false,
    apply: (tx, tenantId, token, correlationId) =>
      endReplySubscription(
        tx,
        tenantId,
        token,
        createDirectAddressMailAdapter(),
        correlationId
      )
  });
