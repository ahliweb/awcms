import type { APIRoute } from "astro";

import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../lib/security/request-body-limit";
import {
  checkSharedRateLimit,
  type RateLimitConfig
} from "../../../../../../lib/security/rate-limit";
import { log } from "../../../../../../lib/logging/logger";
import { MEDIA_PERMISSION_ACTIVITY_CODE } from "../../../../../../modules/media-library/domain/media-permissions";
import { isMediaObjectId } from "../../../../../../modules/media-library/domain/media-object-id";
import { boundPresignedDownloadTtlSeconds } from "../../../../../../modules/media-library/domain/media-r2-config";
import { resolveReadyPrivateMediaConfig } from "../../../../../../modules/media-library/domain/private-media-readiness";
import {
  recordDownloadUrlMint,
  resolvePrivateDownloadTarget
} from "../../../../../../modules/media-library/application/media-private-download";
import { createNewsMediaR2Client } from "../../../../../../modules/media-library/infrastructure/media-r2-client";

/**
 * `POST /api/v1/media/objects/{id}/download-url` (ADR-0186 section 6) — mint a
 * short-lived presigned GET for a PRIVATE media object.
 *
 * What the response is: a BEARER LINK. Whoever holds the string can read the
 * object until `expiresAt`, and it cannot be revoked. Everything below follows
 * from that.
 *
 * ## Order, and why the signature comes last
 *
 * 1. `defineTenantRoute` authorizes (`media_library.media.download`, default
 *    deny, ABAC, tenant context) — a refusal here is the ordinary 403 and touches
 *    nothing about the object.
 * 2. Rate limits, THEN the lookup (see "Rate limits").
 * 3. The handler records the audit row in the SAME transaction and returns.
 * 4. `withTenant` commits.
 * 5. ONLY THEN is the link signed (the request's `locals` carries what step 3
 *    decided).
 *
 * So a link with no audit row cannot exist; an audit row whose link was never
 * delivered (a failure after the commit) can, which is over-audit by design.
 * Signing is a local HMAC (no network), so ADR-0006 is not engaged; it still
 * happens outside the transaction for the reason `media-r2-client.ts` states.
 *
 * ## What is never persisted
 *
 * The URL, its signature, the object key and the filename are not written to the
 * audit row, the log, or the idempotency store. This endpoint takes NO
 * `Idempotency-Key` and saves no idempotency record: a replay mints a new
 * short-lived link and a new audit row, by design (ADR-0186 section 6).
 *
 * ## One answer for "no"
 *
 * An id that does not exist, belongs to another tenant, is soft-deleted, or is
 * a private object not yet `verified` all answer the same 404. A PUBLIC object
 * answers 409 `MEDIA_NOT_PRIVATE` (the caller already has its URL).
 *
 * ## Rate limits (owner decision 3)
 *
 * 30 mints a minute per principal and tenant, and 10 a minute per object. They
 * run AFTER authorization because the principal is only known then: a key built
 * before it would have to be a value the caller chose (the bearer string, the
 * IP header, the object id). They run BEFORE the lookup, so a refusal (429) is
 * identical for an id that exists and one that does not. The per-object key is
 * built from an id the caller chose, but only an authorized principal reaches it
 * and the per-principal limit bounds how many distinct ids one can touch, so the
 * limiter map cannot be grown from outside.
 *
 * `checkSharedRateLimit` is the repo's limiter: fixed window, Redis when
 * configured, in-process otherwise, and FAIL-OPEN when Redis is configured but
 * unreachable (ADR-0066). That is the opposite of this file's other defaults and
 * is stated here for the security review: the permission, the TTL ceiling and the
 * audit row are the controls that do not depend on Redis.
 */
const PRINCIPAL_LIMIT: RateLimitConfig = { maxAttempts: 30, windowMs: 60_000 };
const OBJECT_LIMIT: RateLimitConfig = { maxAttempts: 10, windowMs: 60_000 };

/**
 * Audit MEDIUM-2: when Redis is configured but unreachable, count IN-PROCESS
 * rather than allow. The shared limiter's default is fail-open (right for login,
 * ADR-0066); here the limiter is the only brake on minting bearer links, so an
 * attacker who can disturb Redis must not also lose it. Per instance, so with N
 * replicas the effective limit is N x until Redis is back; never "no limit".
 */
