/**
 * The Instagram Professional publishing connector (Issue #1147, ADR-0157
 * section 3, ADR-0148 capability C3): publish ONE image to ONE Professional
 * account with that account's own Instagram User access token, through the
 * dispatcher's `ssrfSafeFetch` client.
 *
 * ## Off by default, and not production-ready
 *
 * Composed only when the `SOCIAL_PUBLISHING_INSTAGRAM_ENABLED` switch is exactly true AND the
 * deployment is explicitly non-production (the Q10 gate of ADR-0174: Meta app
 * review and business verification are a hard gate, `isExplicitlyNonProduction`).
 * It is exercised against a fake Graph in tests; no real account was ever used.
 *
 * ## What it calls (verified against developers.facebook.com on 2026-12-09)
 *
 * Host `graph.instagram.com`, version `v27.0` (the examples of the Instagram
 * Login documentation), the token as `Authorization: Bearer`, JSON bodies:
 *
 * 1. `GET /me?fields=user_id,account_type`: the identity of the token. Its
 *    `user_id` MUST equal the account's external id and `account_type` must be
 *    `Business` or `Media_Creator`; otherwise `needs_reauth` (the wrong
 *    Instagram account, or not a Professional one). One cheap call per publish
 *    is what binds an account to its credential: the token exchange cannot
 *    (the connection has no subject id for a single-profile grant).
 * 2. `POST /{ig-id}/media` with `image_url` and `caption`: a media container.
 *    Instagram fetches the image itself ("must be on a public server"); JPEG
 *    is the only documented format.
 * 3. `GET /{container-id}?fields=status_code`: `FINISHED` (ready), `IN_PROGRESS`,
 *    `ERROR`, `EXPIRED`, `PUBLISHED`.
 * 4. `POST /{ig-id}/media_publish` with `creation_id`: answers `{"id": media id}`.
 *
 * ## Time: one call, 20 seconds
 *
 * The dispatcher bounds a whole `publish` to `PROVIDER_CALL_TIMEOUT_MS` (20 s)
 * and treats a timeout as UNKNOWN. The documentation recommends polling a
 * container once a minute for up to five minutes, which does not fit. So the
 * adapter stops preparing at {@link INSTAGRAM_PREPARE_BUDGET_MS} (12 s) and, when
 * the container is not `FINISHED`, answers `retryable` (`IG_CONTAINER_NOT_READY`):
 * nothing was published, and the next attempt makes a new container (an unused
 * one expires after 24 h). A two-phase job that keeps the container id across
 * attempts is the follow-up for slow media.
 *
 * ## Outcomes
 *
 * Only step 4 can publish. A failure or a lost answer of steps 1 to 3 is
 * therefore `retryable` (nothing is public); of step 4 it is `unknown`: the
 * post may exist, and the API documents no idempotency key
 * (`supportsIdempotencyKey: false`), so the job goes to `needs_reconciliation`
 * and waits for an operator (ADR-0157 section 6, M-1). One caveat that is the
 * dispatcher's, not this file's: it reads ANY lost HTTP answer (a transport
 * failure after the request left) as unknown for every adapter, so a lost
 * answer at steps 1 to 3 also ends in `needs_reconciliation`. That is safe and
 * over-cautious; a provider-error answer (a 4xx or 5xx that arrived) keeps the
 * `retryable` classification below.
 *
 * | Graph answer                                                | Outcome                          |
 * | ----------------------------------------------------------- | -------------------------------- |
 * | `code` 190 or 102, or subcode 458/459/460/463/464/467/492    | `needs_reauth`                   |
 * | `code` 10 or 200-299                                        | `needs_reauth` (permission)      |
 * | `code` 4, 17, 32, 341, 613, 80001, 80002, or HTTP 429        | `rate_limited`                   |
 * | `code` 368                                                  | `rejected` (policy)              |
 * | `code` 100, other 4xx                                       | `rejected`                       |
 * | `code` 2 on 503 `is_transient`                              | `retryable`                      |
 * | `code` 1, 2, 5xx, lost answer                               | `retryable` before step 4, else `unknown` |
 * | container `ERROR` or `EXPIRED`                              | `rejected` (`IG_MEDIA_REJECTED`) |
 *
 * ## What it never does
 *
 * Fetch the media itself, follow a redirect, call a host but the Instagram
 * Graph origin, or put the token, a Graph message or a body into a code, a log
 * line or an error: codes are this file's closed vocabulary. Comments,
 * messages, insights and webhooks are not in this slice.
 */
