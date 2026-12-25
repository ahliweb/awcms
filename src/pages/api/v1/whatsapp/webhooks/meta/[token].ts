import type { APIRoute } from "astro";

import { fail } from "../../../../../../modules/_shared/api-response";
import {
  parseChannelCallbackToken,
  type ParsedChannelCallbackToken
} from "../../../../../../modules/_shared/channel-webhook-token";
import type { VerifyMetaWebhookRefusal } from "../../../../../../modules/_shared/ports/channel-account-port";
import { getDatabaseClient } from "../../../../../../lib/database/client";
import { DatabaseBusyError } from "../../../../../../lib/database/tenant-context";
import { log } from "../../../../../../lib/logging/logger";
import {
  BODY_SIZE_TIER_BYTES,
  bodyTooLargeResponse,
  openStagedBody,
  type StagedBody
} from "../../../../../../lib/security/request-body-limit";
import {
  checkSharedRateLimit,
  rateLimitKeyForIp,
  refundSharedRateLimit,
  resolveClientIp
} from "../../../../../../lib/security/rate-limit";
import {
  handleMetaHandshake,
  handleMetaWebhook,
  refuseMetaWebhookToken
} from "../../../../../../modules/whatsapp-delivery/application/whatsapp-meta-webhook";
import { requireExtensionPointModules } from "../../../../../../modules/_shared/extension-point-source";
import {
  declaredWhatsappInboundHandlers,
  WhatsappInboundHandlerError
} from "../../../../../../modules/whatsapp-delivery/application/whatsapp-inbound-handlers";
import { isWhatsappEnabled } from "../../../../../../modules/whatsapp-delivery/domain/whatsapp-config";
import { WHATSAPP_MODULE_KEY } from "../../../../../../modules/whatsapp-delivery/domain/whatsapp-events";
import { parseRecipientHashKeys } from "../../../../../../modules/whatsapp-delivery/domain/whatsapp-recipient";
import { loadChannelWebhookVerifier } from "../../../../../../modules/whatsapp-delivery/infrastructure/channel-webhook-verifier-loader";

/**
 * `GET` and `POST /api/v1/whatsapp/webhooks/meta/{token}` (Issue #1143,
 * ADR-0148 I9) — Meta Cloud API webhooks for ONE tenant-owned number.
 *
 * Public on purpose (no session; declared in `SESSION_FREE_BODY_ENDPOINTS`).
 * Authentication is two facts, both required, both compared in constant time:
 * the opaque per-account callback TOKEN in the path (256 random bits, only its
 * hash stored) and Meta's `X-Hub-Signature-256` HMAC of the exact body under
 * that number's app secret. Tenant and account come from the token, never
 * from the payload.
 *
 * Order (the contract):
 *
 * 1. **Off means 404.** Without `WHATSAPP_ENABLED=true` the route does not
 *    exist (nothing read, nothing compared).
 * 2. **Two buckets BEFORE any database work.** A per-ADDRESS bucket of
 *    unverified requests (refunded once the token matched: a verified request,
 *    or a refusal that is the token's own tenant's, which goes to that tenant's
 *    denial bucket instead; #1267 audit M1), which a caller
 *    cannot dodge by choosing tenant uuids (security review M-2); then a
 *    per-(tenant, address) attempt bucket, so one tenant's genuine volume never
 *    spends another tenant's allowance. Over either: `429` with `retry-after` —
 *    Meta retries a non-200, so a status or an inbound message is DELAYED,
 *    never dropped.
 * 3. **The body**, in two stages (Issue #2323), read as the raw bytes Meta
 *    signed. Anybody gets `128 KiB` of it read. Meta sends up to 3 MB, but the
 *    rest is read only for a token that names a live, signed subscription, and
 *    only while that tenant has large bodies left this minute. The whole body
 *    has to arrive within 30 seconds (`408`). An answer given before it has
 *    arrived closes the connection.
 * 4. **Verification** in the token's tenant transaction. Every refusal (bad
 *    token, unknown or revoked subscription, number without a live WABA,
 *    missing app secret, wrong or missing signature) is the same `401`, and is
 *    counted against a smaller per-(tenant, address) denial bucket (`429` when
 *    exhausted).
 * 5. **Processing**, same transaction: read within the binding, dedupe by body
 *    hash, reconcile forward-only, hand the messages to the modules that
 *    declared a handler. ALL of it, or nothing: Meta never repeats
 *    what was answered `200`, so a webhook with more updates than one
 *    transaction applies is refused whole (`413`). Answered `200` with `{}`
 *    (Meta needs no body); a server fault is `503` so Meta retries.
 *
 * `GET` is Meta's subscription handshake: `hub.mode=subscribe`,
 * `hub.verify_token` (which must equal the callback token itself) and
 * `hub.challenge` (echoed as plain text). Anything else is `403`.
 */
