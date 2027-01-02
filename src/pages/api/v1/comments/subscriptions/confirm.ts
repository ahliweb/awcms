import type { APIRoute } from "astro";

import { handleSubscriptionLinkAction } from "../../../../../modules/comments/application/reply-subscription-link-route";
import { confirmReplySubscription } from "../../../../../modules/comments/application/reply-subscription";

/**
 * `POST /api/v1/comments/subscriptions/confirm` (Issue #2592) — anonymous, the
 * second half of the double opt-in. The link in the confirmation mail opens a
 * page, and the button on that page posts here.
 */
export const POST: APIRoute = (context) =>
  handleSubscriptionLinkAction(context, {
    name: "confirm",
    message: "If that link was still valid, the subscription is now confirmed.",
    requiresModule: true,
    apply: confirmReplySubscription
  });
