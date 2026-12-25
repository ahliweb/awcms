/**
 * The Meta Cloud API webhook of `whatsapp_delivery` (Issue #1143, ADR-0148 I9).
 *
 * One short tenant transaction per request, opened for the tenant the CALLBACK
 * TOKEN names (never the payload):
 *
 *   1. `channel_accounts` verifies the request (token hash, active HMAC
 *      subscription, live Meta number with a live WABA container,
 *      `X-Hub-Signature-256` over the exact bytes). Any refusal is one answer.
 *   2. The payload is read WITHIN the binding: entries of another WABA and
 *      `messages` changes of another phone number id are dropped. A webhook with
 *      more updates than `META_WEBHOOK_MAX_ACTIONS` ends here, with nothing
 *      recorded or applied, so that Meta's repeat of it is not a duplicate.
 *   3. The body hash is recorded per subscription; a body seen before (a
 *      replay, or Meta retrying a delivery it thinks failed) changes nothing.
 *   4. Statuses reconcile only rows of the bound sender with that provider
 *      message id (and, when Meta names it, that recipient), or, for an
 *      `at_most_once` row whose answer from Meta was lost, with the row's own
 *      id, which Meta hands back (Issue #2324); inbound messages
 *      open the 24-hour window of (bound sender, recipient hash) and nothing
 *      else; template, limit and account events update the bound WABA's records
 *      only.
 *   5. The messages are handed to the modules of the app that declared a
 *      handler (none by default). This module reads and stores no content. A
 *      handler that fails undoes the whole webhook, so that Meta repeats it.
 *
 * It runs in the work class `background_sync`: a full webhook takes seconds, and
 * the slots of `interactive` belong to people waiting for a screen (#2323).
 *
 * No provider call, no consent change. The one queue write is the last item of 4:
 * such a row becomes `sent`, audited; no webhook queues or cancels a message.
 * Consent: an inbound "STOP" is not
 * interpreted here (see the README's open items). Nothing is sent from this
 * path, so it cannot become a second dispatcher.
 */
import { createHash } from "node:crypto";

import { withTenantOrThrow } from "../../../lib/database/tenant-context";
import type {
  ChannelWebhookTokenPort,
  ChannelWebhookVerifierPort,
  MetaWebhookTokenRefusal,
  VerifiedMetaWebhookBinding,
  VerifyMetaWebhookRefusal
} from "../../_shared/ports/channel-account-port";
import type { ParsedChannelCallbackToken } from "../../_shared/channel-webhook-token";
import {
  META_WEBHOOK_MAX_ACTIONS,
  parseMetaWebhook,
  type ParsedMetaWebhook
} from "../domain/meta-cloud-policy";
import type { RecipientKeyRing } from "../domain/whatsapp-recipient";
import {
  applyMetaWebhookActions,
  recordWebhookReceipt,
  type ApplyMetaWebhookResult
} from "./whatsapp-meta-directory";
import {
  runWhatsappInboundHandlers,
  type DeclaredWhatsappInboundHandler
} from "./whatsapp-inbound-handlers";

export type MetaWebhookOutcome =
  | { kind: "refused"; reason: VerifyMetaWebhookRefusal }
  /** Genuine, but more than one transaction may apply: nothing of it was applied or recorded. */
  | { kind: "too-many-updates"; updates: number }
  | {
      kind: "accepted";
      result: ApplyMetaWebhookResult & {
        bindingMismatches: number;
        ignored: number;
        unreadableSenders: number;
        malformed: boolean;
        handlersRun: number;
        /** Of modules this tenant switched off: they were not given the messages, and will not be. */
        handlersSkipped: number;
      };
    };

/** Meta's subscription handshake, in the token's tenant transaction. `true` only for an active signed subscription whose callback token is also the verify token. */
export async function handleMetaHandshake(
  sql: Bun.SQL,
  token: ParsedChannelCallbackToken,
  verifyToken: string | null,
  verifier: ChannelWebhookVerifierPort
): Promise<boolean> {
  return withTenantOrThrow(
    sql,
    token.tenantId,
    (tx) =>
      verifier.verifyMetaHandshake(tx, {
        tenantId: token.tenantId,
        subscriptionId: token.subscriptionId,
        token: token.raw,
        verifyToken
      }),
    { workClass: "background_sync" }
  );
}