const ATTEMPTS_PER_MINUTE = 1200;
const DENIALS_PER_MINUTE = 30;
const SIGNATURE_HEADER = "x-hub-signature-256";
const CHALLENGE = /^[A-Za-z0-9._-]{1,256}$/;

const refuse = (
  status: number,
  code: string,
  message: string,
  headers?: Record<string, string>
): Response => fail(status, code, message, {}, undefined, headers);

const okEmpty = (): Response =>
  new Response("{}", {
    status: 200,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store"
    }
  });

function bucketTenant(token: { tenantId: string } | null): string {
  return token ? token.tenantId : "malformed";
}

/**
 * #1298 L6: the per-(tenant, address) attempt bucket is charged BEFORE any
 * verification (so it throttles an unverified flood), and handed back once the
 * request turned out to be a verified, NEW delivery. Without the refund a
 * tenant whose number genuinely receives more than 1200 signed events a minute
 * from Meta's address was answered `429` and its deliveries delayed by its own
 * volume. A refusal, a malformed body and a verified DUPLICATE (a replay or a
 * provider retry, which still costs a transaction) keep their charge, so none
 * of them can be turned into free work; and a request that never verified can
 * never earn a refund.
 */
const ATTEMPT_BUCKET = {
  maxAttempts: ATTEMPTS_PER_MINUTE,
  windowMs: 60_000
} as const;
const attemptBucketKey = (tenant: string, client: string) =>
  `whatsapp-meta-webhook:${tenant}:${client}`;

async function attemptAllowed(
  tenant: string,
  client: string,
  chargedAt: number
): Promise<{ allowed: true } | { allowed: false; retryAfterSec: number }> {
  const limit = await checkSharedRateLimit(
    attemptBucketKey(tenant, client),
    ATTEMPT_BUCKET,
    chargedAt
  );

  return limit.allowed
    ? { allowed: true }
    : { allowed: false, retryAfterSec: limit.retryAfterSec };
}

async function denied(tenant: string, client: string): Promise<Response> {
  const throttle = await checkSharedRateLimit(
    `whatsapp-meta-webhook-denied:${tenant}:${client}`,
    { maxAttempts: DENIALS_PER_MINUTE, windowMs: 60_000 }
  );

  return throttle.allowed
    ? refuse(401, "UNAUTHORIZED", "Unauthorized.")
    : refuse(429, "RATE_LIMITED", "Too many requests.", {
        "retry-after": String(throttle.retryAfterSec)
      });
}

/**
 * Security review M-2: the per-(tenant, address) buckets are keyed by a tenant
 * the CALLER chooses (it is in the token), so 300 random tenant uuids from one
 * address were 300 fresh buckets, 300 x `401`, no `429`, and a database
 * transaction each. This bucket is keyed by the ADDRESS ALONE and is charged
 * BEFORE the transaction; a request that then verifies gets its unit back, so
 * only refusals (and requests in flight) spend it. Exhausted: `429` with no
 * database work. A burst of genuine deliveries from one Meta address larger
 * than this, all in flight at once, can see a transient `429`; Meta retries it.
 */
const IP_PENDING_PER_MINUTE = 120;
const IP_BUCKET = {
  maxAttempts: IP_PENDING_PER_MINUTE,
  windowMs: 60_000
} as const;
const ipBucketKey = (client: string) =>
  `whatsapp-meta-webhook-unverified:${client}`;

/**
 * This bucket is the only brake on unverified traffic before it reaches a
 * tenant transaction, so a Redis outage counts it in-process (per instance)
 * instead of failing open (ADR-0186 section 6). The refund passes the same
 * option so a verified delivery still earns its unit back from the local
 * counter.
 */
