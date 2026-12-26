/**
 * Finalize orchestration for the direct-to-R2 presigned upload flow (Issue
 * #634). Extracted out of the route handler
 * (`pages/api/v1/media/news-images/upload-sessions/[id]/finalize.ts`) so
 * the route stays thin (`awcms-new-endpoint` skill: "route hanya
 * orkestrasi") and so integration tests can exercise this exact logic
 * against a real database with an INJECTED R2 client (a real
 * `Bun.S3Client` pointed at a local fake HTTP server, same convention
 * `tests/integration/object-dispatch.integration.test.ts` already
 * established for `sync-storage`) — the route itself does not expose a
 * seam for that, but a plain async function does, via `deps.createR2Client`.
 *
 * THIS is the function that closes the security-auditor Critical finding
 * on Issue #631: it never promotes a row past `HEAD` alone.
 * `verifyNewsMediaR2Object` (called below, between two separate
 * `withTenant` transactions) performs a full, size-capped `GET` + magic-byte
 * MIME sniffing + server-side SHA-256 checksum before any acceptance
 * decision is made (ADR-0006: the R2 calls happen strictly outside any DB
 * transaction).
 *
 * ## Atomic claim BEFORE the R2 call (security-auditor High finding, PR #653 review)
 *
 * `Idempotency-Key` only dedupes an EXACT key match — it does nothing to
 * stop N concurrent `finalize` calls against the SAME `objectId`, each
 * using its OWN distinct key (a normal-looking client retry storm, or a
 * deliberate cost-amplification attack: every such call used to reach
 * `verifyNewsMediaR2Object` in parallel, each paying for its own `HEAD`+
 * full `GET` of the same object). The precheck transaction below now calls
 * `markNewsMediaObjectUploaded(tx, tenantId, objectId)` (no `sizeBytes`/
 * `checksumSha256` — those are not known yet) as an ATOMIC CLAIM
 * (`pending_upload -> uploaded`) BEFORE any R2 call happens. Postgres
 * serializes concurrent `UPDATE`s against the same row, so exactly one
 * concurrent caller's claim succeeds; every other caller's `UPDATE`
 * matches zero rows (the row is no longer `pending_upload`) and gets `null`
 * back immediately — a cheap `409`, no R2 call ever attempted. If the R2
 * call itself then fails for a transient/infra reason (not a content
 * rejection), the claim is reverted (`revertNewsMediaObjectUploadClaim`)
 * so the session stays retryable rather than being stuck in `uploaded`
 * forever.
 *
 * ## The verified row names a copy, not the upload
 *
 * An upload URL stays valid until its TTL ends, also after this function ran, so
 * whatever is at the upload key can still be replaced. Therefore the bytes that
 * were verified (the buffer, not a second read) are written to a NEW key, and
 * the row is switched to that key by the same `UPDATE` that makes it
 * `verified`. No URL was ever signed for the new key. Order and failures:
 *
 * 1. Write the copy. When that fails, the claim is reverted and the answer is
 *    the same retryable `502` as for a failed read.
 * 2. Switch the row. When the row changed meanwhile (`409`), or the transaction
 *    was refused or rolled back with an answer of its own, the copy is deleted.
 *    When it THROWS, the copy is left: whether a failed commit took effect is
 *    not known here, and deleting the object of a committed row would be the
 *    worse mistake.
 * 3. Delete the upload, after the commit. A failure is logged and nothing else.
 *
 * Whatever is left behind in 2 or 3, or is sent to the upload key later, has no
 * row, so the reconciliation job removes it as `orphanInR2` after the grace.
 */
import { fail, jsonResponse, ok } from "../../_shared/api-response";
import {
  withTenant,
  withTenantOrThrow
} from "../../../lib/database/tenant-context";
import { authorizeInTransaction } from "../../identity-access/application/access-guard";
import { log } from "../../../lib/logging/logger";
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  computeRequestHash,
  findIdempotencyRecord,
  saveIdempotencyRecord,
  userIdempotencyActor
} from "../../_shared/idempotency";
import type {
  NewsMediaR2Config,
  NewsMediaR2PrivateConfig
} from "../domain/media-r2-config";
import {
  buildNewsMediaObjectKey,
  buildNewsMediaPublicUrl
} from "../domain/media-object-key";
import {
  resolveReadyPrivateMediaConfig,
  type ReadyPrivateMediaConfig
} from "../domain/private-media-readiness";
import {
  fetchNewsMediaObjectById,
  markNewsMediaObjectFailed,
  markNewsMediaObjectUploaded,
  markNewsMediaObjectVerified,
  revertNewsMediaObjectUploadClaim,
  type NewsMediaVisibility
} from "./media-object-directory";
import {
  createNewsMediaR2Client,
  type NewsMediaR2Client
} from "../infrastructure/media-r2-client";
import { verifyNewsMediaR2Object } from "./media-r2-verification";