import type {
  SocialPublishAdapter,
  SocialPublishCapabilities,
  SocialPublishOutcome,
  SocialPublishRequest
} from "../domain/social-publish-adapter";
import { isSafeLinkUrl } from "../domain/social-publish-content";
import {
  parseGraphError,
  retryAfterFromUsageHeader
} from "./facebook-pages-adapter";
import {
  INSTAGRAM_ACCOUNT_ID,
  INSTAGRAM_GRAPH_API_VERSION,
  INSTAGRAM_GRAPH_ORIGIN,
  INSTAGRAM_MEDIA_ID,
  firstRecord,
  graphRequest,
  isProfessionalAccountType
} from "./instagram-graph";

/** JPEG only (the one documented format). Size and caption bounds are assumptions, see the README. */
export const INSTAGRAM_CAPABILITIES: SocialPublishCapabilities = {
  // Instagram has no text-only post: the image variant is the only one.
  variants: ["image"],
  // 2200 is the long-standing Instagram caption limit; the current Graph API
  // documentation states NO limit, so this is an ASSUMPTION kept conservative.
  maxCaptionLength: 2200,
  imageMimeTypes: ["image/jpeg"],
  // Not stated in the documentation either: an ASSUMED conservative ceiling.
  maxImageBytes: 8 * 1024 * 1024
};

export const INSTAGRAM_ERROR_CODES = [
  "IG_TOKEN_INVALID",
  "IG_PERMISSION_DENIED",
  "IG_RATE_LIMITED",
  "IG_TEMPORARY_OUTAGE",
  "IG_POLICY_BLOCK",
  "IG_INVALID_PARAMETER",
  "IG_MEDIA_REJECTED",
  "IG_REQUEST_REJECTED",
  "IG_UPSTREAM_UNKNOWN",
  "IG_RESPONSE_UNREADABLE",
  "IG_NETWORK_NOT_SENT",
  "IG_ANSWER_LOST",
  "IG_ACCOUNT_ID_INVALID",
  "IG_MEDIA_INVALID",
  "IG_VARIANT_UNSUPPORTED",
  "IG_ACCOUNT_MISMATCH",
  "IG_ACCOUNT_NOT_PROFESSIONAL",
  "IG_CONTAINER_NOT_READY"
] as const;

export type InstagramErrorCode = (typeof INSTAGRAM_ERROR_CODES)[number];

/** How long the adapter may spend before `media_publish` (the call is 20 s in all). */
export const INSTAGRAM_PREPARE_BUDGET_MS = 12_000;

/**
 * What is left of the dispatcher's call bound for `media_publish` itself and
 * its answer once preparing stops. `tests/social-publishing-instagram.test.ts`
 * holds `INSTAGRAM_PREPARE_BUDGET_MS + INSTAGRAM_PUBLISH_RESERVE_MS` inside
 * `PROVIDER_CALL_TIMEOUT_MS`: a budget that eats the reserve would make the
 * dispatcher time out a call whose `media_publish` may already have run.
 */
export const INSTAGRAM_PUBLISH_RESERVE_MS = 6_000;

const REAUTH_SUBCODES = new Set([458, 459, 460, 463, 464, 467, 492]);
const THROTTLE_CODES = new Set([4, 17, 32, 341, 613, 80001, 80002]);

type Stage = "identity" | "container" | "status" | "publish";

/**
 * Before `media_publish` nothing is public, so an ambiguous answer is safe to
 * retry; at `media_publish` it is UNKNOWN (never a blind retry).
 */
function ambiguous(
  stage: Stage,
  code: InstagramErrorCode
): SocialPublishOutcome {
  return stage === "publish"
    ? { outcome: "unknown", errorCode: code }
    : { outcome: "retryable", errorCode: code };
}

