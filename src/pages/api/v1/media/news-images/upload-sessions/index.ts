import type { APIRoute } from "astro";

import { fail, ok } from "../../../../../../modules/_shared/api-response";
import { defineTenantRoute } from "../../../../../../modules/_shared/tenant-route";
import {
  bodyTooLargeResponse,
  readJsonBody
} from "../../../../../../lib/security/request-body-limit";
import {
  resolveNewsMediaR2Config,
  findMissingNewsMediaR2Vars
} from "../../../../../../modules/media-library/domain/media-r2-config";
import {
  validateCreateNewsMediaUploadSessionInput,
  type CreateNewsMediaUploadSessionInput
} from "../../../../../../modules/media-library/domain/media-upload-session-validation";
import { resolveReadyPrivateMediaConfig } from "../../../../../../modules/media-library/domain/private-media-readiness";
import {
  createPendingNewsMediaObject,
  type NewsMediaVisibility
} from "../../../../../../modules/media-library/application/media-object-directory";
import { createNewsMediaR2Client } from "../../../../../../modules/media-library/infrastructure/media-r2-client";

const CREATE_GUARD = {
  moduleKey: "media_library",
  activityCode: "media",
  action: "create" as const
};

/**
 * The body's outcome, carried past the authorization gate.
 *
 * A discriminated union rather than a `Response | null` beside a
 * `Input | null`: those two nullables are correlated, and only the union lets
 * the compiler know it — otherwise the code below reads `input!`, which is an
 * assertion where a proof is available.
 */
type HeldBody =
  | { kind: "refusal"; response: Response }
  | { kind: "input"; value: CreateNewsMediaUploadSessionInput };

/** What the wrapper needs to sign, once the row is committed. No credential. */
type PresignPlan = {
  objectId: string;
  objectKey: string;
  mimeType: string;
  visibility: NewsMediaVisibility;
  createdAt: Date;
};

/** Carried on the request's `locals` under a symbol, never in module state. */
const PRESIGN_PLAN = Symbol("media-upload-session.presign-plan");

type LocalsWithPlan = Record<symbol, PresignPlan | undefined>;

function privateUnavailable(): Response {
  return fail(
    503,
    "MEDIA_PRIVATE_UNAVAILABLE",
    "Private media is not available on this deployment."
  );
}

/**
 * `POST /api/v1/media/news-images/upload-sessions` (Issue #634) — step 1 of
 * the direct-to-R2 presigned upload flow (`r2-upload-sop.md` §2). Validates
 * shape only (no bytes exist yet), creates a `pending_upload` metadata row
 * with a server-generated object key, then generates a short-lived
 * presigned `PUT` URL scoped to exactly that object key. The R2 call
 * (`presignUploadUrl` — a local signature computation, not a network round
 * trip) happens strictly AFTER the DB transaction commits, never inside it
 * (ADR-0006).
 *
 * ## `visibility` (ADR-0186 sections 3 and 4, slice S3)
 *
 * The body may carry `visibility: "public" | "private"`; absent is `public`, so
 * every client written before ADR-0186 behaves as it did. The class is set HERE,
 * once, and cannot change afterwards (`sql/892`). A `private` session:
 *
 * - is refused with `503 MEDIA_PRIVATE_UNAVAILABLE` unless the deployment has its
 *   own private bucket and key pair (`evaluatePrivateMediaReadiness`) — it never
 *   falls back to the public bucket, which would be the one way to turn a
 *   private upload into a public one. That refusal is HELD until authorization
 *   has answered, like every other refusal here, so it is not a probe of the
 *   deployment's configuration;
 * - creates the row against the PRIVATE bucket's name with NO `public_url`;
 * - gets its presigned PUT signed with the PRIVATE key pair, for the private
 *   bucket. The public pair never signs a private key.
 *
 * Creation has no `Idempotency-Key` today (a retry makes a second `pending_upload`
 * row that the reconciliation job expires); `visibility` therefore joins no
 * request fingerprint. See the module README.
 */