/**
 * What the route asks BEFORE it reads a body larger than it takes from anybody
 * (Issue #2323): is the token good? A transaction of its own, so that no
 * database slot waits for the rest of the body to arrive.
 */
export async function refuseMetaWebhookToken(
  sql: Bun.SQL,
  token: ParsedChannelCallbackToken,
  verifier: ChannelWebhookTokenPort
): Promise<MetaWebhookTokenRefusal | null> {
  return withTenantOrThrow(
    sql,
    token.tenantId,
    (tx) =>
      verifier.refuseMetaWebhookToken(tx, {
        tenantId: token.tenantId,
        subscriptionId: token.subscriptionId,
        token: token.raw
      }),
    { workClass: "background_sync" }
  );
}

/** The signed bytes read within the binding, or `null` when they are not UTF-8 JSON (never replaced characters). */
function readSignedBody(
  bytes: Uint8Array,
  binding: VerifiedMetaWebhookBinding,
  now: Date
): ParsedMetaWebhook | null {
  let payload: unknown;

  try {
    payload = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    );
  } catch {
    return null;
  }

  return parseMetaWebhook(
    payload,
    { wabaId: binding.wabaId, phoneNumberId: binding.phoneNumberId },
    now
  );
}

export async function handleMetaWebhook(
  sql: Bun.SQL,
  token: ParsedChannelCallbackToken,
  /** `rawBody`: the EXACT bytes received; verified first, decoded after. */
  input: { rawBody: Uint8Array | string; signatureHeader: string | null },
  deps: {
    verifier: ChannelWebhookVerifierPort;
    ring: Extract<RecipientKeyRing, { ok: true }>;
    now?: Date;
    inboundHandlers?: readonly DeclaredWhatsappInboundHandler[];
  }
): Promise<MetaWebhookOutcome> {
  const now = deps.now ?? new Date();
  const bytes =
    typeof input.rawBody === "string"
      ? new Uint8Array(Buffer.from(input.rawBody, "utf8"))
      : input.rawBody;

  return withTenantOrThrow(
    sql,
    token.tenantId,
    async (tx): Promise<MetaWebhookOutcome> => {
      const verdict = await deps.verifier.verifyMetaWebhook(tx, {
        tenantId: token.tenantId,
        subscriptionId: token.subscriptionId,
        token: token.raw,
        rawBody: bytes,
        signatureHeader: input.signatureHeader
      });

      if (!verdict.ok) return { kind: "refused", reason: verdict.reason };

      // Decoded only AFTER the signature over the raw bytes held.
      const parsed = readSignedBody(bytes, verdict.binding, now);

      const updates = parsed
        ? Math.max(parsed.actions.length, parsed.messages.length)
        : 0;

      if (updates > META_WEBHOOK_MAX_ACTIONS) {
        return { kind: "too-many-updates", updates };
      }

      const fresh = await recordWebhookReceipt(
        tx,
        token.tenantId,
        verdict.binding.subscriptionId,
        createHash("sha256").update(bytes).digest("hex")
      );

      // Seen before, or signed by Meta but not UTF-8 JSON: nothing to apply.
      // Answered 200, so that Meta does not repeat it for a week.
      if (!fresh || !parsed) {
        return {
          kind: "accepted",
          result: {
            statusesApplied: 0,
            statusesUnmatched: 0,
            windowsOpened: 0,
            templatesUpdated: 0,
            signalsUpdated: 0,
            bindingMismatches: 0,
            ignored: 0,
            unreadableSenders: 0,
            duplicate: !fresh,
            malformed: !parsed,
            handlersRun: 0,
            handlersSkipped: 0
          }
        };
      }

      const applied = await applyMetaWebhookActions(
        tx,
        token.tenantId,
        verdict.binding,
        parsed.actions,
        deps.ring,
        now
      );
      // Last, so that the rows above are always locked in the same order.
      const handled = await runWhatsappInboundHandlers(
        tx,
        deps.inboundHandlers ?? [],
        {
          tenantId: token.tenantId,
          accountId: verdict.binding.accountId,
          phoneNumberId: verdict.binding.phoneNumberId,
          messages: parsed.messages
        }
      );

      return {
        kind: "accepted",
        result: {
          ...applied,
          ...handled,
          duplicate: false,
          malformed: false,
          bindingMismatches: parsed.bindingMismatches,
          ignored: parsed.ignored,
          unreadableSenders: parsed.unreadableSenders
        }
      };
    },
    { workClass: "background_sync" }
  );
}