const UNVERIFIED_BUCKET_DEPS = { onBackendError: "local" as const };

/** Meta's documented maximum of a webhook ("up to 3 MB"), read as 3 MiB. */
const LARGE_BODY_BYTES = 3 * 1024 * 1024;

/** For the whole body, small or large. A sender who is slow on purpose would otherwise decide how long it stays in memory. */
const BODY_DEADLINE_MS = 30_000;

/**
 * Bodies above the first stage, charged when the token is good and BEFORE the
 * rest is read, and handed back once the webhook turned out to be verified and
 * new. The token is not as secret as the app secret: it stands in the callback
 * URL, which a proxy may log. Counted per TENANT and not per address, so that
 * whoever learned one token cannot fill the server's memory from many
 * addresses. The price: they can use the allowance up, and then this tenant's
 * large webhooks are delayed until its callback URL is rotated (the log says
 * `TOO_MANY_LARGE_BODIES`). Small webhooks and other tenants go on.
 *
 * It counts per minute, not at once: across the edge of a minute 60 bodies can
 * be on their way. A webhook answered `503` keeps its charge too, or the
 * holder of a token could have any number of bodies read while no slot is free.
 */
const LARGE_BUCKET = { maxAttempts: 30, windowMs: 60_000 } as const;
const largeBucketKey = (tenant: string) =>
  `whatsapp-meta-webhook-large:${tenant}`;

/**
 * Refusals that come AFTER the callback token matched its stored hash (the
 * verifier checks the token first). Only `DISABLED` and `TOKEN_INVALID` are
 * requests whose token proved nothing; they keep spending the address bucket,
 * so random or guessed tokens are still throttled by address (M-2).
 */
const TOKEN_MATCHED_REFUSALS: ReadonlySet<VerifyMetaWebhookRefusal> = new Set([
  "SUBSCRIPTION_INACTIVE",
  "BINDING_INVALID",
  "SECRET_UNAVAILABLE",
  "SIGNATURE_INVALID"
]);

export const POST: APIRoute = async ({ request, params, clientAddress }) => {
  if (!isWhatsappEnabled()) return refuse(404, "NOT_FOUND", "Not found.");

  const body = openStagedBody(request, BODY_DEADLINE_MS);
  const response = await receive(
    body,
    request.headers.get(SIGNATURE_HEADER),
    rateLimitKeyForIp(resolveClientIp(request, clientAddress)),
    parseChannelCallbackToken(params.token)
  );

  if (await body.discard()) response.headers.set("connection", "close");

  return response;
};

