/**
 * The database half of minting a download link for a PRIVATE media object
 * (ADR-0186 section 6): decide whether the object is eligible, and write the
 * audit row. It signs NOTHING and holds no credential — the link is signed by the
 * route AFTER this transaction commits, so "a link with no audit row" cannot
 * happen (the reverse, an audit row whose link was never delivered, can: that is
 * over-audit by design).
 *
 * ## One answer for "no"
 *
 * `not_found` covers an id that does not exist, another tenant's (RLS and the
 * `tenant_id` predicate both hide it), a soft-deleted row, a private row that is
 * not `verified` yet, and a private row recorded against a different bucket than
 * the one configured. The caller sees ONE 404 for all of them, because any
 * difference (a distinct status, message, or extra work) tells a holder of
 * `media.download` which ids are real and what state they are in.
 *
 * `not_private` is the one deliberate exception (ADR-0186): a LIVE public object
 * (`verified` or `attached`) answers 409, because the caller already holds its
 * `public_url` and the answer reveals nothing. A public object in any other
 * status is `not_found`.
 *
 * The audit row never carries the URL, its signature, the object key, the bucket
 * or the filename: the object id is enough to find the rest.
 */
import { recordAuditEvent } from "../../logging/application/audit-log";
import {
  fetchNewsMediaObjectById,
  isNewsMediaObjectSafeForPublicReference
} from "./media-object-directory";

export type PrivateDownloadTarget =
  | {
      kind: "eligible";
      objectKey: string;
      mimeType: string;
    }
  | { kind: "not_found" }
  | { kind: "not_private" };

/**
 * @param configuredPrivateBucket the bucket the signer will use. A private row
 *   recorded against any other bucket is NOT signed: signing a key against a
 *   bucket it is not recorded in would mint a link to nothing, or to somebody
 *   else's object, and neither is what the row says.
 */
export async function resolvePrivateDownloadTarget(
  tx: Bun.SQL,
  tenantId: string,
  objectId: string,
  configuredPrivateBucket: string
): Promise<PrivateDownloadTarget> {
  const object = await fetchNewsMediaObjectById(tx, tenantId, objectId);

  if (!object) return { kind: "not_found" };

  if (object.visibility !== "private") {
    // 409 ONLY for a public object that is really live (`verified`/`attached`),
    // i.e. one whose `publicUrl` the caller may already hold. A public object
    // still uploading, failed or orphaned has no URL anyone should have, and
    // "this id is a public row in some state" must not be readable from here
    // (audit LOW-1): it answers the same 404 as everything else.
    return isNewsMediaObjectSafeForPublicReference(object)
      ? { kind: "not_private" }
      : { kind: "not_found" };
  }

  // A private object is never `attached` (sql/892), so `verified` is the one
  // status that says "the bytes passed the MIME/checksum pipeline".
  if (object.status !== "verified") return { kind: "not_found" };

  if (object.bucketName !== configuredPrivateBucket) {
    return { kind: "not_found" };
  }

  return {
    kind: "eligible",
    objectKey: object.objectKey,
    mimeType: object.mimeType
  };
}

export type RecordDownloadUrlMintInput = {
  tenantId: string;
  actorTenantUserId: string;
  objectId: string;
  /** The TTL actually granted, after the clamp. */
  ttlSeconds: number;
  /** `true` when the request asked for more than the ceiling and was lowered to it. */
  clamped: boolean;
  actorKind: "person" | "machine_credential";
  correlationId?: string;
};

export const DOWNLOAD_URL_MINTED_ACTION = "media.download_url.minted";

export async function recordDownloadUrlMint(
  tx: Bun.SQL,
  input: RecordDownloadUrlMintInput
): Promise<void> {
  await recordAuditEvent(tx, {
    tenantId: input.tenantId,
    actorTenantUserId: input.actorTenantUserId,
    moduleKey: "media_library",
    action: DOWNLOAD_URL_MINTED_ACTION,
    resourceType: "news_media_object",
    resourceId: input.objectId,
    severity: "info",
    message: "A download link for a private media object was minted.",
    attributes: {
      ttlSeconds: input.ttlSeconds,
      clamped: input.clamped,
      actorKind: input.actorKind
    },
    correlationId: input.correlationId
  });
}