const VERIFY_GUARD = {
  moduleKey: "media_library",
  activityCode: "media",
  action: "verify" as const
};

const IDEMPOTENCY_SCOPE = "news_media_upload_session_finalize";

/** What the resolving transaction committed, and the object nothing names any more. */
type Resolution = { response: Response; unused: string | null };

type PrecheckResult =
  | { kind: "response"; response: Response }
  | {
      kind: "proceed";
      objectId: string;
      objectKey: string;
      claimedMimeType: string;
      /** The bucket the row was recorded against; compared again when the client is chosen. */
      bucketName: string;
      /** The class the row was CREATED in (ADR-0186): it, not the request, picks the bucket and the client. */
      visibility: NewsMediaVisibility;
      actorTenantUserId: string;
    };

/**
 * What the caller worked out BEFORE this function opened a transaction, and
 * whether that work produced an answer or a refusal.
 *
 * A union rather than nullable fields, because the two states are genuinely
 * different: a refusal has no idempotency key and no checksum to speak of, and
 * a shape that let both be absent would need a non-null assertion further down
 * — which is how the invariant stops being checked. Gap C19: the refusal is
 * carried in so it can be returned AFTER `authorizeInTransaction` has answered,
 * never before.
 */
export type FinalizeNewsMediaUploadSessionHeld =
  | { kind: "refusal"; response: Response }
  | {
      kind: "input";
      idempotencyKey: string;
      claimedChecksumSha256: string | null;
    };

export type FinalizeNewsMediaUploadSessionInput = {
  tenantId: string;
  objectId: string;
  tokenHash: string;
  held: FinalizeNewsMediaUploadSessionHeld;
  now: Date;
  correlationId?: string;
};

export type FinalizeNewsMediaUploadSessionDeps = {
  sql: Bun.SQL;
  config: NewsMediaR2Config;
  /** Test-only injection point — defaults to a real `Bun.S3Client`-backed client built from `deps.config`. */
  createR2Client?: (config: NewsMediaR2Config) => NewsMediaR2Client;
  /**
   * ADR-0186: the PRIVATE bucket's config, or `null` when private media is not
   * ready on this deployment. Defaults to `resolveReadyPrivateMediaConfig()`, so
   * the verdict is the one the download route and the upload route use.
   */
  resolvePrivateConfig?: () => ReadyPrivateMediaConfig | null;
  /** Test-only injection point for the private client; defaults to a real one built from the private config. */
  createPrivateR2Client?: (
    config: NewsMediaR2PrivateConfig
  ) => NewsMediaR2Client;
};

function defaultR2ClientFactory(config: NewsMediaR2Config): NewsMediaR2Client {
  return createNewsMediaR2Client({
    accountId: config.accountId,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    bucket: config.bucket
  });
}

function defaultPrivateR2ClientFactory(
  config: NewsMediaR2PrivateConfig
): NewsMediaR2Client {
  return createNewsMediaR2Client({
    accountId: config.accountId,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    bucket: config.bucket
  });
}

function privateUnavailable(): Response {
  return fail(
    503,
    "MEDIA_PRIVATE_UNAVAILABLE",
    "Private media is not available on this deployment."
  );
}

