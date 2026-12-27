/**
 * A module asks for a file somebody sent over WhatsApp (Issue #2359, ADR-0133
 * addendum of 27 December 2026). One row in the CALLER's transaction and no
 * network: a job of its own fetches the file and hands it over.
 *
 * Refusals are RETURNED, as for a message, so that the caller's own work is not
 * rolled back because a file could not be asked for.
 */
import { requireExtensionPointModules } from "../../_shared/extension-point-source";
import type {
  RequestWhatsappInboundMediaInput,
  RequestWhatsappInboundMediaResult,
  WhatsappInboundMediaStatus,
  WhatsappTenantTx
} from "../../_shared/ports/whatsapp-delivery-port";
import type { ModuleWhatsappMediaReceiver } from "../../_shared/whatsapp-media-contract";
import {
  isWhatsappEnabled,
  isWhatsappMediaFetchEnabled
} from "../domain/whatsapp-config";
import {
  WHATSAPP_MEDIA_MAX_WAITING,
  readWhatsappMediaRequest
} from "../domain/whatsapp-media";
import { isWhatsappRecordId } from "../domain/whatsapp-record-id";
import {
  parseRecipientHashKeys,
  recipientHashes
} from "../domain/whatsapp-recipient";

export type DeclaredWhatsappMediaReceiver = {
  moduleKey: string;
  receiver: ModuleWhatsappMediaReceiver;
};

export function declaredWhatsappMediaReceivers(): DeclaredWhatsappMediaReceiver[] {
  return requireExtensionPointModules("WhatsApp media receivers").flatMap(
    (module) =>
      (module.whatsappMediaReceivers ?? []).map((receiver) => ({
        moduleKey: module.key,
        receiver
      }))
  );
}

export type RequestInboundMediaOptions = {
  env?: NodeJS.ProcessEnv;
  now?: Date;
  /** Omitted: what the modules declare. A test seam, never a request input. */
  receivers?: readonly DeclaredWhatsappMediaReceiver[];
};

/** `WhatsappDeliveryPort.requestInboundMedia`. */
export async function requestInboundMedia(
  tx: Bun.SQL,
  input: RequestWhatsappInboundMediaInput,
  options: RequestInboundMediaOptions = {}
): Promise<RequestWhatsappInboundMediaResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const refused = (
    reason: Extract<
      RequestWhatsappInboundMediaResult,
      { status: "refused" }
    >["reason"]
  ) => ({ status: "refused" as const, reason });

  if (!isWhatsappEnabled(env) || !isWhatsappMediaFetchEnabled(env)) {
    return refused("DISABLED");
  }

  const request = readWhatsappMediaRequest(input, now);

  if (!request) return refused("INPUT_INVALID");

  const receivers = options.receivers ?? declaredWhatsappMediaReceivers();

  if (!receivers.some(({ receiver }) => receiver.key === request.receiver)) {
    return refused("RECEIVER_UNKNOWN");
  }

  const { tenantId } = input;
  const findDuplicate = async () => {
    const [found] = (await tx`
      SELECT id FROM awcms_whatsapp_media_requests
      WHERE tenant_id = ${tenantId} AND receiver_key = ${request.receiver}
        AND reference = ${request.reference}
    `) as { id: string }[];

    return found && { status: "duplicate" as const, requestId: found.id };
  };
  const duplicate = await findDuplicate();

  if (duplicate) return duplicate;

  const ring = parseRecipientHashKeys(env);

  // Without the hash an erasure would not find the request.
  if (!ring.ok) return refused("MISCONFIGURED");
  if (request.expiresAt <= now) return refused("EXPIRED");

  const [account] = (await tx`
    SELECT 1 FROM awcms_channel_accounts
    WHERE tenant_id = ${tenantId} AND id = ${request.accountId}
      AND provider = 'whatsapp_cloud' AND account_kind = 'waba_phone_number'
      AND deleted_at IS NULL
  `) as unknown[];

  if (!account) return refused("ACCOUNT_NOT_SUPPORTED");

  // Requests made at the same moment may pass it by a few.
  const [open] = (await tx`
    SELECT count(*)::int AS n FROM awcms_whatsapp_media_requests
    WHERE tenant_id = ${tenantId} AND status IN ('waiting', 'fetching')
  `) as { n: number }[];

  if (open!.n >= WHATSAPP_MEDIA_MAX_WAITING) return refused("RATE_LIMITED");

  const [created] = (await tx`
    INSERT INTO awcms_whatsapp_media_requests
      (tenant_id, receiver_key, reference, account_id, media_id,
       expected_sha256, max_bytes, sender_hash, expires_at)
    VALUES (${tenantId}, ${request.receiver}, ${request.reference},
            ${request.accountId}, ${request.mediaId}, ${request.sha256},
            ${request.maxBytes},
            ${recipientHashes(tenantId, request.sender, ring).primary},
            ${request.expiresAt})
    ON CONFLICT ON CONSTRAINT awcms_whatsapp_media_requests_key DO NOTHING
    RETURNING id
  `) as { id: string }[];

  if (created) return { status: "requested", requestId: created.id };

  // Somebody else asked for it a moment ago.
  const other = await findDuplicate();

  if (!other) throw new Error("the WhatsApp media request disappeared");

  return other;
}

/** `WhatsappDeliveryPort.getInboundMediaStatus`. */
export async function getInboundMediaStatus(
  tx: WhatsappTenantTx,
  tenantId: string,
  requestId: string
): Promise<WhatsappInboundMediaStatus | null> {
  if (!isWhatsappRecordId(tenantId) || !isWhatsappRecordId(requestId)) {
    return null;
  }

  const [found] = (await tx`
    SELECT CASE status WHEN 'fetching' THEN 'waiting' ELSE status END AS status,
           reason
    FROM awcms_whatsapp_media_requests
    WHERE tenant_id = ${tenantId} AND id = ${requestId}
  `) as WhatsappInboundMediaStatus[];

  return found ?? null;
}