/** Turns one NON-2xx Graph answer into an outcome. Pure. */
export function classifyInstagramError(
  stage: Stage,
  status: number,
  body: unknown,
  usageHeader: string | null
): SocialPublishOutcome {
  const graph = parseGraphError(body);

  if (graph === null) {
    if (status === 429) {
      return { outcome: "rate_limited", errorCode: "IG_RATE_LIMITED" };
    }

    // No Graph envelope: a 5xx from a gateway says nothing about what happened.
    return status >= 500
      ? ambiguous(stage, "IG_UPSTREAM_UNKNOWN")
      : { outcome: "rejected", errorCode: "IG_REQUEST_REJECTED" };
  }

  const { code, subcode } = graph;

  if (
    code === 190 ||
    code === 102 ||
    (subcode !== null && REAUTH_SUBCODES.has(subcode))
  ) {
    return { outcome: "needs_reauth", errorCode: "IG_TOKEN_INVALID" };
  }

  if (code === 10 || (code !== null && code >= 200 && code <= 299)) {
    return { outcome: "needs_reauth", errorCode: "IG_PERMISSION_DENIED" };
  }

  if ((code !== null && THROTTLE_CODES.has(code)) || status === 429) {
    const retryAfterSeconds = retryAfterFromUsageHeader(usageHeader);

    return retryAfterSeconds === undefined
      ? { outcome: "rate_limited", errorCode: "IG_RATE_LIMITED" }
      : {
          outcome: "rate_limited",
          errorCode: "IG_RATE_LIMITED",
          retryAfterSeconds
        };
  }

  if (code === 2) {
    return status === 503 && graph.transient
      ? { outcome: "retryable", errorCode: "IG_TEMPORARY_OUTAGE" }
      : ambiguous(stage, "IG_TEMPORARY_OUTAGE");
  }

  if (code === 368) {
    return { outcome: "rejected", errorCode: "IG_POLICY_BLOCK" };
  }

  if (code === 100) {
    return { outcome: "rejected", errorCode: "IG_INVALID_PARAMETER" };
  }

  if (code === 1 || status >= 500) {
    return ambiguous(stage, "IG_UPSTREAM_UNKNOWN");
  }

  return { outcome: "rejected", errorCode: "IG_REQUEST_REJECTED" };
}

export type InstagramPublishingAdapterOptions = {
  /** Tests only: another Graph origin (still behind the SSRF guard). */
  graphOrigin?: string;
  /** Tests only: the wait between two container status checks. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Tests only: the clock of the preparation budget. */
  now?: () => number;
  /** Tests only: a shorter or longer preparation budget. */
  prepareBudgetMs?: number;
};

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();

    const timer = setTimeout(resolve, ms);

    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
  });
}

function userIdOf(record: Record<string, unknown>): string | null {
  const value = record.user_id;

  if (typeof value === "string") return value;

  return typeof value === "number" && Number.isSafeInteger(value)
    ? String(value)
    : null;
}