export async function finalizeNewsMediaUploadSession(
  input: FinalizeNewsMediaUploadSessionInput,
  deps: FinalizeNewsMediaUploadSessionDeps
): Promise<Response> {
  const { tenantId, objectId, tokenHash, held, now, correlationId } = input;
  const idempotencyKey = held.kind === "input" ? held.idempotencyKey : "";
  const claimedChecksumSha256 =
    held.kind === "input" ? held.claimedChecksumSha256 : null;
  const requestHash = computeRequestHash({ objectId, claimedChecksumSha256 });
  const { sql, config } = deps;
  const createR2Client = deps.createR2Client ?? defaultR2ClientFactory;
  const resolvePrivateConfig =
    deps.resolvePrivateConfig ?? (() => resolveReadyPrivateMediaConfig());
  const createPrivateR2Client =
    deps.createPrivateR2Client ?? defaultPrivateR2ClientFactory;

  const precheck = await withTenant<PrecheckResult>(
    sql,
    tenantId,
    async (tx) => {
      const auth = await authorizeInTransaction(
        tx,
        tenantId,
        tokenHash,
        now,
        VERIFY_GUARD
      );

      if (!auth.allowed) {
        return { kind: "response", response: auth.denied };
      }

      // Allowed — so the caller is entitled to hear what is actually wrong, and
      // the decision log now carries the row saying they were here. Nothing
      // below reads the placeholders above, because this returns first.
      if (held.kind === "refusal") {
        return { kind: "response", response: held.response };
      }

      const existingIdempotency = await findIdempotencyRecord(
        tx,
        tenantId,
        IDEMPOTENCY_SCOPE,
        idempotencyKey,
        userIdempotencyActor(auth.context.tenantUserId)
      );

      if (existingIdempotency) {
        if (existingIdempotency.requestHash !== requestHash) {
          return {
            kind: "response",
            response: fail(
              409,
              "IDEMPOTENCY_CONFLICT",
              "Idempotency-Key was already used with a different request."
            )
          };
        }

        return {
          kind: "response",
          response: jsonResponse(existingIdempotency.responseBody, {
            status: existingIdempotency.responseStatus
          })
        };
      }

      const row = await fetchNewsMediaObjectById(tx, tenantId, objectId);

      if (!row) {
        return {
          kind: "response",
          response: fail(404, "RESOURCE_NOT_FOUND", "Upload session not found.")
        };
      }

      if (row.status !== "pending_upload") {
        return {
          kind: "response",
          response: fail(
            409,
            "INVALID_STATUS_TRANSITION",
            `Cannot finalize an upload session in status "${row.status}".`
          )
        };
      }

      const expiresAtMs =
        row.createdAt.getTime() + config.presignedUploadTtlSeconds * 1000;

      if (now.getTime() > expiresAtMs) {
        await markNewsMediaObjectFailed(tx, tenantId, objectId);
        await recordAuditEvent(tx, {
          tenantId,
          actorTenantUserId: auth.context.tenantUserId,
          moduleKey: "media_library",
          action: "news_media.object.finalize_rejected",
          resourceType: "news_media_object",
          resourceId: objectId,
          severity: "warning",
          message: `News media finalize rejected: upload session expired (${row.objectKey}).`,
          attributes: { objectKey: row.objectKey, reason: "session_expired" },
          correlationId
        });

        return {
          kind: "response",
          response: fail(
            409,
            "UPLOAD_SESSION_EXPIRED",
            "Upload session has expired; start a new upload session."
          )
        };
      }

      // ADR-0186: a private row is verified in the PRIVATE bucket, with the
      // private client, or not at all. Decided BEFORE the claim so a deployment
      // without (or with a mismatched) private bucket leaves the session
      // `pending_upload` — retryable once the operator fixes it — instead of
      // claiming it and then having nothing to read it with. A row recorded
      // against a bucket other than the configured private one is refused the
      // same way: reading its key from the configured bucket would verify
      // somebody else's object, or nothing.
      if (row.visibility === "private") {
        const ready = resolvePrivateConfig();

        if (!ready || row.bucketName !== ready.config.bucket) {
          return { kind: "response", response: privateUnavailable() };
        }
      }

      // Atomic claim — see this module's header. Must happen BEFORE any R2
      // call, and BEFORE this transaction commits, so Postgres's own
      // row-update serialization is what does the mutual exclusion.
      const claimed = await markNewsMediaObjectUploaded(tx, tenantId, objectId);

      if (!claimed) {
        return {
          kind: "response",
          response: fail(
            409,
            "INVALID_STATUS_TRANSITION",
            "Upload session is already being finalized (or was already finalized) by another request."
          )
        };
      }

      return {
        kind: "proceed",
        objectId: row.id,
        objectKey: row.objectKey,
        claimedMimeType: row.mimeType,
        bucketName: row.bucketName,
        visibility: row.visibility,
        actorTenantUserId: auth.context.tenantUserId
      };
    }
  );

  // The pool gate refused before `fn` ever ran (`503 DATABASE_BUSY`, or the
  // idempotency race's own answer). Forwarded as-is: it is already the exact
  // response this endpoint should send, `Retry-After` included.
  if (precheck instanceof Response) {
    return precheck;
  }

  if (precheck.kind === "response") {
    return precheck.response;
  }

  // Strictly outside any DB transaction (ADR-0006) — real R2 network calls.
  // At this point THIS call, and only this call, holds the `uploaded` claim
  // for this object — no other concurrent `finalize` call can reach here
  // for the same objectId until this one reverts or resolves it.
  // Reverts the claim (`uploaded -> pending_upload`) — called both for the
  // handled `provider_error` outcome AND for any UNEXPECTED exception
  // between the claim commit and this call's own resolution (reviewer +
  // security-auditor feedback, PR #653 re-review): a bug, an OOM, or an
  // unforeseen throw from `verifyNewsMediaR2Object`/the resolving
  // transaction below would otherwise leave the row permanently stuck at
  // `uploaded` (no client-triggerable recovery — both `finalize` and
  // `cancel` require `pending_upload`). Best-effort: if the revert itself
  // fails, that failure is only logged — it never masks/replaces the
  // caller's own error path.
  const revertClaim = async () => {
    await withTenantOrThrow(sql, tenantId, (tx) =>
      revertNewsMediaObjectUploadClaim(tx, tenantId, precheck.objectId)
    ).catch((revertError) => {
      log("error", "news-portal.upload-session.finalize.revert_claim_failed", {
        correlationId,
        tenantId,
        objectId: precheck.objectId,
        error:
          revertError instanceof Error
            ? revertError.message
            : String(revertError)
      });
    });
  };

  // The client follows the class the row was CREATED in. A private row is never
  // verified through the public client: that would read its key from the public
  // bucket (a different object, or none) and, worse, would be the one place a
  // "private" object's bytes could be addressed through the public credentials.
  // If the private config vanished between the precheck and now (an operator
  // edit), the claim is reverted and the answer is the same 503.
  let r2Client: NewsMediaR2Client;

  if (precheck.visibility === "private") {
    const ready = resolvePrivateConfig();

    // The precheck's comparison is repeated: the config is resolved a second
    // time here (an operator edit can land in between), and the bucket that
    // answers now must still be the one the row was recorded against. A client
    // for any other bucket would verify some other object's bytes under this
    // row's key (audit L2 of PR #1898).
    if (!ready || precheck.bucketName !== ready.config.bucket) {
      await revertClaim();

      return privateUnavailable();
    }

    r2Client = createPrivateR2Client(ready.config);
  } else {
    r2Client = createR2Client(config);
  }

  let verification: Awaited<ReturnType<typeof verifyNewsMediaR2Object>>;

  try {
    verification = await verifyNewsMediaR2Object(r2Client, {
      objectKey: precheck.objectKey,
      claimedMimeType: precheck.claimedMimeType,
      allowedMimeTypes: config.allowedMimeTypes,
      maxUploadBytes: config.maxUploadBytes,
      claimedChecksumSha256
    });
  } catch (error) {
    log("error", "news-portal.upload-session.finalize.unexpected_error", {
      correlationId,
      tenantId,
      objectId: precheck.objectId,
      error: error instanceof Error ? error.message : String(error)
    });
    await revertClaim();
    throw error;
  }

  if (verification.outcome === "provider_error") {
    log("error", "news-portal.upload-session.finalize.provider_error", {
      correlationId,
      tenantId,
      objectId: precheck.objectId,
      error: verification.error
    });

    // Transient/infra failure, not a content rejection — revert the claim
    // so the session stays retryable instead of being stuck in `uploaded`.
    await revertClaim();

    return fail(
      502,
      "PROVIDER_ERROR",
      "Unable to verify the uploaded object right now. Try again shortly."
    );
  }

  let resolved:
    | Extract<typeof verification, { outcome: "rejected" }>
    | (Extract<typeof verification, { outcome: "accepted" }> & {
        finalKey: string;
      });

  if (verification.outcome === "rejected") {
    resolved = verification;
  } else {
    let copy: Awaited<ReturnType<NewsMediaR2Client["putObject"]>>;

    try {
      // Throws for a type without a reviewed key extension.
      const finalKey = buildNewsMediaObjectKey({
        tenantId,
        mimeType: precheck.claimedMimeType,
        now
      });

      resolved = { ...verification, finalKey };
      copy = await r2Client.putObject({
        objectKey: finalKey,
        bytes: verification.bytes,
        mimeType: precheck.claimedMimeType
      });
    } catch (error) {
      log("error", "news-portal.upload-session.finalize.unexpected_error", {
        correlationId,
        tenantId,
        objectId: precheck.objectId,
        error: error instanceof Error ? error.message : String(error)
      });
      await revertClaim();
      throw error;
    }

    if (!copy.ok) {
      log("error", "news-portal.upload-session.finalize.provider_error", {
        correlationId,
        tenantId,
        objectId: precheck.objectId,
        error: copy.error
      });
      await revertClaim();

      return fail(
        502,
        "PROVIDER_ERROR",
        "Unable to store the verified object right now. Try again shortly."
      );
    }
  }

  /** Best effort: what cannot be deleted now is an orphan for reconciliation. */
  const deleteUnused = async (objectKey: string | null) => {
    if (objectKey === null) return;

    const removed = await r2Client.deleteObject(objectKey);

    if (!removed.ok) {
      log("warning", "news-portal.upload-session.finalize.cleanup_deferred", {
        correlationId,
        tenantId,
        objectId: precheck.objectId,
        error: removed.error
      });
    }
  };

  let outcome: Resolution | Response;

  try {
    outcome = await withTenant<Resolution>(sql, tenantId, async (tx) => {
      if (resolved.outcome === "rejected") {
        await markNewsMediaObjectFailed(tx, tenantId, precheck.objectId);
        await recordAuditEvent(tx, {
          tenantId,
          actorTenantUserId: precheck.actorTenantUserId,
          moduleKey: "media_library",
          action: "news_media.object.finalize_rejected",
          resourceType: "news_media_object",
          resourceId: precheck.objectId,
          severity: "warning",
          message: `News media finalize rejected: ${resolved.reason} (${precheck.objectKey}).`,
          attributes: {
            objectKey: precheck.objectKey,
            reason: resolved.reason
          },
          correlationId
        });

        const rejectedResponse = fail(
          422,
          "UPLOAD_VERIFICATION_FAILED",
          "Uploaded object failed content verification.",
          {},
          { reason: resolved.reason }
        );
        const rejectedBody = await rejectedResponse.clone().json();

        // Store the rejection under this Idempotency-Key too (not just the
        // success path) — the row is now `failed`, so a same-key/same-payload
        // retry without this would hit the status guard above instead and
        // get a DIFFERENT ("Cannot finalize... status failed") response,
        // breaking the "same key + same request -> replay" idempotency
        // contract (reviewer feedback, PR #653).
        await saveIdempotencyRecord(
          tx,
          tenantId,
          IDEMPOTENCY_SCOPE,
          idempotencyKey,
          userIdempotencyActor(precheck.actorTenantUserId),
          requestHash,
          422,
          rejectedBody
        );

        return { response: rejectedResponse, unused: null };
      }

      const verified = await markNewsMediaObjectVerified(
        tx,
        tenantId,
        precheck.actorTenantUserId,
        precheck.objectId,
        {
          objectKey: resolved.finalKey,
          uploadObjectKey: precheck.objectKey,
          publicUrl:
            precheck.visibility === "private"
              ? null
              : buildNewsMediaPublicUrl(
                  config.publicBaseUrl,
                  resolved.finalKey
                ),
          sizeBytes: resolved.sizeBytes,
          checksumSha256: resolved.checksumSha256
        },
        correlationId
      );

      if (!verified) {
        return {
          response: fail(
            409,
            "INVALID_STATUS_TRANSITION",
            "Upload session state changed concurrently; retry."
          ),
          unused: resolved.finalKey
        };
      }

      const successResponse = ok(verified);
      const successBody = await successResponse.clone().json();

      await saveIdempotencyRecord(
        tx,
        tenantId,
        IDEMPOTENCY_SCOPE,
        idempotencyKey,
        userIdempotencyActor(precheck.actorTenantUserId),
        requestHash,
        200,
        successBody
      );

      return { response: successResponse, unused: precheck.objectKey };
    });
  } catch (error) {
    log("error", "news-portal.upload-session.finalize.unexpected_error", {
      correlationId,
      tenantId,
      objectId: precheck.objectId,
      error: error instanceof Error ? error.message : String(error)
    });
    await revertClaim();
    throw error;
  }

  // Refused or rolled back (`DATABASE_BUSY`, or an `Idempotency-Key` another
  // request committed first): the row still names the upload, so that one stays.
  if (outcome instanceof Response) {
    await revertClaim();
    await deleteUnused(
      resolved.outcome === "accepted" ? resolved.finalKey : null
    );

    return outcome;
  }

  await deleteUnused(outcome.unused);

  return outcome.response;
}