const LIMITER_DEPS = { onBackendError: "local" as const };

type Prepared = { requestedTtlSeconds: unknown };

/** What the handler decided inside the transaction and the wrapper signs after the commit. */
type MintPlan = {
  objectKey: string;
  mimeType: string;
  ttlSeconds: number;
  objectId: string;
  tenantId: string;
  correlationId: string | undefined;
};

/**
 * Carried on the REQUEST's `locals` under a symbol, never in module state: a
 * process-wide map would be shared mutable state between requests (and is what
 * `runtime:singletons:check` refuses), whereas `locals` lives and dies with the
 * one request that decided the plan.
 */
const MINT_PLAN = Symbol("media-download-url.mint-plan");

type LocalsWithPlan = Record<symbol, MintPlan | undefined>;

const NOT_FOUND_MESSAGE =
  "Media object not found, or not available for download.";

function rateLimited(retryAfterSec: number): Response {
  return fail(
    429,
    "RATE_LIMITED",
    "Too many download links requested. Try again shortly.",
    {},
    undefined,
    { "retry-after": String(retryAfterSec) }
  );
}

const route = defineTenantRoute<Prepared>({
  workClass: "interactive",
  prepare: async ({ request }) => {
    const bodyRead = await readJsonBody(request);

    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    if (bodyRead.malformed) {
      return fail(400, "VALIDATION_ERROR", "Request body must be valid JSON.");
    }

    // An empty body is legitimate: every field is optional.
    if (bodyRead.value === null) {
      return { requestedTtlSeconds: undefined };
    }

    const value = bodyRead.value;

    if (typeof value !== "object" || Array.isArray(value)) {
      return fail(
        400,
        "VALIDATION_ERROR",
        "Request body must be a JSON object."
      );
    }

    // Not validated further, on purpose: a missing, zero, negative or
    // non-integer `ttlSeconds` takes the default and an over-ceiling one is
    // lowered to it (boundPresignedDownloadTtlSeconds). Refusing would let a
    // client use the 400 to probe the limit.
    return {
      requestedTtlSeconds: (value as { ttlSeconds?: unknown }).ttlSeconds
    };
  },
  authorize: {
    moduleKey: "media_library",
    activityCode: MEDIA_PERMISSION_ACTIVITY_CODE,
    action: "download"
  },
  handler: async ({ tx, auth, prepared, params, tenantId, locals }) => {
    const objectId = params.id;

    if (!isMediaObjectId(objectId)) {
      return fail(400, "VALIDATION_ERROR", "Media object id must be a uuid.");
    }

    // Both come from the AUTHORIZED context, not from the request: the tenant
    // header is a value the caller chose (the shape of the #447 bypass that
    // `tests/auth-source-rate-limit.test.ts` forbids as a limiter key), whereas
    // `auth.context` is what the session resolved and the permission was granted
    // in.
    const principalId = auth.context.tenantUserId;
    const authenticatedTenantId = auth.context.tenantId;

    const principalLimit = await checkSharedRateLimit(
      `media-download-url:principal:${authenticatedTenantId}:${principalId}`,
      PRINCIPAL_LIMIT,
      Date.now(),
      LIMITER_DEPS
    );

    if (!principalLimit.allowed) {
      return rateLimited(principalLimit.retryAfterSec);
    }

    const objectLimit = await checkSharedRateLimit(
      `media-download-url:object:${authenticatedTenantId}:${objectId}`,
      OBJECT_LIMIT,
      Date.now(),
      LIMITER_DEPS
    );

    if (!objectLimit.allowed) {
      return rateLimited(objectLimit.retryAfterSec);
    }

    // Fail closed: no private bucket (or a half-configured / non-separate one)
    // means private media is UNAVAILABLE. The answer does not depend on the id,
    // so it is no oracle, and it never falls back to the public bucket.
    const ready = resolveReadyPrivateMediaConfig();

    if (!ready) {
      return fail(
        503,
        "MEDIA_PRIVATE_UNAVAILABLE",
        "Private media is not available on this deployment."
      );
    }

    const target = await resolvePrivateDownloadTarget(
      tx,
      tenantId,
      objectId,
      ready.config.bucket
    );

    if (target.kind === "not_private") {
      return fail(
        409,
        "MEDIA_NOT_PRIVATE",
        "Media object is public; use its public URL."
      );
    }

    if (target.kind === "not_found") {
      return fail(404, "RESOURCE_NOT_FOUND", NOT_FOUND_MESSAGE);
    }

    const { ttlSeconds, clamped } = boundPresignedDownloadTtlSeconds(
      prepared.requestedTtlSeconds,
      ready.ttl
    );

    // BEFORE the commit and before any signature exists.
    await recordDownloadUrlMint(tx, {
      tenantId,
      actorTenantUserId: principalId,
      objectId,
      ttlSeconds,
      clamped,
      // A machine credential can never reach this line today (`download` is in
      // neither of its action sets, so it is refused at the chokepoint). The
      // branch is kept as the audit record of a future widening (it would need
      // its own ADR, ADR-0049): the row must then say who minted, not "person".
      actorKind:
        auth.context.viaMachineCredential === true
          ? "machine_credential"
          : "person",
      correlationId: locals.correlationId
    });

    // No credential in the plan (audit LOW-3): `locals` outlives this handler, so
    // the key pair is resolved again by the wrapper, after the commit.
    (locals as unknown as LocalsWithPlan)[MINT_PLAN] = {
      objectKey: target.objectKey,
      mimeType: target.mimeType,
      ttlSeconds,
      objectId,
      tenantId,
      correlationId: locals.correlationId
    };

    // A placeholder: the wrapper replaces it once the transaction has committed.
    return ok({ status: "mint_pending" });
  }
});

