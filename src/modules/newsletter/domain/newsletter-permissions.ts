/**
 * Permission key constants for `newsletter` (Issue #598, ADR-0103, `sql/139`).
 *
 * Three keys, all admin-only. The three PUBLIC endpoints — subscribe, confirm,
 * unsubscribe — are anonymous by design and check no permission at all: a reader
 * has no account, and PRD §30 forbids making them get one to stop receiving
 * mail. What bounds those endpoints is a per-IP rate limit and a neutral
 * response, not authorization.
 *
 * `read` and `configure` are separately grantable on `sql/058`'s reasoning:
 * seeing who subscribed is a different power from suppressing them. `delete`
 * (Issue #2449) is a third one: it cannot be undone.
 */
export const NEWSLETTER_MODULE_KEY = "newsletter";
export const NEWSLETTER_ACTIVITY_CODE = "subscribers";

export const NEWSLETTER_PERMISSIONS = {
  /** Read the subscriber list and its status counts. */
  read: "newsletter.subscribers.read",
  /** Suppress a subscriber. */
  configure: "newsletter.subscribers.configure",
  /** Remove an address for good. */
  delete: "newsletter.subscribers.delete"
} as const;