async function receive(
  body: StagedBody,
  signatureHeader: string | null,
  client: string,
  token: ParsedChannelCallbackToken | null
): Promise<Response> {
  const tenant = bucketTenant(token);
  // The charge instant: a refund must land in the window it was charged in.
  const chargedAt = Date.now();
  const ipGate = await checkSharedRateLimit(
    ipBucketKey(client),
    IP_BUCKET,
    chargedAt,
    UNVERIFIED_BUCKET_DEPS
  );

  if (!ipGate.allowed) {
    return refuse(429, "RATE_LIMITED", "Too many requests.", {
      "retry-after": String(ipGate.retryAfterSec)
    });
  }

  const attempt = await attemptAllowed(tenant, client, chargedAt);

  if (!attempt.allowed) {
    return refuse(429, "RATE_LIMITED", "Too many requests.", {
      "retry-after": String(attempt.retryAfterSec)
    });
  }

  let addressCharged = true;
  const refundAddress = async () => {
    if (!addressCharged) return;

    addressCharged = false;
    await refundSharedRateLimit(
      ipBucketKey(client),
      IP_BUCKET,
      chargedAt,
      UNVERIFIED_BUCKET_DEPS
    );
  };
  const logRefusal = (reason: string, fields: Record<string, unknown> = {}) =>
    log("warning", "whatsapp.meta_webhook.refused", {
      moduleKey: WHATSAPP_MODULE_KEY,
      reason,
      ...fields
    });
  const refuseUnverified = async (reason: VerifyMetaWebhookRefusal) => {
    const tokenMatched = TOKEN_MATCHED_REFUSALS.has(reason);

    logRefusal(reason, tokenMatched ? named : {});

    // #1267 audit M1: once the TOKEN matched, the refusal is that tenant's own
    // (a wrong or stale app secret, a revoked subscription, a broken binding).
    // Charging it to the address bucket let one misconfigured tenant 429 every
    // other tenant's genuine deliveries from the same Meta address; it is
    // charged to the tenant's own denial bucket instead.
    if (tokenMatched) await refundAddress();

    return denied(tenant, client);
  };

  if (!token) return denied(tenant, client);

  // Which callback URL a log line is about. Written only once the token
  // matched: until then the caller chose these ids.
  const named = {
    tenantId: token.tenantId,
    subscriptionId: token.subscriptionId
  };
  const ring = parseRecipientHashKeys();

  if (!ring.ok) {
    // Fail closed: without the ring no window or recipient check can be made.
    log("error", "whatsapp.meta_webhook.hash_keys_unavailable", {
      moduleKey: WHATSAPP_MODULE_KEY
    });

    return refuse(503, "SERVICE_UNAVAILABLE", "Try again later.", {
      "retry-after": "60"
    });
  }

  try {
    const verifier = await loadChannelWebhookVerifier();
    const sql = getDatabaseClient();
    let read = await body.readWithin(BODY_SIZE_TIER_BYTES.default);
    let largeChargedAt: number | null = null;

    if (read.outcome === "over-limit") {
      const refusal = await refuseMetaWebhookToken(sql, token, verifier);

      if (refusal) return refuseUnverified(refusal);

      // The token matched, so from here on a refusal is this tenant's own.
      await refundAddress();
      largeChargedAt = Date.now();

      const large = await checkSharedRateLimit(
        largeBucketKey(tenant),
        LARGE_BUCKET,
        largeChargedAt,
        UNVERIFIED_BUCKET_DEPS
      );

      if (!large.allowed) {
        logRefusal("TOO_MANY_LARGE_BODIES", named);

        return refuse(429, "RATE_LIMITED", "Too many requests.", {
          "retry-after": String(large.retryAfterSec)
        });
      }

      read = await body.readWithin(LARGE_BODY_BYTES);
    }

    if (read.outcome === "over-limit") {
      logRefusal("BODY_TOO_LARGE", named);

      return bodyTooLargeResponse(LARGE_BODY_BYTES);
    }

    if (read.outcome === "incomplete") {
      logRefusal("BODY_INCOMPLETE", largeChargedAt === null ? {} : named);

      return refuse(408, "REQUEST_TIMEOUT", "The body did not arrive in time.");
    }

    const outcome = await handleMetaWebhook(
      sql,
      token,
      { rawBody: read.bytes, signatureHeader },
      {
        verifier,
        ring,
        inboundHandlers: declaredWhatsappInboundHandlers(
          requireExtensionPointModules("The Meta webhook")
        )
      }
    );

    if (outcome.kind === "refused") return refuseUnverified(outcome.reason);

    // Verified: this request does not count against the address's
    // unverified allowance (M-2).
    await refundAddress();

    if (outcome.kind === "too-many-updates") {
      // Meta signed it and will repeat it, but it can never be applied.
      log("error", "whatsapp.meta_webhook.too_many_updates", {
        moduleKey: WHATSAPP_MODULE_KEY,
        ...named,
        updates: outcome.updates
      });

      return refuse(413, "PAYLOAD_TOO_LARGE", "Too many updates.");
    }

    // #1298 L6: nor, when it was new work, against the tenant's own volume.
    if (!outcome.result.duplicate && !outcome.result.malformed) {
      await refundSharedRateLimit(
        attemptBucketKey(token.tenantId, client),
        ATTEMPT_BUCKET,
        chargedAt
      );

      if (largeChargedAt !== null) {
        await refundSharedRateLimit(
          largeBucketKey(tenant),
          LARGE_BUCKET,
          largeChargedAt,
          UNVERIFIED_BUCKET_DEPS
        );
      }
    }

    log(
      // Meta got a success and repeats neither: somebody has to see it here.
      outcome.result.malformed || outcome.result.unreadableSenders > 0
        ? "warning"
        : "info",
      "whatsapp.meta_webhook.accepted",
      {
        moduleKey: WHATSAPP_MODULE_KEY,
        ...named,
        duplicate: outcome.result.duplicate,
        malformed: outcome.result.malformed,
        statusesApplied: outcome.result.statusesApplied,
        statusesUnmatched: outcome.result.statusesUnmatched,
        windowsOpened: outcome.result.windowsOpened,
        templatesUpdated: outcome.result.templatesUpdated,
        signalsUpdated: outcome.result.signalsUpdated,
        bindingMismatches: outcome.result.bindingMismatches,
        ignored: outcome.result.ignored,
        unreadableSenders: outcome.result.unreadableSenders,
        handlersRun: outcome.result.handlersRun,
        handlersSkipped: outcome.result.handlersSkipped
      }
    );

    return okEmpty();
  } catch (error) {
    // No slot was free: no fault of this route, and already in the log as
    // `database.pool.*`.
    if (error instanceof DatabaseBusyError) {
      return refuse(503, "SERVICE_UNAVAILABLE", "Try again later.", {
        "retry-after": String(error.retryAfterSeconds)
      });
    }

    // A module of the app could not take the messages. Nothing was kept.
    if (error instanceof WhatsappInboundHandlerError) {
      // Handlers run only after the signature held. One tenant's broken module
      // must not use up the allowance of an address that sends for all.
      await refundAddress();
      log("error", "whatsapp.meta_webhook.handler_failed", {
        moduleKey: WHATSAPP_MODULE_KEY,
        ...named,
        handler: error.handlerKey,
        error: error.errorName,
        sqlState: error.sqlState
      });

      return refuse(503, "SERVICE_UNAVAILABLE", "Try again later.", {
        "retry-after": "5"
      });
    }

    // Name only: an error message could carry a value from the request.
    log("error", "whatsapp.meta_webhook.failed", {
      moduleKey: WHATSAPP_MODULE_KEY,
      error: error instanceof Error ? error.name : "unknown"
    });

    return refuse(503, "SERVICE_UNAVAILABLE", "Try again later.", {
      "retry-after": "5"
    });
  }
}