function withNoStore(response: Response): Response {
  try {
    response.headers.set("cache-control", "no-store");
  } catch {
    // An immutable Response: leave it, the success path builds its own.
  }

  return response;
}

export const POST: APIRoute = async (context) => {
  const response = await route(context);
  const locals = context.locals as unknown as LocalsWithPlan;
  const plan = locals[MINT_PLAN];

  // A 200 only ever comes from the placeholder, and the placeholder is only
  // returned right after the plan is set. A 200 with no plan is a defect, never a
  // success to hand to a caller: refuse it (audit LOW-4).
  if (response.status === 200 && !plan) {
    log("error", "media-library.download_url.plan_missing", {
      moduleKey: "media_library"
    });

    return withNoStore(
      fail(500, "INTERNAL_ERROR", "A download link could not be produced.")
    );
  }

  // Any other answer (a refusal, a 429) leaves no plan behind.
  if (!plan || response.status !== 200) {
    return withNoStore(response);
  }

  locals[MINT_PLAN] = undefined;

  // The transaction has committed (so has the audit row). Sign now, with the
  // private key pair resolved HERE and never carried across the commit.
  const ready = resolveReadyPrivateMediaConfig();

  if (!ready) {
    // The deployment changed between the handler and now (an operator edit);
    // the audit row stays (over-audit), no link is minted.
    return withNoStore(
      fail(
        503,
        "MEDIA_PRIVATE_UNAVAILABLE",
        "Private media is not available on this deployment."
      )
    );
  }

  try {
    const client = createNewsMediaR2Client({
      accountId: ready.config.accountId,
      accessKeyId: ready.config.accessKeyId,
      secretAccessKey: ready.config.secretAccessKey,
      bucket: ready.config.bucket
    });

    const signedAt = Date.now();
    const url = client.presignDownloadUrl({
      objectKey: plan.objectKey,
      mimeType: plan.mimeType,
      ttlSeconds: plan.ttlSeconds
    });

    // The URL is returned and nowhere else: not logged, not audited, not stored.
    log("info", "media-library.download_url.minted", {
      correlationId: plan.correlationId,
      tenantId: plan.tenantId,
      moduleKey: "media_library",
      objectId: plan.objectId,
      ttlSeconds: plan.ttlSeconds
    });

    return ok(
      {
        url,
        expiresAt: new Date(signedAt + plan.ttlSeconds * 1000).toISOString(),
        ttlSeconds: plan.ttlSeconds
      },
      {},
      { "cache-control": "no-store" }
    );
  } catch {
    // The message is dropped on purpose: nothing here may carry the URL or a key.
    log("error", "media-library.download_url.sign_failed", {
      correlationId: plan.correlationId,
      tenantId: plan.tenantId,
      moduleKey: "media_library",
      objectId: plan.objectId
    });

    return withNoStore(
      fail(
        502,
        "PROVIDER_ERROR",
        "A download link could not be produced for this object."
      )
    );
  }
};
