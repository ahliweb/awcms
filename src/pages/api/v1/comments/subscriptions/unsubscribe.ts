import type { APIRoute } from "astro";

import { handleSubscriptionLinkAction } from "../../../../../modules/comments/application/reply-subscription-link-route";
import { endReplySubscription } from "../../../../../modules/comments/application/reply-subscription";

/**
 * `POST /api/v1/comments/subscriptions/unsubscribe` (Issue #2592) — anonymous.
 * Ends the subscription of the token and removes its address.
 */
export const POST: APIRoute = (context) =>
  handleSubscriptionLinkAction(context, {
    name: "unsubscribe",
    message: "If that link was valid, no more mail goes out for it.",
    requiresModule: false,
    apply: endReplySubscription
  });