const route = defineTenantRoute({
  workClass: "interactive",
  machineWrite: "refuse",
  prepare: async ({ request }) => {
    const config = resolveNewsMediaR2Config();

    const bodyRead = await readJsonBody(request);

    // The body-size ceiling is a PROTOCOL limit, not a product answer, so it
    // stays ahead of everything — refusing it costs nothing and tells nobody
    // anything they did not already send.
    if (bodyRead.tooLarge) {
      return bodyTooLargeResponse(bodyRead.limitBytes);
    }

    /**
     * Both refusals below are HELD until authorization has answered.
     *
     * They used to return immediately, so a tenant user with no
     * `media_library.media.create` grant learned whether this deployment has R2
     * configured (`502`) and, if it does, the exact accepted MIME types and size
     * ceiling (`400` + field errors) — and, because `authorizeInTransaction`
     * never ran, the refusal left no row in the decision log. Probing was free
     * and invisible.
     *
     * The body is still read and validated OUT HERE, before the transaction
     * opens, for the reason `defineTenantRoute` documents: `await request.json()`
     * waits on the CLIENT, and doing that inside the transaction would hold a
     * reserved connection and its work-class slot for as long as a caller chooses
     * to take. Holding the refusal keeps both properties — no connection is held
     * on a slow body, and no answer precedes the permission answer.
     *
     * This is the shape the hand-written routes in
     * `tests/e2e/support/authorization-first-ledger.ts` need; it is written out
     * here rather than abstracted because each of those routes reaches this point
     * differently.
     */
    const held: HeldBody = ((): HeldBody => {
      if (!config.enabled || findMissingNewsMediaR2Vars().length > 0) {
        return {
          kind: "refusal",
          response: fail(
            502,
            "PROVIDER_ERROR",
            "News media R2 storage is not configured for this deployment."
          )
        };
      }

      const validation = validateCreateNewsMediaUploadSessionInput(
        bodyRead.value,
        config.allowedMimeTypes,
        config.maxUploadBytes
      );

      // ADR-0186 section 3: fail closed. Decided from the same one place the
      // download route uses, so the two cannot disagree about "available".
      if (validation.valid && validation.value.visibility === "private") {
        if (resolveReadyPrivateMediaConfig() === null) {
          return { kind: "refusal", response: privateUnavailable() };
        }
      }

      return validation.valid
        ? { kind: "input", value: validation.value }
        : {
            kind: "refusal",
            response: fail(
              400,
              "VALIDATION_ERROR",
              "Upload session request is invalid.",
              {},
              validation.errors
            )
          };
    })();

    return { config, held };
  },
  authorize: CREATE_GUARD,
  handler: async ({ tx, tenantId, auth, prepared, locals }) => {
    const { config, held } = prepared;
    const correlationId = locals.correlationId;

    // Allowed — so the caller is entitled to hear what is actually wrong,
    // and the decision log now carries the row saying they were here.
    if (held.kind === "refusal") {
      return held.response;
    }

    const input = held.value;

    // The readiness check above refuses a private session on a deployment with
    // no private bucket, and `createPendingNewsMediaObject` refuses it again
    // (`PrivateNewsMediaBucketUnavailableError`). Answered HERE as well, before
    // any statement, so the 503 never depends on catching an error inside the
    // transaction (a swallowed failure in an open transaction is what
    // `db:transaction-swallow:check` exists to refuse) and the deployment
    // changing between the check and here still ends as the same 503.
    if (
      input.visibility === "private" &&
      config.privateBucket.trim().length === 0
    ) {
      return privateUnavailable();
    }

    const created = await createPendingNewsMediaObject(
      tx,
      tenantId,
      auth.context.tenantUserId,
      config,
      {
        mimeType: input.mimeType,
        visibility: input.visibility,
        originalFilename: input.originalFilename ?? undefined,
        altText: input.altText ?? undefined,
        caption: input.caption ?? undefined
      },
      correlationId
    );

    (locals as unknown as LocalsWithPlan)[PRESIGN_PLAN] = {
      objectId: created.id,
      objectKey: created.objectKey,
      mimeType: created.mimeType,
      visibility: created.visibility,
      createdAt: created.createdAt
    };

    // A placeholder: the wrapper replaces it once the transaction has committed.
    return ok({ status: "presign_pending" });
  }
});

export const POST: APIRoute = async (context) => {
  const response = await route(context);
  const locals = context.locals as unknown as LocalsWithPlan;
  const plan = locals[PRESIGN_PLAN];

  // A 200 only ever comes from the placeholder, which is returned right after
  // the plan is set. A 200 with no plan is a defect, never a success.
  if (response.status === 200 && !plan) {
    return fail(500, "INTERNAL_ERROR", "An upload URL could not be produced.");
  }

  // A refusal, a 429 or a failed commit leaves nothing to sign.
  if (!plan || response.status !== 200) {
    return response;
  }

  locals[PRESIGN_PLAN] = undefined;

  const config = resolveNewsMediaR2Config();

  // Outside the DB transaction (ADR-0006) — presign is local/synchronous,
  // never a network call, but this discipline is kept uniform regardless
  // (see news-media-r2-client.ts's own header comment).
  //
  // The client is chosen by the class the row was CREATED in, never by the
  // request again: a `private` row is signed with the private key pair for the
  // private bucket, and a failure to resolve that pair is a 503, not a fall back
  // to the public client (the row stays `pending_upload` and the reconciliation
  // job expires it).
  let r2Client: ReturnType<typeof createNewsMediaR2Client>;

  if (plan.visibility === "private") {
    const ready = resolveReadyPrivateMediaConfig();

    if (!ready) return privateUnavailable();

    r2Client = createNewsMediaR2Client({
      accountId: ready.config.accountId,
      accessKeyId: ready.config.accessKeyId,
      secretAccessKey: ready.config.secretAccessKey,
      bucket: ready.config.bucket
    });
  } else {
    r2Client = createNewsMediaR2Client({
      accountId: config.accountId,
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      bucket: config.bucket
    });
  }

  const presignedUrl = r2Client.presignUploadUrl({
    objectKey: plan.objectKey,
    mimeType: plan.mimeType,
    ttlSeconds: config.presignedUploadTtlSeconds
  });

  const expiresAt = new Date(
    plan.createdAt.getTime() + config.presignedUploadTtlSeconds * 1000
  );

  // Never include raw R2 credentials — only the already-signed URL.
  return ok({
    objectId: plan.objectId,
    objectKey: plan.objectKey,
    visibility: plan.visibility,
    presignedUrl,
    expiresAt: expiresAt.toISOString()
  });
};