export const GET: APIRoute = async ({
  request,
  params,
  clientAddress,
  url
}) => {
  if (!isWhatsappEnabled()) return refuse(404, "NOT_FOUND", "Not found.");

  const client = rateLimitKeyForIp(resolveClientIp(request, clientAddress));
  const token = parseChannelCallbackToken(params.token);
  const tenant = bucketTenant(token);
  // The charge instant: a refund must land in the window it was charged in.
  const chargedAt = Date.now();
  const ipGate = await checkSharedRateLimit(
    ipBucketKey(client),
    IP_BUCKET,
    chargedAt,
    UNVERIFIED_BUCKET_DEPS
  );

  if (!ipGate.allowed) {
    return refuse(429, "RATE_LIMITED", "Too many requests.", {
      "retry-after": String(ipGate.retryAfterSec)
    });
  }

  const attempt = await attemptAllowed(tenant, client, chargedAt);

  if (!attempt.allowed) {
    return refuse(429, "RATE_LIMITED", "Too many requests.", {
      "retry-after": String(attempt.retryAfterSec)
    });
  }

  const mode = url.searchParams.get("hub.mode");
  const challenge = url.searchParams.get("hub.challenge");
  const verifyToken = url.searchParams.get("hub.verify_token");

  if (
    !token ||
    mode !== "subscribe" ||
    challenge === null ||
    !CHALLENGE.test(challenge)
  ) {
    return refuse(403, "FORBIDDEN", "Forbidden.");
  }

  try {
    const verifier = await loadChannelWebhookVerifier();
    const accepted = await handleMetaHandshake(
      getDatabaseClient(),
      token,
      verifyToken,
      verifier
    );

    if (!accepted) {
      await denied(tenant, client);

      return refuse(403, "FORBIDDEN", "Forbidden.");
    }

    await refundSharedRateLimit(
      ipBucketKey(client),
      IP_BUCKET,
      chargedAt,
      UNVERIFIED_BUCKET_DEPS
    );

    return new Response(challenge, {
      status: 200,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store"
      }
    });
  } catch (error) {
    log("error", "whatsapp.meta_webhook.handshake_failed", {
      moduleKey: WHATSAPP_MODULE_KEY,
      error: error instanceof Error ? error.name : "unknown"
    });

    return refuse(503, "SERVICE_UNAVAILABLE", "Try again later.", {
      "retry-after": "5"
    });
  }
};