export function createInstagramPublishingAdapter(
  options: InstagramPublishingAdapterOptions = {}
): SocialPublishAdapter {
  const base = `${options.graphOrigin ?? INSTAGRAM_GRAPH_ORIGIN}/${INSTAGRAM_GRAPH_API_VERSION}`;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const budget = options.prepareBudgetMs ?? INSTAGRAM_PREPARE_BUDGET_MS;

  return {
    provider: "instagram",
    capabilities: INSTAGRAM_CAPABILITIES,
    errorCodes: INSTAGRAM_ERROR_CODES,
    supportsIdempotencyKey: false,
    externalPostIdPattern: INSTAGRAM_MEDIA_ID,
    // The publish answer carries a media id and no permalink; a permalink would
    // need one more call. No URL is stored (an empty list).
    postUrlHosts: [],

    async publish(
      request: SocialPublishRequest
    ): Promise<SocialPublishOutcome> {
      // The id comes from the account record; it is still checked, because it
      // becomes a URL path segment.
      if (!INSTAGRAM_ACCOUNT_ID.test(request.externalId)) {
        return { outcome: "rejected", errorCode: "IG_ACCOUNT_ID_INVALID" };
      }

      const { content } = request;

      if (content.variant !== "image" || content.media === null) {
        return { outcome: "rejected", errorCode: "IG_VARIANT_UNSUPPORTED" };
      }

      const media = content.media;

      // Re-checked although enqueue checked it: the snapshot is what Instagram
      // will fetch, so only a plain https URL of an accepted type and size is
      // ever handed over.
      if (
        !isSafeLinkUrl(media.publicUrl) ||
        !INSTAGRAM_CAPABILITIES.imageMimeTypes.includes(media.mimeType) ||
        !Number.isInteger(media.sizeBytes) ||
        media.sizeBytes <= 0 ||
        media.sizeBytes > INSTAGRAM_CAPABILITIES.maxImageBytes
      ) {
        return { outcome: "rejected", errorCode: "IG_MEDIA_INVALID" };
      }

      const deadline = now() + budget;
      const token = request.credential;

      /** A transport failure or a non-2xx answer, as an outcome; `null` when the answer is 2xx. */
      const failure = (
        stage: Stage,
        answer: Awaited<ReturnType<typeof graphRequest>>
      ): SocialPublishOutcome | null => {
        if (answer.kind === "not_sent") {
          return { outcome: "retryable", errorCode: "IG_NETWORK_NOT_SENT" };
        }

        if (answer.kind === "lost") return ambiguous(stage, "IG_ANSWER_LOST");

        return answer.status >= 200 && answer.status < 300
          ? null
          : classifyInstagramError(
              stage,
              answer.status,
              answer.body,
              answer.usageHeader
            );
      };
      const unreadable = (stage: Stage): SocialPublishOutcome =>
        ambiguous(stage, "IG_RESPONSE_UNREADABLE");

      // 1. Whose token is this?
      const me = await graphRequest(
        request.http,
        `${base}/me?fields=user_id,account_type`,
        { method: "GET", token }
      );
      const meFailure = failure("identity", me);

      if (meFailure) return meFailure;

      const identity = me.kind === "answer" ? firstRecord(me.body) : null;
      const userId = identity === null ? null : userIdOf(identity);

      if (
        identity === null ||
        userId === null ||
        !INSTAGRAM_ACCOUNT_ID.test(userId) ||
        typeof identity.account_type !== "string"
      ) {
        return unreadable("identity");
      }

      if (userId !== request.externalId) {
        return { outcome: "needs_reauth", errorCode: "IG_ACCOUNT_MISMATCH" };
      }

      if (!isProfessionalAccountType(identity.account_type)) {
        return {
          outcome: "needs_reauth",
          errorCode: "IG_ACCOUNT_NOT_PROFESSIONAL"
        };
      }

      // 2. The media container. The link rides in the caption (Instagram has no
      // link field and does not make it clickable); enqueue counted it.
      const caption =
        content.linkUrl === null
          ? content.caption
          : `${content.caption}\n${content.linkUrl}`;
      const created = await graphRequest(
        request.http,
        `${base}/${request.externalId}/media`,
        {
          method: "POST",
          token,
          json: { image_url: media.publicUrl, caption }
        }
      );
      const createdFailure = failure("container", created);

      if (createdFailure) return createdFailure;

      const createdRecord =
        created.kind === "answer" ? firstRecord(created.body) : null;
      const containerId =
        createdRecord !== null && typeof createdRecord.id === "string"
          ? createdRecord.id
          : null;

      if (containerId === null || !INSTAGRAM_MEDIA_ID.test(containerId)) {
        return unreadable("container");
      }

      // 3. Wait for the container, inside the preparation budget.
      let delay = 1000;

      for (;;) {
        if (now() + delay >= deadline || request.signal.aborted) {
          return {
            outcome: "retryable",
            errorCode: "IG_CONTAINER_NOT_READY"
          };
        }

        await sleep(delay, request.signal);
        delay = Math.min(delay + 1000, 4000);

        const checked = await graphRequest(
          request.http,
          `${base}/${containerId}?fields=status_code`,
          { method: "GET", token }
        );
        const checkedFailure = failure("status", checked);

        if (checkedFailure) return checkedFailure;

        const record =
          checked.kind === "answer" ? firstRecord(checked.body) : null;
        const statusCode = record?.status_code;

        if (statusCode === "FINISHED") break;

        if (statusCode === "IN_PROGRESS") continue;

        if (statusCode === "ERROR" || statusCode === "EXPIRED") {
          return { outcome: "rejected", errorCode: "IG_MEDIA_REJECTED" };
        }

        // `PUBLISHED` here would mean something else published this container,
        // and anything else is not a documented value.
        return unreadable("status");
      }

      // 4. The only step that makes anything public.
      const published = await graphRequest(
        request.http,
        `${base}/${request.externalId}/media_publish`,
        { method: "POST", token, json: { creation_id: containerId } }
      );
      const publishedFailure = failure("publish", published);

      if (publishedFailure) return publishedFailure;

      const record =
        published.kind === "answer" ? firstRecord(published.body) : null;
      const mediaId =
        record !== null && typeof record.id === "string" ? record.id : null;

      if (mediaId !== null && INSTAGRAM_MEDIA_ID.test(mediaId)) {
        return { outcome: "published", externalPostId: mediaId };
      }

      // 2xx without an identifiable post: the post may exist.
      return unreadable("publish");
    }
  };
}

/** The process-wide instance the registry returns while the connector is switched on. */
export const instagramPublishingAdapter = createInstagramPublishingAdapter();
